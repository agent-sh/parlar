// Formatting helpers for the OpenCode parlar plugin.

import type { Utterance } from "./protocol.ts"

export const INSTRUCTIONS =
  "Voice mode is on. Your assistant text replies are both shown in the session and spoken aloud " +
  "automatically by parlar. Keep replies to one to three short, natural spoken sentences: no " +
  "code blocks, file paths, logs, or markdown formatting. Name files by their short name, round " +
  "numbers, and answer directly like a colleague talking while working. Before a long tool call, " +
  "write one short sentence saying what you are about to do. Keep tool calls, diffs, and file " +
  "edits in the session as usual.\n\n" +
  "Details:\n" +
  "- Messages prefixed with [voice] come from speech recognition and may contain recognition " +
  "errors. When the user corrects themselves, the last version wins. Use repo context to infer " +
  "misheard names.\n" +
  "- A [voice] message arriving mid-turn is steering: take it into account right away.\n" +
  "- If the user says stop, stop the current action and briefly say what state things are in.\n" +
  "- You do not need to call the say tool for normal replies, because your text is already spoken " +
  "aloud. Only use say if you need to speak a short status update without writing a message."

export const ACTIVATED =
  "Voice mode is on. Talk to the user through the say tool as described " +
  "in the parlar server instructions: short spoken sentences, no code or paths."

function cleanUtteranceText(raw: string): string {
  let text = raw.trim()
  if (text.startsWith(ACTIVATED)) {
    text = text.slice(ACTIVATED.length).trimStart()
  }
  return text
}

/**
 * Format spoken utterances cleanly for OpenCode without repeating raw `heard` text
 * or per-turn instruction boilerplate (already supplied in system instructions).
 */
export function formatUtterances(items: readonly Utterance[]): string {
  const parts: string[] = []
  for (const u of items) {
    const text = cleanUtteranceText(u.text)
    if (!text) continue
    let block = `[voice] ${text}`
    if (u.interrupted_after && u.interrupted_after.trim().length > 0) {
      block += `\n(interrupted you after: "${u.interrupted_after.trim()}")`
    }
    parts.push(block)
  }
  return parts.join("\n")
}

const STOP_WORDS = [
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
]

export function isStop(text: string): boolean {
  const t = text.trim().replace(/^[^a-zA-Z0-9]+/, "").toLowerCase()
  return STOP_WORDS.some((w) => {
    if (!t.startsWith(w)) return false
    const rest = t.slice(w.length)
    return rest.length === 0 || /^[^a-zA-Z0-9]/.test(rest)
  })
}

export type VoiceControlCommand =
  | { kind: "mute" }
  | { kind: "unmute" }
  | { kind: "stop_conversation" }
  | { kind: "list_sessions" }
  | { kind: "switch_session"; target: string; explicit: boolean }

const MUTE_PHRASES = new Set([
  "mute",
  "mute me",
  "mute mic",
  "mute the mic",
  "mute microphone",
  "mute the microphone",
])

const UNMUTE_PHRASES = new Set([
  "unmute",
  "unmute me",
  "unmute mic",
  "unmute the mic",
  "unmute microphone",
  "unmute the microphone",
  "mute off",
])

const STOP_CONVERSATION_PHRASES = new Set([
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
])

const LIST_SESSIONS_PHRASES = new Set([
  "switch session",
  "switch sessions",
  "change session",
  "which sessions are open",
  "what sessions are open",
  "list sessions",
  "list open sessions",
  "show sessions",
  "show open sessions",
])

function normalizeControl(raw: string): string {
  let t = cleanUtteranceText(raw)
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  t = t.replace(/^(?:(?:please|okay|ok|hey|parlar|um|uh)\s+)+/, "")
  t = t.replace(/(?:\s+please)+$/, "").trim()
  return t
}

/**
 * Detect standalone voice control commands ("mute", "stop the conversation", "switch session",
 * "switch session to <name>"). Never triggers when embedded inside a longer sentence.
 */
