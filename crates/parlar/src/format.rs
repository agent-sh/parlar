//! Text that crosses the boundary to the model or to the speaker.

use crate::proto::{Harness, SessionInfo, Utterance};

/// MCP server instructions. Codex prioritizes the first 512 characters and Claude Code truncates
/// at 2048, so the load-bearing rule comes first.
pub const INSTRUCTIONS: &str = "\
When voice mode is on (you receive [voice] messages, or spoken messages delivered as context), talk to the user only through the say tool: \
short spoken sentences, never code, file paths, logs or markdown. Before a long action, say what \
you are about to do. Answer questions directly. Keep tool calls, diffs and results in the session \
as usual; say only what a colleague would say out loud while working.

Details:
- kind: answer (reply to what they asked), status (progress), next (the step you are about to \
take), question (you need their input; then stop and wait).
- One to three sentences per call. Name files by their short name, not the full path. Round \
numbers. Never read code aloud.
- Spoken messages are speech recognition output and may contain recognition errors. When the \
user corrects themselves, the last version wins. Use the repo context to fix misheard names.
- A spoken message that arrives while you work is steering: take it into account right away.
- If the user says stop, stop the current action and say what state things are in.
- say returns anything the user said meanwhile; treat it like a new spoken message.
- The plugin prints the spoken exchange in the session; do not restate it in text.";

/// Reminder added when voice mode is switched on for a running session.
pub const ACTIVATED: &str = "Voice mode is on. Talk to the user through the say tool as described \
in the parlar server instructions: short spoken sentences, no code or paths.";

/// Closes every delivery: models drift back to plain text replies without it.
pub const REPLY_CUE: &str = "(Reply out loud with the say tool.)";

/// Delivery wording for harnesses that present a Stop reason as context rather than as a new
/// user message (Muse's foreign-hook translation): no transcript tags for the model to
/// continue, and the newest speech is named as the only thing to answer.
pub fn latest_spoken(items: &[Utterance]) -> String {
    if items.is_empty() {
        return String::new();
    }
    let mut out = String::from(
        "The user just spoke. Treat this as their newest message; it supersedes earlier spoken \
         messages. Do not repeat or continue a transcript. They said:",
    );
    if items.len() > 1 {
        out.push_str(
            " (In order; the last is the newest, earlier ones are context it may revise. \
             If they ask distinct things, answer each.)",
        );
    }
    if items.iter().any(|u| u.text.trim().starts_with(ACTIVATED)) {
        out.push_str("\nVoice mode was just switched on for this session.");
    }
    for u in items {
        let text = u.text.trim();
        let text = text.strip_prefix(ACTIVATED).map_or(text, |rest| rest.trim_start());
        out.push_str(&format!("\n\"{}\"", text.trim()));
        if u.revises.is_some() {
            out.push_str(" (This continues or corrects their previous spoken message; this newest wording wins.)");
        }
        if let Some(cut) = u.interrupted_after.as_ref().filter(|c| !c.trim().is_empty()) {
            out.push_str(&format!("\n(they talked over you; you had said: \"{}\")", cut.trim()));
        }
        if let Some(heard) = &u.heard {
            out.push_str(&format!(
                "\n(heard: \"{}\". Speech recognition, may contain errors. When the user corrects \
                 themselves, the last version wins.)",
                heard.trim()
            ));
        }
    }
    out.push_str("\nAnswer this newest message now out loud with the say tool.");
    out
}

pub fn utterances(items: &[Utterance]) -> String {
    let mut out = String::new();
    for u in items {
        if !out.is_empty() {
            out.push('\n');
        }
        let tag = match u.revises {
            Some(prev) => format!("[voice u{} continues u{}]", u.id, prev),
            None => format!("[voice u{}]", u.id),
        };
        out.push_str(&tag);
        out.push(' ');
        out.push_str(u.text.trim());
        if let Some(cut) = u.interrupted_after.as_ref().filter(|c| !c.trim().is_empty()) {
            out.push_str(&format!("\n(they talked over you; you had said: \"{}\")", cut.trim()));
        }
        if let Some(heard) = &u.heard {
            out.push_str(&format!(
                "\n(heard: \"{}\". Speech recognition, may contain errors. When the user corrects \
                 themselves, the last version wins.)",
                heard.trim()
            ));
        }
    }
    if !out.is_empty() {
        out.push('\n');
        out.push_str(REPLY_CUE);
    }
    out
}

