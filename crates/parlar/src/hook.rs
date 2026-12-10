//! Hook handlers. Each reads the harness hook JSON on stdin and prints the hook reply on stdout.
//! When parlard is not running every handler exits 0 with no output, so the plugin is inert.

use std::io::Read;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::{Map, Value, json};

use crate::client::{Client, origin};
use crate::format;
use crate::proto::{Harness, Origin, Request, Response, TurnEvent, Utterance};

#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum Event {
    SessionStart,
    SessionEnd,
    Prompt,
    PreTool,
    PostTool,
    PostToolFailure,
    /// Synchronous Stop: deliver anything already pending by blocking the stop.
    Stop,
    /// Background Stop waiter (Claude Code asyncRewake): exit 2 with the utterance to wake the
    /// idle session.
    Wait,
    /// Blocking Stop waiter for harnesses without asyncRewake: hold the turn open until the user
    /// speaks, then block the stop with the utterance.
    StopWait,
    /// The user interrupted the turn (Codex's Interrupt event).
    Interrupt,
    /// Background waiter armed when a turn starts (Claude Code asyncRewake on UserPromptSubmit):
    /// it wakes the session if the turn is interrupted, typed or started by voice alike.
    WaitParked,
}

/// A hook runs on every tool call, so a slow or stuck daemon must cost little.
const QUICK: Duration = Duration::from_millis(400);