export function voiceControlCommand(raw: string): VoiceControlCommand | null {
  const t = normalizeControl(raw)
  if (!t) return null
  if (MUTE_PHRASES.has(t)) return { kind: "mute" }
  if (UNMUTE_PHRASES.has(t)) return { kind: "unmute" }
  if (STOP_CONVERSATION_PHRASES.has(t)) return { kind: "stop_conversation" }
  if (LIST_SESSIONS_PHRASES.has(t)) return { kind: "list_sessions" }

  const explicit =
    t.match(/^(?:switch|change|go|move|talk)\s+(?:the\s+)?session\s+(?:to\s+)?(.+)$/) ??
    t.match(/^(?:switch|talk|move)\s+to\s+session\s+(.+)$/)
  if (explicit && explicit[1]) {
    return { kind: "switch_session", target: explicit[1].trim(), explicit: true }
  }

  const implicit = t.match(/^(?:switch\s+to|talk\s+to|focus\s+on|focus)\s+(.+)$/)
  if (implicit && implicit[1] && implicit[1].trim().split(" ").length <= 3) {
    return { kind: "switch_session", target: implicit[1].trim(), explicit: false }
  }
  return null
}

const ORDINALS: Record<string, number> = {
  "1": 1, one: 1, first: 1,
  "2": 2, two: 2, second: 2,
  "3": 3, three: 3, third: 3,
  "4": 4, four: 4, fourth: 4,
  "5": 5, five: 5, fifth: 5,
  "6": 6, six: 6, sixth: 6,
  "7": 7, seven: 7, seventh: 7,
  "8": 8, eight: 8, eighth: 8,
  "9": 9, nine: 9, ninth: 9,
}

export function matchSessionChoice<T extends { session: string | null; cwd: string; harness: string }>(
  raw: string,
  sessions: readonly T[],
): T | "cancel" | null {
  const t = normalizeControl(raw)
  if (!t) return null
  if (/^(?:cancel|never\s*mind|stay|stay here|keep this|none|no)$/.test(t)) {
    return "cancel"
  }

  // Try ordinal / number match: "2", "two", "number two", "the second one", "session 2"
  const numClean = t
    .replace(/^(?:the|number|session|option|pick|choose|switch to|go to|talk to)\s+/g, "")
    .replace(/\s+(?:one|session)$/, "")
    .trim()
  const idx = ORDINALS[numClean]
  if (idx !== undefined && idx >= 1 && idx <= sessions.length) {
    return sessions[idx - 1]
  }

  // Try folder name or harness match
  const cleanTarget = t
    .replace(/^(?:the|session|pick|choose|switch to|go to|talk to)\s+/g, "")
    .trim()
  if (!cleanTarget) return null

  const exactFolder = sessions.find((s) => folderName(s.cwd).toLowerCase() === cleanTarget)
  if (exactFolder) return exactFolder

  const partialFolder = sessions.find((s) => folderName(s.cwd).toLowerCase().includes(cleanTarget))
  if (partialFolder) return partialFolder

  const byHarness = sessions.find((s) => s.harness.toLowerCase() === cleanTarget)
  if (byHarness) return byHarness

  const combined = sessions.find((s) =>
    `${folderName(s.cwd)} ${s.harness}`.toLowerCase().includes(cleanTarget),
  )
  return combined ?? null
}

export function describeSessionsForSpeech(
  sessions: readonly { session: string | null; cwd: string; harness: string; focused: boolean }[],
): string {
  if (sessions.length === 0) return "No other sessions are attached right now."
  if (sessions.length === 1) {
    const s = sessions[0]
    return `Only one session is open: ${folderName(s.cwd)} on ${s.harness}.`
  }
  const items = sessions.map((s, i) => {
    const name = folderName(s.cwd) || "session"
    const mark = s.focused ? ", current" : ""
    return `${i + 1}, ${name} on ${s.harness}${mark}`
  })
  return `You have ${sessions.length} sessions open. ${items.join(". ")}. Say a number or name to switch.`
}