/// The first one or two sentences of a reply, made speakable, capped near 240 characters.
pub fn opening(text: &str) -> String {
    let s = speakable(text);
    let mut out = String::new();
    let mut sentences = 0;
    let mut rest = s.as_str();
    while sentences < 2 && !rest.is_empty() {
        let end = rest
            .char_indices()
            .find(|&(i, c)| ".!?".contains(c) && rest[i + 1..].starts_with(' '))
            .map(|(i, _)| i + 1)
            .unwrap_or(rest.len());
        let (head, tail) = rest.split_at(end);
        if !out.is_empty() && out.len() + head.len() > 240 {
            break;
        }
        out.push_str(head);
        rest = tail;
        sentences += 1;
    }
    if out.len() > 240 {
        let mut end = 240;
        while !out.is_char_boundary(end) {
            end -= 1;
        }
        let cut = out[..end].rfind(' ').unwrap_or(end);
        out.truncate(cut);
        out.push_str("...");
    }
    out.trim().to_string()
}

const STOP_WORDS: &[&str] = &[
    "stop",
    "wait",
    "hold on",
    "hold it",
    "cancel",
    "abort",
    "don't",
    "do not",
    "no no",
    "halt",
    "pause",
    "never mind",
    "nevermind",
];

/// True when an utterance reads as a request to stop the current action. Only the opening words
/// count: "wait, use the other file" is steering that starts with a stop, and it still should
/// block the next tool call, but "can we wait for CI" should not.
pub fn is_stop(text: &str) -> bool {
    let t = text.trim().trim_start_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
    STOP_WORDS.iter().any(|w| {
        t.strip_prefix(w).is_some_and(|rest| rest.is_empty() || rest.starts_with(|c: char| !c.is_alphanumeric()))
    })
}

/// Global standalone voice control commands handled directly by parlard across every harness.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VoiceCommand {
    Mute,
    Unmute,
    StopConversation,
    ListSessions,
    SwitchSession { target: String, explicit: bool },
}

const MUTE_PHRASES: &[&str] =
    &["mute", "mute me", "mute mic", "mute the mic", "mute microphone", "mute the microphone"];

const UNMUTE_PHRASES: &[&str] =
    &["unmute", "unmute me", "unmute mic", "unmute the mic", "unmute microphone", "unmute the microphone", "mute off"];

const STOP_CONV_PHRASES: &[&str] = &[
    "stop the conversation",
    "end the conversation",
    "stop conversation",
    "end conversation",
    "stop listening",
    "turn off voice",
    "turn off voice mode",
    "stop voice",
    "stop voice mode",
    "stop parlar",
];

const LIST_SESSIONS_PHRASES: &[&str] = &[
    "switch session",
    "switch sessions",
    "change session",
    "which sessions are open",
    "what sessions are open",
    "list sessions",
    "list open sessions",
    "show sessions",
    "show open sessions",
];

fn normalize_control(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() || c == '\'' {
            cleaned.push(c.to_ascii_lowercase());
        } else {
            cleaned.push(' ');
        }
    }
    let mut words: Vec<&str> = cleaned.split_whitespace().collect();
    while words.first().is_some_and(|w| {
        matches!(
            *w,
            "please"
                | "okay"
                | "ok"
                | "hey"
                | "parlar"
                | "um"
                | "uh"
                | "oh"
                | "ah"
                | "hm"
                | "hmm"
                | "so"
                | "well"
                | "the"
                | "a"
        )
    }) {
        words.remove(0);
    }
    while words.last().is_some_and(|w| matches!(*w, "please" | "oh" | "uh" | "um" | "ah")) {
        words.pop();
    }
    words.join(" ")
}