/// Returns the process exit code.
pub fn run(event: Event, harness: Harness) -> Result<i32> {
    let mut raw = String::new();
    std::io::stdin().read_to_string(&mut raw)?;
    let input: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    let session = input
        .get("session_id")
        .or_else(|| input.get("conversationId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut o = origin(session);
    o.cwd = input
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|c| !c.is_empty())
        .or_else(|| input.pointer("/workspacePaths/0").and_then(Value::as_str).filter(|c| !c.is_empty()))
        .map(str::to_string);
    o.harness = Some(harness);
    o.transcript = input
        .get("transcript_path")
        .or_else(|| input.get("transcriptPath"))
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .map(str::to_string);
    if event == Event::Wait || event == Event::WaitParked {
        if headless() {
            return Ok(0);
        }
        return wait(&o, event == Event::WaitParked);
    }
    let Some(mut c) = Client::connect() else { return Ok(0) };
    let quick = Some(QUICK);
    // a subagent's tool calls carry the parent's session id; speech is for the main thread
    let subagent = input.get("agent_id").and_then(Value::as_str).is_some_and(|a| !a.is_empty());
    // Claude Code shows a hook's systemMessage to the person without giving it to the model,
    // which is how the conversation gets printed at no token cost
    let shows = harness == Harness::Claude;

    match event {
        Event::SessionStart => {
            let cwd = o.cwd.clone().unwrap_or_default();
            let r = c.call(&Request::Attach { origin: o, harness, cwd, mcp: false }, quick)?;
            if let Response::Attached { active: true, focused: true } = r {
                if harness == Harness::Antigravity {
                    print_json(&json!({
                        "injectSteps": [{ "systemMessage": { "systemMessage": format::ACTIVATED } }]
                    }));
                } else {
                    print_json(&json!({
                        "hookSpecificOutput": {
                            "hookEventName": "SessionStart",
                            "additionalContext": format::ACTIVATED,
                        }
                    }));
                }
            }
        }
        Event::SessionEnd => {
            // /clear ends the session and starts a new id in the same harness: keep its focus
            let rebind = input.get("reason").and_then(Value::as_str) == Some("clear");
            c.call(&Request::Detach { origin: o, rebind }, quick)?;
        }
        Event::Prompt => {
            // attach again: a session that started before parlard gets its folder and harness
            let cwd = o.cwd.clone().unwrap_or_default();
            c.call(&Request::Attach { origin: o.clone(), harness, cwd, mcp: false }, quick)?;
            c.call(
                &Request::Event {
                    origin: o.clone(),
                    event: TurnEvent::TurnStart,
                    tool: None,
                    detail: None,
                    call: None,
                },
                quick,
            )?;
            if harness == Harness::Antigravity
                && let Some(step) = antigravity_transcript_step(&mut c, &o)
            {
                print_json(&json!({ "injectSteps": [step] }));
            }
        }
        Event::PreTool => {
            let tool = tool_name(&input);
            let (detail, call) = if subagent { (None, None) } else { (tool_detail(&input), Some(call_id(&input))) };
            c.call(&Request::Event { origin: o.clone(), event: TurnEvent::ToolStart, tool, detail, call }, quick)?;
            if subagent {
                return Ok(0);
            }
            let items = items(c.call(&Request::ClaimStop { origin: o, call: Some(call_id(&input)) }, quick)?);
            if !items.is_empty() {
                let reason = format!(
                    "The user asked you to stop, so this tool call was not run.\n{}",
                    delivery(harness, &items)
                );
                if harness == Harness::Antigravity {
                    print_json(&json!({ "decision": "deny", "reason": reason }));
                } else {
                    print_json(&json!({
                        "hookSpecificOutput": {
                            "hookEventName": "PreToolUse",
                            "permissionDecision": "deny",
                            "permissionDecisionReason": reason,
                        }
                    }));
                }
            }
        }
        Event::PostTool | Event::PostToolFailure => {
            let failed = event == Event::PostToolFailure || tool_failed(&input);
            let ev = if failed { TurnEvent::ToolError } else { TurnEvent::ToolEnd };
            let call = (!subagent).then(|| call_id(&input));
            c.call(
                &Request::Event { origin: o.clone(), event: ev, tool: tool_name(&input), detail: None, call },
                quick,
            )?;
            if subagent {
                return Ok(0);
            }
            let items = items(c.call(&Request::Claim { origin: o.clone(), at_stop: false }, quick)?);
            if harness == Harness::Antigravity {
                let mut steps = Vec::new();
                if let Some(step) = antigravity_transcript_step(&mut c, &o) {
                    steps.push(step);
                }
                if !items.is_empty() {
                    steps.push(json!({ "userMessage": delivery(harness, &items) }));
                }
                if !steps.is_empty() {
                    print_json(&json!({ "injectSteps": steps }));
                }
                return Ok(0);
            }
            let mut out = Map::new();
            if !items.is_empty() {
                let name = if event == Event::PostTool { "PostToolUse" } else { "PostToolUseFailure" };
                out.insert(
                    "hookSpecificOutput".into(),
                    json!({ "hookEventName": name, "additionalContext": delivery(harness, &items) }),
                );
            }
            if shows {
                show(&mut c, &o, &mut out);
            }
            print_map(out);
        }
        Event::Stop => {
            c.call(&Request::TurnEnd { origin: o.clone(), last_message: last_message(&input) }, quick)?;
            let items = items(c.call(&Request::Claim { origin: o.clone(), at_stop: true }, quick)?);
            let mut out = Map::new();
            if !items.is_empty() {
                let decision = if harness == Harness::Antigravity { "continue" } else { "block" };
                out.insert("decision".into(), json!(decision));
                out.insert("reason".into(), json!(delivery(harness, &items)));
            }
            if shows {
                show(&mut c, &o, &mut out);
            }
            print_map(out);
        }
        Event::StopWait => {
            // Antigravity: when the user cancelled the turn, notify parlard and let Stop finish
            if harness == Harness::Antigravity
                && input.get("terminationReason").and_then(Value::as_str) == Some("USER_CANCELED")
            {
                c.call(
                    &Request::Event { origin: o, event: TurnEvent::Interrupted, tool: None, detail: None, call: None },
                    quick,
                )?;
                return Ok(0);
            }
            c.call(&Request::TurnEnd { origin: o.clone(), last_message: last_message(&input) }, quick)?;
            // this waiter holds the turn open; parlard only lets it wait while the conversation
            // is on and this session has focus, and releases it when either changes
            drop(c);
            let items = wait_for(&o, true, false);
            if !items.is_empty() {
                if harness == Harness::Antigravity {
                    // PreInvocation immediately runs next and injects the spoken line from
                    // parlard's transcript as a visible userMessage in the terminal.
                    print_json(&json!({
                        "decision": "continue",
                        "reason": "The user just spoke. Answer their [voice] message out loud with the parlar say tool and also write the short reply in text so it is visible in the terminal."
                    }));
                } else {
                    print_json(&json!({ "decision": "block", "reason": delivery(harness, &items) }));
                }
            }
        }
        Event::Interrupt => {
            c.call(
                &Request::Event { origin: o, event: TurnEvent::Interrupted, tool: None, detail: None, call: None },
                quick,
            )?;
        }
        Event::Wait | Event::WaitParked => unreachable!("handled above"),
    }
    Ok(0)
}

/// A headless run (`claude -p`, the Agent SDK) waits for its background hooks before it exits, so
/// a waiter there would hold it for hours. Nobody talks to such a run anyway. Claude Code marks
/// them with an `sdk-*` entrypoint; interactive sessions say `cli`.
fn headless() -> bool {
    std::env::var("CLAUDE_CODE_ENTRYPOINT").is_ok_and(|e| e.starts_with("sdk"))
}

/// How long a waiter keeps trying to reach a parlard that went away (a restart takes seconds).
const RIDE_OUT: Duration = Duration::from_secs(300);

/// Background idle waiter. It is detached from the harness, so it rides out parlard restarts:
/// on a lost connection it reconnects for `RIDE_OUT` instead of leaving the session deaf. With
/// no parlard at the start it exits at once, so a stopped parlar leaves nothing running.
fn wait(o: &Origin, parked: bool) -> Result<i32> {
    let items = wait_for(o, false, parked);
    if items.is_empty() {
        return Ok(0);
    }
    eprintln!("{}", format::utterances(&items));
    Ok(2)
}

/// Wait for speech for this session, reconnecting through parlard restarts. Empty when the wait
/// ends without speech: timed out, replaced by a newer waiter, released, or parlard gone.
/// `holds_turn` is the blocking Stop waiter of harnesses without a background wake.
fn wait_for(o: &Origin, holds_turn: bool, parked: bool) -> Vec<Utterance> {
    let deadline = Instant::now() + Duration::from_millis(wait_ms());
    let mut down_since: Option<Instant> = None;
    let mut first = true;
    loop {
        if Instant::now() >= deadline {
            return Vec::new();
        }
        let Some(mut c) = Client::connect() else {
            let down = *down_since.get_or_insert_with(Instant::now);
            if first || down.elapsed() >= RIDE_OUT {
                return Vec::new();
            }
            std::thread::sleep(Duration::from_secs(3));
            continue;
        };
        first = false;
        down_since = None;
        let left = deadline.saturating_duration_since(Instant::now()).as_millis() as u64;
        // a reconnect after a restart re-arms as parked too: the turn it was armed for may still run
        let req = Request::Wait { origin: o.clone(), timeout_ms: left, holds_turn, parked };
        match c.call(&req, None) {
            // speech, or replaced by a newer waiter, released, or timed out: this one is done
            Ok(r) => return items(r),
            Err(_) => std::thread::sleep(Duration::from_secs(2)),
        }
    }
}

/// Format pending spoken user lines as an Antigravity userMessage step so what the user said
/// appears visibly in the Antigravity terminal.
fn antigravity_transcript_step(c: &mut Client, o: &Origin) -> Option<Value> {
    let Ok(Response::Transcript { lines }) =
        c.call(&Request::Transcript { origin: o.clone(), rows: false }, Some(QUICK))
    else {
        return None;
    };
    let user_lines: Vec<String> =
        lines.iter().filter_map(|l| l.strip_prefix("you: ").map(|rest| format!("[voice] {rest}"))).collect();
    if user_lines.is_empty() {
        return None;
    }
    Some(json!({ "userMessage": user_lines.join("\n") }))
}

/// Add the conversation lines not yet printed as the hook's system message.
fn show(c: &mut Client, o: &Origin, out: &mut Map<String, Value>) {
    // the Claude Code strip module sets PARLAR_ROWS and draws what was heard and said itself
    let rows = std::env::var_os("PARLAR_ROWS").is_some_and(|v| v == "1");
    if let Ok(Response::Transcript { lines }) = c.call(&Request::Transcript { origin: o.clone(), rows }, Some(QUICK))
        && !lines.is_empty()
    {
        out.insert("systemMessage".into(), json!(lines.join("\n")));
    }
}

/// How delivered speech is worded for this harness. Muse presents a foreign Stop reason
/// as replaceable developer context inside the same turn, where transcript-style tags read as
/// lines to continue; it arrives as Harness::Other and gets explicit newest-message wording.
fn delivery(harness: Harness, items: &[Utterance]) -> String {
    if matches!(harness, Harness::Other | Harness::Antigravity) {
        format::latest_spoken(items)
    } else {
        format::utterances(items)
    }
}

fn items(r: Response) -> Vec<Utterance> {
    match r {
        Response::Utterances { items, .. } => items,
        _ => Vec::new(),
    }
}

fn wait_ms() -> u64 {
    std::env::var("PARLAR_WAIT_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(23 * 3600 * 1000)
}

fn last_message(input: &Value) -> Option<String> {
    input.get("last_assistant_message").and_then(Value::as_str).map(str::to_string)
}

fn tool_name(input: &Value) -> Option<String> {
    input.get("tool_name").or_else(|| input.pointer("/toolCall/name")).and_then(Value::as_str).map(str::to_string)
}

/// What a tool call does, to name it out loud: Claude Code's shell tool carries the agent's own
/// `description`. Codex's shell tool sends only the command, so a short plain one is named
/// ("running cargo test"); anything longer stays unnamed rather than read out as code.
fn tool_detail(input: &Value) -> Option<String> {
    let args = input.get("tool_input").or_else(|| input.pointer("/toolCall/args"))?;
    if let Some(d) = ["description", "justification"].iter().find_map(|k| args.get(*k).and_then(Value::as_str)) {
        return Some(d.to_string());
    }
    let cmd = args.get("command").or_else(|| args.get("CommandLine")).and_then(Value::as_str)?.trim();
    let plain = |c: char| c.is_ascii_alphanumeric() || " -_.".contains(c);
    (!cmd.is_empty() && cmd.len() <= 32 && cmd.chars().all(plain)).then(|| format!("running {cmd}"))
}

/// Pairs a tool call's start with its end. A harness without ids gets one shared id, so any end
/// closes every open call.
fn call_id(input: &Value) -> String {
    input
        .get("tool_use_id")
        .or_else(|| input.pointer("/toolCall/id"))
        .and_then(Value::as_str)
        .unwrap_or("main")
        .to_string()
}

fn tool_failed(input: &Value) -> bool {
    if input.get("error").and_then(Value::as_str).is_some_and(|e| !e.is_empty()) {
        return true;
    }
    let r = input.get("tool_response");
    r.and_then(|r| r.get("is_error")).and_then(Value::as_bool).unwrap_or(false)
        || r.and_then(|r| r.get("interrupted")).and_then(Value::as_bool).unwrap_or(false)
}

fn print_json(v: &Value) {
    println!("{v}");
}

fn print_map(m: Map<String, Value>) {
    if !m.is_empty() {
        print_json(&Value::Object(m));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_is_named_from_a_description_or_a_short_plain_command() {
        let named = |v: Value| tool_detail(&json!({ "tool_input": v }));
        assert_eq!(named(json!({ "command": "sleep 40", "description": "Wait a bit" })).as_deref(), Some("Wait a bit"));
        assert_eq!(named(json!({ "command": "cargo test" })).as_deref(), Some("running cargo test"));
        assert_eq!(named(json!({ "command": "rg -n foo src | head" })), None, "pipes are code");
        assert_eq!(named(json!({ "command": "python3 -c 'print(1)'" })), None);
        assert_eq!(named(json!({ "file_path": "a.rs" })), None);
    }
}
