import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import {
  ACTIVATED,
  INSTRUCTIONS,
  SentenceStreamer,
  describeSessionsForSpeech,
  formatUtterances,
  isStop,
  matchSessionChoice,
  toolDetail,
  voiceControlCommand,
} from "../src/format.ts"
import { callDaemon, socketPath, subscribeUi } from "../src/protocol.ts"

describe("format", () => {
  test("instructions explain auto-spoken replies and stay compact", () => {
    expect(INSTRUCTIONS).toContain("spoken aloud")
    expect(INSTRUCTIONS).toContain("no code blocks")
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(2048)
  })

  test("stop detection checks opening words only", () => {
    expect(isStop("Stop.")).toBe(true)
    expect(isStop("wait, use the other file")).toBe(true)
    expect(isStop("hold on")).toBe(true)
    expect(isStop("can we wait for CI")).toBe(false)
    expect(isStop("stopwatch is broken")).toBe(false)
  })

  test("toolDetail extracts description or short plain command", () => {
    expect(toolDetail({ command: "sleep 40", description: "Wait a bit" })).toBe("Wait a bit")
    expect(toolDetail({ command: "cargo test" })).toBe("running cargo test")
    expect(toolDetail({ command: "rg -n foo src | head" })).toBeUndefined()
    expect(toolDetail({ file_path: "a.rs" })).toBeUndefined()
  })

  test("formatUtterances strips activation prefix and duplicate heard text", () => {
    const out = formatUtterances([
      {
        id: 3,
        text: `${ACTIVATED}\nopen the router file`,
        heard: "open the router config, no wait, the router file",
        revises: 2,
        interrupted_after: "I was saying",
      },
    ])
    expect(out).toBe('[voice] open the router file\n(interrupted you after: "I was saying")')
    expect(out).not.toContain("heard:")
    expect(out).not.toContain("Reply out loud")
  })

  test("SentenceStreamer emits finished sentences mid-stream and skips code fences", () => {
    const s = new SentenceStreamer()
    expect(s.push("First sentence is here.")).toEqual([])
    expect(s.push(" Second sentence starts")).toEqual(["First sentence is here."])
    expect(s.push(" and ends!\n```ts\nconst x = 1;\n```\nFinal")).toEqual([
      "Second sentence starts and ends!",
    ])
    expect(s.flush()).toEqual(["Final"])
    expect(s.hasStreamed).toBe(true)
  })

  test("voiceControlCommand matches standalone mute, stop-conversation, and session switch", () => {
    expect(voiceControlCommand("mute")).toEqual({ kind: "mute" })
    expect(voiceControlCommand("Mute.")).toEqual({ kind: "mute" })
    expect(voiceControlCommand("please mute the mic")).toEqual({ kind: "mute" })
    expect(voiceControlCommand("unmute")).toEqual({ kind: "unmute" })
    expect(voiceControlCommand("please unmute me")).toEqual({ kind: "unmute" })
    expect(voiceControlCommand("stop the conversation")).toEqual({ kind: "stop_conversation" })
    expect(voiceControlCommand("Okay, stop the conversation.")).toEqual({ kind: "stop_conversation" })
    expect(voiceControlCommand("end the conversation")).toEqual({ kind: "stop_conversation" })
    expect(voiceControlCommand("switch session")).toEqual({ kind: "list_sessions" })
    expect(voiceControlCommand("which sessions are open")).toEqual({ kind: "list_sessions" })
    expect(voiceControlCommand("switch session to keel")).toEqual({
      kind: "switch_session",
      target: "keel",
      explicit: true,
    })
    expect(voiceControlCommand("switch to parlar")).toEqual({
      kind: "switch_session",
      target: "parlar",
      explicit: false,
    })
    // Must NOT match embedded phrases or plain "stop"
    expect(voiceControlCommand("stop")).toBeNull()
    expect(voiceControlCommand("if I say mute it will mute")).toBeNull()
    expect(voiceControlCommand("can we mute notifications")).toBeNull()
    expect(voiceControlCommand("don't stop the conversation yet")).toBeNull()
  })

  test("matchSessionChoice and describeSessionsForSpeech handle numbers, names, and cancel", () => {
    const list = [
      { session: "s1", cwd: "/Users/me/projects/parlar", harness: "opencode", focused: true },
      { session: "s2", cwd: "/Users/me/projects/keel", harness: "claude", focused: false },
    ]
    expect(matchSessionChoice("two", list)?.session).toBe("s2")
    expect(matchSessionChoice("the second one", list)?.session).toBe("s2")
    expect(matchSessionChoice("keel", list)?.session).toBe("s2")
    expect(matchSessionChoice("claude", list)?.session).toBe("s2")
    expect(matchSessionChoice("cancel", list)).toBe("cancel")
    expect(describeSessionsForSpeech(list)).toContain("You have 2 sessions open")
    expect(describeSessionsForSpeech(list)).toContain("1, parlar on opencode, current")
    expect(describeSessionsForSpeech(list)).toContain("2, keel on claude")
  })
})

describe("protocol", () => {
  test("socketPath honors PARLAR_SOCKET override", () => {
    const prev = process.env.PARLAR_SOCKET
    process.env.PARLAR_SOCKET = "/tmp/custom-parlar.sock"
    try {
      expect(socketPath()).toBe("/tmp/custom-parlar.sock")
    } finally {
      if (prev === undefined) delete process.env.PARLAR_SOCKET
      else process.env.PARLAR_SOCKET = prev
    }
  })

  test("callDaemon and subscribeUi talk JSON lines over a unix socket", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parlar-oc-test-"))
    const sock = path.join(tmp, "parlar.sock")

    const server = net.createServer((conn) => {
      let buf = ""
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8")
        const nl = buf.indexOf("\n")
        if (nl < 0) return
        const msg = JSON.parse(buf.slice(0, nl))
        if (msg.op === "state") {
          conn.write(
            JSON.stringify({
              kind: "state",
              phase: "ready",
              active: true,
              mic_muted: false,
              voice_off: false,
              sessions: [],
            }) + "\n",
          )
        } else if (msg.op === "subscribe") {
          conn.write(JSON.stringify({ ui: "phase", phase: "ready", mic_muted: false, voice_off: false }) + "\n")
          conn.write(JSON.stringify({ ui: "caption", who: "user", text: "hello world" }) + "\n")
        }
      })
    })

    await new Promise<void>((resolve) => server.listen(sock, resolve))
    try {
      const state = await callDaemon({ op: "state" }, { endpoint: sock, timeoutMs: 1000 })
      expect(state).toMatchObject({ kind: "state", phase: "ready", active: true })

      const events: unknown[] = []
      const ac = new AbortController()
      await new Promise<void>((resolve) => {
        subscribeUi({
          signal: ac.signal,
          endpoint: sock,
          onEvent: (ev) => {
            events.push(ev)
            if (events.length === 2) {
              ac.abort()
              resolve()
            }
          },
        })
      })
      expect(events).toEqual([
        { ui: "phase", phase: "ready", mic_muted: false, voice_off: false },
        { ui: "caption", who: "user", text: "hello world" },
      ])
    } finally {
      server.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