/// Detect standalone voice control commands. Never triggers when embedded in a normal sentence.
pub fn voice_command(raw: &str) -> Option<VoiceCommand> {
    let t = normalize_control(raw);
    if t.is_empty() {
        return None;
    }
    if MUTE_PHRASES.contains(&t.as_str()) {
        return Some(VoiceCommand::Mute);
    }
    if UNMUTE_PHRASES.contains(&t.as_str()) {
        return Some(VoiceCommand::Unmute);
    }
    if STOP_CONV_PHRASES.contains(&t.as_str()) {
        return Some(VoiceCommand::StopConversation);
    }
    if LIST_SESSIONS_PHRASES.contains(&t.as_str()) {
        return Some(VoiceCommand::ListSessions);
    }

    for prefix in [
        "switch session to ",
        "switch the session to ",
        "change session to ",
        "change the session to ",
        "switch to session ",
        "talk to session ",
        "move to session ",
        "go to session ",
        "switch session ",
    ] {
        if let Some(rest) = t.strip_prefix(prefix) {
            let target = rest.trim();
            if !target.is_empty() {
                return Some(VoiceCommand::SwitchSession { target: target.to_string(), explicit: true });
            }
        }
    }

    for prefix in ["switch to ", "talk to ", "focus on ", "focus "] {
        if let Some(rest) = t.strip_prefix(prefix) {
            let target = rest.trim();
            if !target.is_empty() && target.split_whitespace().count() <= 3 {
                return Some(VoiceCommand::SwitchSession { target: target.to_string(), explicit: false });
            }
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq)]
pub enum SessionChoice<'a> {
    Picked(&'a SessionInfo),
    Cancel,
    NoMatch,
}

fn ordinal_index(word: &str) -> Option<usize> {
    match word {
        "1" | "one" | "first" => Some(1),
        "2" | "two" | "second" => Some(2),
        "3" | "three" | "third" => Some(3),
        "4" | "four" | "fourth" => Some(4),
        "5" | "five" | "fifth" => Some(5),
        "6" | "six" | "sixth" => Some(6),
        "7" | "seven" | "seventh" => Some(7),
        "8" | "eight" | "eighth" => Some(8),
        "9" | "nine" | "ninth" => Some(9),
        _ => None,
    }
}

pub fn folder_name(cwd: &str) -> &str {
    cwd.rsplit(['/', '\\']).find(|s| !s.is_empty()).unwrap_or(cwd)
}

pub fn harness_label(h: Harness) -> &'static str {
    match h {
        Harness::Claude => "claude",
        Harness::Codex => "codex",
        Harness::Opencode => "opencode",
        Harness::Antigravity => "antigravity",
        Harness::Other => "other",
    }
}

pub fn match_session_choice<'a>(raw: &str, sessions: &'a [SessionInfo]) -> SessionChoice<'a> {
    let t = normalize_control(raw);
    if t.is_empty() {
        return SessionChoice::NoMatch;
    }
    if matches!(t.as_str(), "cancel" | "never mind" | "nevermind" | "stay" | "stay here" | "keep this" | "none" | "no")
    {
        return SessionChoice::Cancel;
    }

    // Try number / ordinal choice ("2", "two", "the second one", "number two", "session 2")
    let mut num_words: Vec<&str> = t.split_whitespace().collect();
    while num_words.first().is_some_and(|w| {
        matches!(*w, "the" | "number" | "session" | "option" | "pick" | "choose" | "switch" | "go" | "talk" | "to")
    }) {
        num_words.remove(0);
    }
    while num_words.last().is_some_and(|w| matches!(*w, "one" | "session")) && num_words.len() > 1 {
        num_words.pop();
    }
    if num_words.len() == 1
        && let Some(idx) = ordinal_index(num_words[0])
        && idx >= 1
        && idx <= sessions.len()
    {
        return SessionChoice::Picked(&sessions[idx - 1]);
    }

    let mut target_words: Vec<&str> = t.split_whitespace().collect();
    while target_words
        .first()
        .is_some_and(|w| matches!(*w, "the" | "session" | "pick" | "choose" | "switch" | "go" | "talk" | "to"))
    {
        target_words.remove(0);
    }
    let target = target_words.join(" ");
    if target.is_empty() {
        return SessionChoice::NoMatch;
    }

    if let Some(s) = sessions.iter().find(|s| folder_name(&s.cwd).to_lowercase() == target) {
        return SessionChoice::Picked(s);
    }
    if let Some(s) = sessions.iter().find(|s| folder_name(&s.cwd).to_lowercase().contains(&target)) {
        return SessionChoice::Picked(s);
    }
    if let Some(s) = sessions.iter().find(|s| harness_label(s.harness) == target) {
        return SessionChoice::Picked(s);
    }
    if let Some(s) = sessions
        .iter()
        .find(|s| format!("{} {}", folder_name(&s.cwd), harness_label(s.harness)).to_lowercase().contains(&target))
    {
        return SessionChoice::Picked(s);
    }
    SessionChoice::NoMatch
}