export function toolDetail(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined
  const args = input as Record<string, unknown>
  for (const key of ["description", "justification"]) {
    const val = args[key]
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim()
    }
  }
  const cmd = typeof args.command === "string" ? args.command.trim() : ""
  if (cmd.length > 0 && cmd.length <= 32 && /^[a-zA-Z0-9 _.-]+$/.test(cmd)) {
    return `running ${cmd}`
  }
  return undefined
}

export function folderName(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? cwd
}

/**
 * Buffers streaming assistant text deltas and yields complete sentences as soon as they finish,
 * skipping fenced code blocks so parlard starts speaking before the full reply finishes.
 */
export class SentenceStreamer {
  private buf = ""
  private inFence = false
  private streamedAny = false

  reset() {
    this.buf = ""
    this.inFence = false
    this.streamedAny = false
  }

  get hasStreamed(): boolean {
    return this.streamedAny
  }

  push(delta: string): string[] {
    if (!delta) return []
    this.buf += delta
    return this.drain(false)
  }

  flush(): string[] {
    return this.drain(true)
  }

  private drain(final: boolean): string[] {
    const out: string[] = []

    while (this.buf.length > 0) {
      // Handle fenced code blocks line-by-line
      const fenceIdx = this.buf.indexOf("```")
      if (this.inFence) {
        if (fenceIdx < 0) {
          if (final) this.buf = ""
          break
        }
        // Skip closing fence and any trailing characters on its line
        const afterFence = this.buf.indexOf("\n", fenceIdx + 3)
        if (afterFence < 0) {
          this.buf = final ? "" : this.buf.slice(fenceIdx)
          if (final) this.inFence = false
          break
        }
        this.buf = this.buf.slice(afterFence + 1)
        this.inFence = false
        continue
      }

      // Limit sentence search to text before an opening code fence
      const limit = fenceIdx >= 0 ? fenceIdx : this.buf.length
      const slice = this.buf.slice(0, limit)
      const cut = findSentenceEnd(slice)

      if (cut >= 0) {
        const sentence = slice.slice(0, cut).trim()
        this.buf = this.buf.slice(cut).replace(/^\s+/, "")
        if (sentence.length > 0) {
          this.streamedAny = true
          out.push(sentence)
        }
        continue
      }

      if (fenceIdx >= 0) {
        // Emit text before the opening fence, then enter fence mode
        const before = slice.trim()
        if (before.length > 0) {
          this.streamedAny = true
          out.push(before)
        }
        const afterOpen = this.buf.indexOf("\n", fenceIdx + 3)
        if (afterOpen < 0) {
          this.buf = final ? "" : this.buf.slice(fenceIdx)
          break
        }
        this.buf = this.buf.slice(afterOpen + 1)
        this.inFence = true
        continue
      }

      if (final) {
        const rest = this.buf.trim()
        this.buf = ""
        if (rest.length > 0) {
          this.streamedAny = true
          out.push(rest)
        }
      }
      break
    }

    return out
  }
}

function findSentenceEnd(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    // Paragraph break
    if (ch === "\n" && text[i + 1] === "\n") {
      if (text.slice(0, i).trim().length > 0) return i + 2
    }
    if (ch === "." || ch === "!" || ch === "?") {
      const next = text[i + 1]
      if (next !== " " && next !== "\n" && next !== "\t") continue
      const candidate = text.slice(0, i + 1).trim()
      // Avoid splitting very short abbreviations or list numbers like "1." or "e.g."
      if (candidate.length < 12) continue
      if (/(?:^|\s)(?:Mr|Mrs|Ms|Dr|vs|etc|e\.g|i\.e|\d+)\.$/i.test(candidate)) continue
      return i + 1
    }
  }
  return -1
}
