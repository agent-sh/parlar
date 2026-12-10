// Wire protocol client for parlard over Unix domain sockets (or Windows named pipes).
// Matches crates/parlar/src/proto.rs and crates/parlar/src/transport.rs.

import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

export type Utterance = {
  id: number
  text: string
  heard?: string
  revises?: number
  interrupted_after?: string
}

export type Harness = "claude" | "codex" | "opencode" | "other"
export type SayKind = "answer" | "status" | "next" | "question"
export type TurnEvent = "turn_start" | "tool_start" | "tool_end" | "tool_error" | "interrupted"

export type Phase =
  | "stopped"
  | "connecting"
  | "ready"
  | "listening"
  | "working"
  | "speaking"
  | "interrupting"

export type Origin = {
  session?: string
  pids?: number[]
  harness_pid?: number
  mcp?: boolean
  cwd?: string
  harness?: Harness
  transcript?: string
}

export type Request =
  | { op: "attach"; origin: Origin; harness: Harness; cwd: string; mcp: boolean }
  | { op: "detach"; origin: Origin; rebind?: boolean }
  | { op: "claim"; origin: Origin; at_stop: boolean }
  | { op: "claim_stop"; origin: Origin; call?: string }
  | { op: "wait"; origin: Origin; timeout_ms: number; holds_turn: boolean; parked: boolean }
  | { op: "say"; origin: Origin; text: string; kind?: SayKind }
  | { op: "event"; origin: Origin; event: TurnEvent; tool?: string; detail?: string; call?: string }
  | { op: "turn_end"; origin: Origin; last_message?: string }
  | { op: "transcript"; origin: Origin; rows?: boolean }
  | { op: "talk"; origin: Origin; harness: Harness; cwd: string }
  | { op: "hear"; text: string; heard?: string }
  | {
      op: "set"
      active?: boolean
      mic_muted?: boolean
      voice_off?: boolean
      focus?: string
      input?: string
      output?: string
    }
  | { op: "state" }
  | { op: "devices" }
  | { op: "subscribe" }

export type SessionInfo = {
  session: string | null
  harness: Harness
  cwd: string
  focused: boolean
  pending: number
  waiting: boolean
}

export type StateReport = {
  phase: Phase
  active: boolean
  mic_muted: boolean
  voice_off: boolean
  sessions: SessionInfo[]
}

export type Device = {
  id: string
  name: string
  current: boolean
}

export type Response =
  | { kind: "ok" }
  | { kind: "utterances"; items: Utterance[]; superseded?: boolean }
  | { kind: "attached"; focused: boolean; active: boolean }
  | { kind: "said"; spoken: boolean; items: Utterance[] }
  | { kind: "heard"; id: number; delivered_to: string | null }
  | ({ kind: "state" } & StateReport)
  | { kind: "devices"; inputs: Device[]; outputs: Device[] }
  | { kind: "transcript"; lines: string[] }
  | { kind: "error"; message: string }

export type UiEvent =
  | { ui: "notice"; text: string }
  | { ui: "phase"; phase: Phase; mic_muted: boolean; voice_off: boolean }
  | { ui: "levels"; user: number; agent: number }
  | { ui: "tool"; ok: boolean; name: string | null }
  | { ui: "caption"; who: string; text: string; session?: string; partial?: boolean; call?: string }

/**
 * Resolve parlard's socket/pipe path identically to crates/parlar/src/transport.rs.
 */
export function socketPath(): string {
  const override = process.env.PARLAR_SOCKET
  if (override && override.length > 0) return override

  if (process.platform === "win32") {
    const rawUser = (os.userInfo().username || process.env.USERNAME || "user").toLowerCase()
    const user = rawUser.replace(/[^a-z0-9]/g, "_")
    return `\\\\.\\pipe\\parlar-${user}`
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : 0
  let base = process.env.XDG_RUNTIME_DIR
  if (!base || base.length === 0) {
    const runUser = `/run/user/${uid}`
    try {
      if (fs.statSync(runUser).isDirectory()) {
        base = runUser
      }
    } catch {
      // macOS and non-systemd hosts fall back to temp dir
    }
  }
  if (!base || base.length === 0) {
    base = path.join(os.tmpdir(), `parlar-${uid}`)
  }
  return path.join(base, "parlar", "parlar.sock")
}

/**
 * Send one JSON-line request to parlard and read one JSON-line response.
 * Returns null if parlard is not running or times out.
 */
export function callDaemon(
  req: Request,
  options?: { timeoutMs?: number; signal?: AbortSignal; endpoint?: string },
): Promise<Response | null> {
  const timeoutMs = options?.timeoutMs ?? 500
  const signal = options?.signal
  const endpoint = options?.endpoint ?? socketPath()

  if (signal?.aborted) return Promise.resolve(null)

  return new Promise((resolve) => {
    let settled = false
    let buf = ""
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (value: Response | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onAbort)
      socket.destroy()
      resolve(value)
    }

    const onAbort = () => finish(null)
    const socket = net.createConnection(endpoint)

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true })
    }

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => finish(null), timeoutMs)
    }

    socket.on("connect", () => {
      try {
        socket.write(`${JSON.stringify(req)}\n`)
      } catch {
        finish(null)
      }
    })

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      const nl = buf.indexOf("\n")
      if (nl < 0) return
      const line = buf.slice(0, nl).trim()
      if (!line) {
        finish(null)
        return
      }
      try {
        finish(JSON.parse(line) as Response)
      } catch {
        finish(null)
      }
    })

    socket.on("error", () => finish(null))
    socket.on("end", () => finish(null))
    socket.on("close", () => finish(null))
  })
}

/**
 * Subscribe to parlard's Ui event stream with automatic reconnect until signal aborts.
 */
export function subscribeUi(options: {
  signal: AbortSignal
  endpoint?: string
  onEvent: (event: UiEvent) => void
  onConnect?: () => void
  onDisconnect?: () => void
  reconnectMs?: number
}): void {
  const { signal, onEvent, onConnect, onDisconnect } = options
  const reconnectMs = options.reconnectMs ?? 3000

  let timer: ReturnType<typeof setTimeout> | undefined
  let activeSocket: net.Socket | undefined

  const schedule = () => {
    if (signal.aborted) return
    timer = setTimeout(connectOnce, reconnectMs)
  }

  const connectOnce = () => {
    if (signal.aborted) return
    const endpoint = options.endpoint ?? socketPath()
    const socket = net.createConnection(endpoint)
    activeSocket = socket
    let buf = ""
    let connected = false

    socket.on("connect", () => {
      connected = true
      onConnect?.()
      try {
        socket.write(`${JSON.stringify({ op: "subscribe" })}\n`)
      } catch {
        socket.destroy()
      }
    })

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      let nl: number
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        try {
          onEvent(JSON.parse(line) as UiEvent)
        } catch {
          // ignore unknown or partial line
        }
      }
    })

    const handleClose = () => {
      if (activeSocket === socket) activeSocket = undefined
      if (connected) {
        connected = false
        onDisconnect?.()
      }
      schedule()
    }

    socket.on("error", () => {
      socket.destroy()
    })
    socket.on("close", handleClose)
  }

  signal.addEventListener(
    "abort",
    () => {
      if (timer) clearTimeout(timer)
      activeSocket?.destroy()
      activeSocket = undefined
    },
    { once: true },
  )

  connectOnce()
}