pub fn describe_sessions(sessions: &[SessionInfo]) -> String {
    if sessions.is_empty() {
        return "No sessions are attached right now.".into();
    }
    if sessions.len() == 1 {
        let s = &sessions[0];
        return format!("Only one session is open: {} on {}.", folder_name(&s.cwd), harness_label(s.harness));
    }
    let parts: Vec<String> = sessions
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let name = folder_name(&s.cwd);
            let name = if name.is_empty() { "session" } else { name };
            let mark = if s.focused { ", current" } else { "" };
            format!("{}, {} on {}{}", i + 1, name, harness_label(s.harness), mark)
        })
        .collect();
    format!("You have {} sessions open. {}. Say a number or name to switch.", sessions.len(), parts.join(". "))
}

/// Make agent text safe to speak: drop markdown, code, URLs, and shorten paths. This is the
/// safety net behind the instructions, not a substitute for them.
pub fn speakable(text: &str) -> String {
    let mut out = String::new();
    let mut in_fence = false;
    for line in text.lines() {
        let l = line.trim();
        if l.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || l.is_empty() {
            continue;
        }
        let l = l.trim_start_matches(['#', '>', '-', '*', '+', ' ']);
        let l = strip_list_number(l);
        if !out.is_empty() {
            let ends = out.ends_with(['.', '!', '?', ':', ';']);
            out.push_str(if ends { " " } else { ". " });
        }
        out.push_str(&clean_words(l));
    }
    out.trim().to_string()
}

fn strip_list_number(l: &str) -> &str {
    let digits = l.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0 && l[digits..].starts_with(['.', ')']) { l[digits + 1..].trim_start() } else { l }
}

fn clean_words(l: &str) -> String {
    let mut words = Vec::new();
    let mut in_code = false;
    for w in l.split_whitespace() {
        // inline code spans are dropped whole
        let ticks = w.matches('`').count();
        if in_code {
            if ticks % 2 == 1 {
                in_code = false;
            }
            continue;
        }
        if w.starts_with('`') {
            if ticks % 2 == 1 {
                in_code = true;
                continue;
            }
            // `word` on its own: keep the word, it is usually a name
            words.push(shorten(w.trim_matches('`')));
            continue;
        }
        let bare = w.trim_matches(|c: char| "*_~[]()<>\"".contains(c));
        if bare.starts_with("http://") || bare.starts_with("https://") {
            words.push("a link".to_string());
            continue;
        }
        if bare.is_empty() {
            continue;
        }
        words.push(shorten(bare));
    }
    words.join(" ")
}

/// A path becomes its last component: "src/app/router.ts," -> "router.ts,".
fn shorten(w: &str) -> String {
    let trail: String = w.chars().rev().take_while(|c| ",.;:!?".contains(*c)).collect();
    let core = &w[..w.len() - trail.len()];
    let core = if core.contains('/') && !core.ends_with('/') { core.rsplit('/').next().unwrap_or(core) } else { core };
    format!("{core}{}", trail.chars().rev().collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instructions_core_rule_fits_codex_window() {
        let head: String = INSTRUCTIONS.chars().take(512).collect();
        assert!(head.contains("say tool"));
        assert!(head.contains("never code"));
        assert!(INSTRUCTIONS.len() <= 2048, "Claude Code truncates at 2048");
    }

    #[test]
    fn stop_detection_uses_opening_words() {
        assert!(is_stop("Stop."));
        assert!(is_stop("wait, use the other file"));
        assert!(is_stop("hold on"));
        assert!(is_stop("no no, not that one"));
        assert!(!is_stop("can we wait for CI"));
        assert!(!is_stop("stopwatch is broken"));
        assert!(!is_stop("open the router file"));
    }

    #[test]
    fn speakable_strips_markdown_and_paths() {
        let s = speakable(
            "## Done\n- Removed the copy in `src/app.ts`\n- See https://example.com/x\n```rust\nfn x() {}\n```\n1. Tests pass",
        );
        assert_eq!(s, "Done. Removed the copy in app.ts. See a link. Tests pass");
    }

    #[test]
    fn speakable_drops_multiword_code_spans() {
        assert_eq!(speakable("run `npm test -- router` now"), "run now");
    }

    #[test]
    fn opening_takes_two_sentences() {
        assert_eq!(opening("Done. Tests pass. Next I will open a PR."), "Done. Tests pass.");
        assert_eq!(opening("## Result\n- Removed `src/app.ts` copy"), "Result. Removed app.ts copy");
        assert!(opening(&"word ".repeat(200)).len() <= 243);
        // a multibyte character across the cut must not panic
        assert!(opening(&format!("{}é{}", "a".repeat(239), " b".repeat(20))).len() <= 243);
        assert!(opening(&"日本語".repeat(40)).ends_with("..."));
    }

    #[test]
    fn latest_spoken_is_an_instruction_not_a_transcript() {
        let u = Utterance {
            id: 7,
            text: format!("{ACTIVATED}\nwhat are we doing today"),
            heard: None,
            revises: Some(6),
            interrupted_after: None,
        };
        let s = latest_spoken(&[u]);
        assert!(s.contains("newest message"), "{s}");
        assert!(s.contains("\"what are we doing today\""), "{s}");
        assert!(s.contains("newest wording wins"), "{s}");
        assert!(!s.contains("[voice"), "transcript tags invite continuation: {s}");
        assert!(!s.contains(ACTIVATED), "activation rides MCP instructions already: {s}");
        assert!(s.contains("Voice mode was just switched on"), "activation is still named: {s}");
        assert!(latest_spoken(&[]).is_empty());
    }

    #[test]
    fn latest_spoken_renders_heard_interruptions_and_batches() {
        let items = vec![
            Utterance {
                id: 1,
                text: "first question".into(),
                heard: Some("first qestion".into()),
                revises: None,
                interrupted_after: Some("I was saying".into()),
            },
            Utterance { id: 2, text: "second question".into(), heard: None, revises: None, interrupted_after: None },
        ];
        let s = latest_spoken(&items);
        assert!(s.contains("\"first question\""), "{s}");
        assert!(s.contains("heard: \"first qestion\""), "{s}");
        assert!(s.contains("they talked over you; you had said: \"I was saying\""), "{s}");
        assert!(s.contains("\"second question\""), "{s}");
        assert!(s.contains("If they ask distinct things, answer each"), "{s}");
        assert!(!s.contains("Voice mode was just switched on"), "{s}");
    }

    #[test]
    fn utterance_format() {
        let u = Utterance {
            id: 3,
            text: "open the router file".into(),
            heard: Some("open the router config, no wait, the router file".into()),
            revises: None,
            interrupted_after: None,
        };
        let s = utterances(&[u]);
        assert!(s.starts_with("[voice u3] open the router file\n(heard: "));
    }

    #[test]
    fn voice_commands_match_standalone_only() {
        assert_eq!(voice_command("Mute."), Some(VoiceCommand::Mute));
        assert_eq!(voice_command("Oh. Mute."), Some(VoiceCommand::Mute));
        assert_eq!(voice_command("The. Unmute."), Some(VoiceCommand::Unmute));
        assert_eq!(voice_command("please mute the mic"), Some(VoiceCommand::Mute));
        assert_eq!(voice_command("unmute"), Some(VoiceCommand::Unmute));
        assert_eq!(voice_command("Stop the conversation."), Some(VoiceCommand::StopConversation));
        assert_eq!(voice_command("switch session"), Some(VoiceCommand::ListSessions));
        assert_eq!(
            voice_command("switch session to opencode"),
            Some(VoiceCommand::SwitchSession { target: "opencode".into(), explicit: true })
        );
        assert_eq!(voice_command("stop"), None);
        assert_eq!(voice_command("if I say mute it should mute"), None);
        assert_eq!(voice_command("don't stop the conversation yet"), None);
    }

    #[test]
    fn match_session_choice_handles_numbers_names_and_cancel() {
        let list = vec![
            SessionInfo {
                session: Some("s1".into()),
                harness: Harness::Opencode,
                cwd: "/Users/me/projects/parlar".into(),
                focused: true,
                pending: 0,
                waiting: true,
            },
            SessionInfo {
                session: Some("s2".into()),
                harness: Harness::Antigravity,
                cwd: "/Users/me/projects/keel".into(),
                focused: false,
                pending: 0,
                waiting: false,
            },
        ];
        assert_eq!(match_session_choice("two", &list), SessionChoice::Picked(&list[1]));
        assert_eq!(match_session_choice("the second one", &list), SessionChoice::Picked(&list[1]));
        assert_eq!(match_session_choice("antigravity", &list), SessionChoice::Picked(&list[1]));
        assert_eq!(match_session_choice("keel", &list), SessionChoice::Picked(&list[1]));
        assert_eq!(match_session_choice("cancel", &list), SessionChoice::Cancel);
        assert!(describe_sessions(&list).contains("1, parlar on opencode, current"));
        assert!(describe_sessions(&list).contains("2, keel on antigravity"));
    }
}
