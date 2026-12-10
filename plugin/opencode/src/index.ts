// OpenCode V2 server plugin for parlar (voice conversation mode).
// Connects directly to parlard over its Unix socket (or Windows named pipe):
// - registers the native `say` tool (non-codemode, zero permission prompts)
// - injects parlar voice instructions only when voice mode is active on the session
// - registers /parlar:talk, /parlar:stop, /parlar:mute slash commands
// - bridges OpenCode session/tool lifecycle to parlard (real push wake, mid-turn steering, stop)
// - exposes typed RPC state and controls for the TUI plugin

import { Plugin } from "@opencode/plugin"
import { INSTRUCTIONS, SentenceStreamer, folderName, formatUtterances, toolDetail } from "./format.ts"
import {
  type Device,
  type Origin,
  type Phase,
  type SayKind,
  type SessionInfo,
  type UiEvent,
  type Utterance,
  callDaemon,
  socketPath,
  subscribeUi,
} from "./protocol.ts"
import { type HistoryLine, ParlarRpc, type ParlarSnapshot } from "./rpc.ts"

const QUICK_MS = 400
const CMD_MS = 3_000
const WAIT_MS = 300_000
const FRAME_MS = 125
const CAPTION_MS = 15_000
const FLARE_MS = 1_200
const METER = 8
const HISTORY_CAP = 200

type SessionTrack = {
  sessionID: string
  attached: boolean
  inTurn: boolean
  lastText: string
  saidInStep: boolean
  voiceTouched: boolean
  streamer: SentenceStreamer
  speakChain: Promise<void>
  waiterAbort?: AbortController
  waiterGen: number
}

export default Plugin.define({
  id: "parlar",
  async setup(ctx) {
    const dir = ctx.location.directory
    const rootAbort = new AbortController()
    const sessions = new Map<string, SessionTrack>()
    const rootCheckCache = new Map<string, boolean>()

    // Live daemon state shared with the TUI via RPC
    const state: {
      connected: boolean
      seen: boolean
      phase: Phase
      active: boolean
      muted: boolean
      voiceOff: boolean
      levels: number[]
      levelsDirty: boolean
      caption: { who: string; text: string; partial?: boolean } | null
      captionSession: string | null
      captionAt: number
      flare: boolean
      flareAt: number
      sessions: SessionInfo[]
      history: HistoryLine[]
      devices: { inputs: Device[]; outputs: Device[] } | null
    } = {
      connected: false,
      seen: false,
      phase: "stopped",
      active: false,
      muted: false,
      voiceOff: false,
      levels: [],
      levelsDirty: false,
      caption: null,
      captionSession: null,
      captionAt: 0,
      flare: false,
      flareAt: 0,
      sessions: [],
      history: [],
      devices: null,
    }

    let rpcEvents: {
      emit: (name: "state" | "notice", data: Record<string, unknown>) => Promise<void>
    } | null = null

    function snapshot(): ParlarSnapshot {
      return {
        connected: state.connected,
        phase: state.phase,
        active: state.active,
        muted: state.muted,
        voiceOff: state.voiceOff,
        levels: [...state.levels],
        caption: state.caption ? { ...state.caption } : null,
        captionSession: state.captionSession,
        flare: state.flare,
        sessions: state.sessions.map((s) => ({ ...s })),
        history: state.history.slice(-HISTORY_CAP),
        devices: state.devices
          ? {
              inputs: state.devices.inputs.map((d) => ({ ...d })),
              outputs: state.devices.outputs.map((d) => ({ ...d })),
            }
          : null,
      }
    }

    function emitState() {
      if (!rpcEvents) return
      void rpcEvents.emit("state", { snapshot: snapshot() }).catch(() => {})
    }

    function emitNotice(text: string) {
      if (!rpcEvents) return
      void rpcEvents.emit("notice", { text }).catch(() => {})
    }

    function makeOrigin(sessionID: string): Origin {
      return {
        session: sessionID,
        harness_pid: process.pid,
        cwd: dir,
        harness: "opencode",
      }
    }

    function isFocused(sessionID: string): boolean {
      return state.sessions.some((s) => s.session === sessionID && s.focused)
    }

    async function isOwnedRootSession(sessionID: string): Promise<boolean> {
      const cached = rootCheckCache.get(sessionID)
      if (cached !== undefined) return cached
      try {
        const raw = (await ctx.session.get({ sessionID })) as unknown as Record<string, unknown>
        const info = ((raw && typeof raw === "object" && "data" in raw ? raw.data : raw) ?? {}) as {
          parentID?: string | null
          directory?: string
          location?: { directory?: string }
        }
        const sessionDir = info?.directory ?? info?.location?.directory
        const ok = !info?.parentID && (!sessionDir || sessionDir === dir)
        rootCheckCache.set(sessionID, ok)
        return ok
      } catch {
        return false
      }
    }

    function getOrCreateTrack(sessionID: string): SessionTrack {
      let t = sessions.get(sessionID)
      if (!t) {
        t = {
          sessionID,
          attached: false,
          inTurn: false,
          lastText: "",
          saidInStep: false,
          voiceTouched: false,
          streamer: new SentenceStreamer(),
          speakChain: Promise.resolve(),
          waiterGen: 0,
        }
        sessions.set(sessionID, t)
      }
      return t
    }

    function enqueueSpeak(t: SessionTrack, text: string, kind: SayKind = "answer") {
      const trimmed = text.trim()
      if (!trimmed) return
      t.speakChain = t.speakChain.then(async () => {
        if (rootAbort.signal.aborted) return
        if (!state.connected || !state.active || !isFocused(t.sessionID)) return
        const res = await callDaemon(
          { op: "say", origin: makeOrigin(t.sessionID), text: trimmed, kind },
          { timeoutMs: 5_000, signal: rootAbort.signal },
        )
        if (res && res.kind === "said" && res.items.length > 0) {
          await deliverUtterances(t.sessionID, res.items)
        }
      })
    }

    async function ensureAttached(sessionID: string, armWaiter = true): Promise<SessionTrack | null> {
      const t = getOrCreateTrack(sessionID)
      if (!t.attached) {
        const res = await callDaemon(
          { op: "attach", origin: makeOrigin(sessionID), harness: "opencode", cwd: dir, mcp: false },
          { timeoutMs: QUICK_MS, signal: rootAbort.signal },
        )
        if (!res || res.kind !== "attached") return null
        t.attached = true
        if (res.active && res.focused) {
          t.voiceTouched = true
        }
      }
      if (armWaiter && !t.waiterAbort) {
        armWait(t, t.inTurn)
      }
      return t
    }

    function stopWaiter(t: SessionTrack) {
      t.waiterGen += 1
      t.waiterAbort?.abort()
      t.waiterAbort = undefined
    }

    function armWait(t: SessionTrack, parked: boolean) {
      stopWaiter(t)
      if (rootAbort.signal.aborted) return
      const gen = t.waiterGen
      const ac = new AbortController()
      t.waiterAbort = ac

      const onRootAbort = () => ac.abort()
      rootAbort.signal.addEventListener("abort", onRootAbort, { once: true })

      void (async () => {
        let nextParked = parked
        try {
          while (!ac.signal.aborted && !rootAbort.signal.aborted && t.waiterGen === gen) {
            const res = await callDaemon(
              {
                op: "wait",
                origin: makeOrigin(t.sessionID),
                timeout_ms: WAIT_MS,
                holds_turn: false,
                parked: nextParked,
              },
              { timeoutMs: WAIT_MS + 10_000, signal: ac.signal },
            )
            if (ac.signal.aborted || rootAbort.signal.aborted || t.waiterGen !== gen) break

            if (!res) {
              // parlard went down or restarted; wait briefly before reconnecting
              await sleep(3_000, ac.signal)
              nextParked = t.inTurn
              continue
            }

            if (res.kind === "utterances") {
              if (res.items.length > 0) {
                t.inTurn = true
                t.voiceTouched = true
                t.lastText = ""
                const delivered = await deliverUtterances(t.sessionID, res.items)
                if (!delivered) {
                  // Session is gone; stop waiting for it
                  sessions.delete(t.sessionID)
                  void callDaemon(
                    { op: "detach", origin: makeOrigin(t.sessionID), rebind: false },
                    { timeoutMs: QUICK_MS },
                  )
                  break
                }
                // Re-arm parked while this turn executes so an interrupt still wakes us
                nextParked = true
                continue
              }
              if (res.superseded) {
                // Replaced by a newer waiter or rejected because a Stop hook just continued the turn
                break
              }
              // Timed out cleanly; re-arm
              nextParked = t.inTurn
              continue
            }

            // Unexpected response; back off slightly
            await sleep(2_000, ac.signal)
            nextParked = t.inTurn
          }
        } finally {
          rootAbort.signal.removeEventListener("abort", onRootAbort)
          if (t.waiterAbort === ac) {
            t.waiterAbort = undefined
          }
        }
      })()
    }

    async function deliverUtterances(sessionID: string, items: Utterance[]): Promise<boolean> {
      const text = formatUtterances(items)
      if (!text) return true
      try {
        await ctx.session.prompt({
          sessionID,
          text,
          delivery: "steer",
        })
        return true
      } catch {
        return false
      }
    }

    async function refreshState(): Promise<void> {
      const res = await callDaemon({ op: "state" }, { timeoutMs: 1_500, signal: rootAbort.signal })
      if (!res || res.kind !== "state") return
      const prevFocused = state.sessions.find((s) => s.focused)?.session ?? null
      state.connected = true
      state.phase = res.phase
      state.active = res.active
      state.muted = res.mic_muted
      state.voiceOff = res.voice_off
      state.sessions = res.sessions

      const nowFocused = res.sessions.find((s) => s.focused)
      if (
        prevFocused &&
        sessions.has(prevFocused) &&
        nowFocused &&
        nowFocused.session !== prevFocused &&
        res.active
      ) {
        emitNotice(`Voice moved to ${folderName(nowFocused.cwd)}`)
      }

      // Re-adopt any OpenCode sessions for this directory (e.g. after a plugin reload)
      // and ensure the focused session has a waiter armed.
      for (const s of res.sessions) {
        if (s.session && s.harness === "opencode" && s.cwd === dir) {
          const t = getOrCreateTrack(s.session)
          t.attached = true
          if (res.active && s.focused) {
            t.voiceTouched = true
            if (!t.waiterAbort) armWait(t, t.inTurn)
          }
        }
      }

      emitState()
    }

    async function refreshDevices(): Promise<{ inputs: Device[]; outputs: Device[] }> {
      const res = await callDaemon({ op: "devices" }, { timeoutMs: 2_000, signal: rootAbort.signal })
      if (!res || res.kind !== "devices") {
        return state.devices ?? { inputs: [], outputs: [] }
      }
      state.devices = { inputs: res.inputs, outputs: res.outputs }
      emitState()
      return state.devices
    }

    async function startTalking(sessionID: string): Promise<{ ok: boolean; message: string }> {
      const t = getOrCreateTrack(sessionID)
      const res = await callDaemon(
        { op: "talk", origin: makeOrigin(sessionID), harness: "opencode", cwd: dir },
        { timeoutMs: CMD_MS, signal: rootAbort.signal },
      )
      if (!res) {
        return {
          ok: false,
          message: `parlard is not running on ${socketPath()}. Start it with \`parlard service\` or \`parlar daemon\`.`,
        }
      }
      if (res.kind === "error") {
        return { ok: false, message: res.message }
      }
      t.attached = true
      t.voiceTouched = true
      armWait(t, t.inTurn)
      await refreshState()
      return { ok: true, message: "Voice mode is on." }
    }

    // 1. Subscribe to parlard's UI stream
    subscribeUi({
      signal: rootAbort.signal,
      onConnect: () => {
        const wasDown = state.seen && !state.connected
        state.connected = true
        state.seen = true
        if (wasDown && state.active) {
          emitNotice("parlard is back")
        }
        // Re-attach known sessions after a parlard restart
        for (const t of sessions.values()) {
          t.attached = false
          void ensureAttached(t.sessionID, true)
        }
        void refreshState()
      },
      onDisconnect: () => {
        const wasActive = state.connected && state.phase !== "stopped"
        state.connected = false
        state.levels = []
        state.levelsDirty = false
        for (const t of sessions.values()) {
          t.attached = false
        }
        emitState()
        if (wasActive) {
          emitNotice("parlard stopped: voice is off until it is back")
        }
      },
      onEvent: (ev: UiEvent) => {
        const now = Date.now()
        switch (ev.ui) {
          case "phase": {
            state.connected = true
            state.phase = ev.phase
            state.active = ev.phase !== "stopped"
            state.muted = ev.mic_muted
            state.voiceOff = ev.voice_off
            state.levels = []
            state.levelsDirty = false
            emitState()
            void refreshState()
            break
          }
          case "levels": {
            const p = state.phase
            const level = p === "speaking" ? ev.agent : p === "listening" || p === "interrupting" ? ev.user : 0
            state.levels = [...state.levels, level].slice(-METER)
            state.levelsDirty = true
            break
          }
          case "tool": {
            if (!ev.ok) {
              state.flare = true
              state.flareAt = now
              emitState()
            }
            break
          }
          case "notice": {
            emitNotice(ev.text)
            break
          }
          case "caption": {
            state.caption = { who: ev.who, text: ev.text, partial: ev.partial }
            state.captionSession = ev.session ?? null
            state.captionAt = now
            if (!ev.partial) {
              const line: HistoryLine = {
                who: ev.who === "user" ? "you" : "parlar",
                text: ev.text,
                session: ev.session,
              }
              state.history = [...state.history, line].slice(-HISTORY_CAP)
            }
            emitState()
            break
          }
        }
      },
    })

    // Periodic UI frame tick (throttled audio meter, caption TTL, flare TTL)
    const frameTimer = setInterval(() => {
      const now = Date.now()
      let changed = false
      if (state.levelsDirty) {
        state.levelsDirty = false
        changed = true
      }
      if (state.caption && now - state.captionAt > CAPTION_MS) {
        state.caption = null
        state.captionSession = null
        changed = true
      }
      if (state.flare && now - state.flareAt > FLARE_MS) {
        state.flare = false
        changed = true
      }
      if (changed) emitState()
    }, FRAME_MS)

    // Periodic focus poll while voice is active (another harness may take focus)
    const focusTimer = setInterval(() => {
      if (state.connected && state.phase !== "stopped") {
        void refreshState()
      }
    }, 2_500)

    // 2. Register typed RPC for the TUI plugin
    const rpcReg = await ctx.rpc.register(ParlarRpc, {
      snapshot: async (input) => {
        const { includeDevices } = (input ?? {}) as { includeDevices?: boolean }
        await refreshState()
        if (includeDevices) await refreshDevices()
        return { snapshot: snapshot() }
      },
      talk: async (input) => {
        const { sessionID } = input as { sessionID: string }
        return await startTalking(sessionID)
      },
      start: async () => {
        const res = await callDaemon({ op: "set", active: true }, { timeoutMs: CMD_MS })
        await refreshState()
        return { ok: res?.kind === "ok" }
      },
      stop: async () => {
        const res = await callDaemon({ op: "set", active: false }, { timeoutMs: CMD_MS })
        await refreshState()
        return { ok: res?.kind === "ok" }
      },
      mute: async (input) => {
        const { muted } = input as { muted: boolean }
        const res = await callDaemon({ op: "set", mic_muted: muted }, { timeoutMs: CMD_MS })
        await refreshState()
        return { ok: res?.kind === "ok" }
      },
      voice: async (input) => {
        const { voiceOff } = input as { voiceOff: boolean }
        const res = await callDaemon({ op: "set", voice_off: voiceOff }, { timeoutMs: CMD_MS })
        await refreshState()
        return { ok: res?.kind === "ok" }
      },
      focus: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const res = await callDaemon({ op: "set", focus: sessionID }, { timeoutMs: CMD_MS })
        await refreshState()
        return { ok: res?.kind === "ok" }
      },
      setInput: async (input) => {
        const { id } = input as { id: string }
        const res = await callDaemon({ op: "set", input: id }, { timeoutMs: CMD_MS })
        await refreshDevices()
        return { ok: res?.kind === "ok" }
      },
      setOutput: async (input) => {
        const { id } = input as { id: string }
        const res = await callDaemon({ op: "set", output: id }, { timeoutMs: CMD_MS })
        await refreshDevices()
        return { ok: res?.kind === "ok" }
      },
    })
    rpcEvents = rpcReg.events as unknown as typeof rpcEvents

    // 3. Register the native `say` tool (non-codemode for direct, low-latency calls)
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "say",
        description:
          "Speak to the user out loud. Use only in voice mode. For answers, progress, " +
          "the step you are about to take, and questions. One to three short spoken sentences, " +
          "no code, paths or markdown. Returns anything the user said meanwhile.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "What to say, as spoken words." },
            kind: {
              type: "string",
              enum: ["answer", "status", "next", "question"],
              description:
                "answer: reply to the user. status: progress. next: the step you are about to take. " +
                "question: you need their input.",
            },
          },
          required: ["text"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (rawInput, context) => {
          const { text, kind } = rawInput as { text?: string; kind?: SayKind }
          if (!text || !text.trim()) {
            return { content: "say needs non-empty text." }
          }
          const sessionID = context.sessionID
          const t = await ensureAttached(sessionID, true)
          if (!t) {
            return { content: "Voice mode is off (parlard is not running). Continue in text." }
          }
          const res = await callDaemon(
            { op: "say", origin: makeOrigin(sessionID), text: text.trim(), kind: kind ?? "status" },
            { timeoutMs: 5_000, signal: context.signal },
          )
          if (!res) {
            return { content: "Voice mode is off (parlard is not running). Continue in text." }
          }
          if (res.kind === "error") {
            return { content: res.message }
          }
          if (res.kind !== "said") {
            return { content: "Unexpected reply from parlard." }
          }
          t.saidInStep = true
          let out = res.spoken
            ? "Said."
            : "Not spoken: this session does not have voice focus or voice output is off. Shown as text."
          if (res.items.length > 0) {
            out += `\nThe user said meanwhile:\n${formatUtterances(res.items)}`
          }
          return { content: out }
        },
      })
    })

    // 4. Register slash commands: /parlar:talk, /parlar:stop, /parlar:mute
    await ctx.command.transform((editor) => {
      editor.add({
        name: "parlar:talk",
        description: "Start a voice conversation with this session",
        execute: async ({ sessionID, delivery }) => {
          const result = await startTalking(sessionID)
          if (!result.ok) {
            await ctx.session.prompt({
              sessionID,
              delivery,
              text:
                `PARLAR_SETUP_NEEDED: ${result.message}\n\n` +
                "Do not call the say tool. In two or three sentences tell the user what is missing " +
                "and how to start parlard.",
            })
            return
          }
          const t = getOrCreateTrack(sessionID)
          t.inTurn = true
          t.voiceTouched = true
          armWait(t, true)
          await ctx.session.prompt({
            sessionID,
            delivery,
            text:
              "Voice mode is on and this session has voice focus. Greet the user in one short " +
              "spoken sentence, then wait for them to speak.",
          })
        },
      })

      editor.add({
        name: "parlar:stop",
        description: "Stop the voice conversation (the mic closes)",
        execute: async ({ sessionID }) => {
          await callDaemon({ op: "set", active: false }, { timeoutMs: CMD_MS })
          await refreshState()
          emitNotice("Voice mode stopped")
          await ctx.session.synthetic({
            sessionID,
            text: "Voice mode is off.",
            resume: false,
          })
        },
      })

      editor.add({
        name: "parlar:mute",
        description: "Mute or unmute the mic (use '/parlar:mute off' to unmute)",
        execute: async ({ sessionID, prompt }) => {
          const arg = prompt.text.trim().toLowerCase()
          const unmute = arg === "off" || arg === "unmute"
          const res = await callDaemon({ op: "set", mic_muted: !unmute }, { timeoutMs: CMD_MS })
          await refreshState()
          const msg = res ? (unmute ? "Mic on." : "Mic muted.") : "parlard is not running."
          emitNotice(msg)
          await ctx.session.synthetic({
            sessionID,
            text: msg,
            resume: false,
          })
        },
      })
    })

    // 5. Context hook: inject INSTRUCTIONS and expose `say` only when voice mode is active and focused here
    await ctx.session.hook("context", (event) => {
      const activeHere = state.connected && state.active && isFocused(event.sessionID)
      if (activeHere) {
        event.system.push({ type: "text", text: INSTRUCTIONS })
      } else {
        delete event.tools.say
      }
    })

    // 6. Prompt hook: notify parlard when a turn starts from a typed prompt
    await ctx.session.hook("prompt", async (event) => {
      if (!state.connected) return
      const sessionID = (event as unknown as { sessionID?: string }).sessionID
      if (!sessionID) return
      if (!(await isOwnedRootSession(sessionID))) return
      const t = await ensureAttached(sessionID, false)
      if (!t) return
      t.inTurn = true
      t.lastText = ""
      await callDaemon(
        { op: "event", origin: makeOrigin(sessionID), event: "turn_start" },
        { timeoutMs: QUICK_MS, signal: rootAbort.signal },
      )
      armWait(t, true)
    })

    // 7. Tool hooks: report tool start/end/error, block on spoken "stop", steer on mid-turn speech
    await ctx.tool.hook("execute.before", async (event) => {
      if (!state.connected || !state.active) return
      if (event.tool === "say") return
      const ev = event as unknown as { sessionID?: string; callID?: string; id?: string; tool: string; input: unknown }
      const sessionID = ev.sessionID
      if (!sessionID) return
      if (!(await isOwnedRootSession(sessionID))) return
      const call = ev.callID ?? ev.id ?? "main"
      const detail = toolDetail(ev.input)
      await callDaemon(
        { op: "event", origin: makeOrigin(sessionID), event: "tool_start", tool: ev.tool, detail, call },
        { timeoutMs: QUICK_MS, signal: rootAbort.signal },
      )
      const res = await callDaemon(
        { op: "claim_stop", origin: makeOrigin(sessionID), call },
        { timeoutMs: QUICK_MS, signal: rootAbort.signal },
      )
      if (res && res.kind === "utterances" && res.items.length > 0) {
        throw new Error(
          `The user asked you to stop, so this tool call was not run.\n${formatUtterances(res.items)}`,
        )
      }
    })

    await ctx.tool.hook("execute.after", async (event) => {
      if (!state.connected || !state.active) return
      if (event.tool === "say") return
      const ev = event as unknown as {
        sessionID?: string
        callID?: string
        id?: string
        tool: string
        status: "completed" | "error"
      }
      const sessionID = ev.sessionID
      if (!sessionID) return
      if (!(await isOwnedRootSession(sessionID))) return
      const call = ev.callID ?? ev.id ?? "main"
      await callDaemon(
        {
          op: "event",
          origin: makeOrigin(sessionID),
          event: ev.status === "error" ? "tool_error" : "tool_end",
          tool: ev.tool,
          call,
        },
        { timeoutMs: QUICK_MS, signal: rootAbort.signal },
      )
      const res = await callDaemon(
        { op: "claim", origin: makeOrigin(sessionID), at_stop: false },
        { timeoutMs: QUICK_MS, signal: rootAbort.signal },
      )
      if (res && res.kind === "utterances" && res.items.length > 0) {
        await deliverUtterances(sessionID, res.items)
      }
    })

    // 8. Server event stream: session lifecycle, last assistant text, turn end, interrupts
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.created",
            "session.deleted",
            "session.execution.started",
            "session.step.started",
            "session.text.started",
            "session.text.delta",
            "session.text.ended",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
          signal: rootAbort.signal,
        })) {
          if (rootAbort.signal.aborted) break

          switch (event.type) {
            case "session.created": {
              const data = event.data as unknown as {
                sessionID: string
                parentID?: string | null
                location?: { directory?: string }
              }
              if (data.parentID) {
                rootCheckCache.set(data.sessionID, false)
                break
              }
              if (data.location?.directory && data.location.directory !== dir) {
                rootCheckCache.set(data.sessionID, false)
                break
              }
              rootCheckCache.set(data.sessionID, true)
              if (state.connected) {
                await ensureAttached(data.sessionID, true)
              } else {
                getOrCreateTrack(data.sessionID)
              }
              break
            }

            case "session.deleted": {
              const data = event.data as unknown as { sessionID: string }
              rootCheckCache.delete(data.sessionID)
              const t = sessions.get(data.sessionID)
              if (t) {
                stopWaiter(t)
                sessions.delete(data.sessionID)
                void callDaemon(
                  { op: "detach", origin: makeOrigin(data.sessionID), rebind: false },
                  { timeoutMs: QUICK_MS },
                )
              }
              break
            }

            case "session.execution.started": {
              const data = event.data as unknown as { sessionID: string }
              if (!sessions.has(data.sessionID)) {
                if (!state.connected) break
                if (!(await isOwnedRootSession(data.sessionID))) break
              }
              const t = getOrCreateTrack(data.sessionID)
              t.inTurn = true
              t.lastText = ""
              if (state.connected) {
                await ensureAttached(data.sessionID, false)
                await callDaemon(
                  { op: "event", origin: makeOrigin(data.sessionID), event: "turn_start" },
                  { timeoutMs: QUICK_MS, signal: rootAbort.signal },
                )
                armWait(t, true)
              }
              break
            }

            case "session.step.started": {
              const data = event.data as unknown as { sessionID: string }
              const t = sessions.get(data.sessionID)
              if (t) {
                t.saidInStep = false
                t.streamer.reset()
              }
              break
            }

            case "session.text.started": {
              const data = event.data as unknown as { sessionID: string }
              const t = sessions.get(data.sessionID)
              if (t) {
                t.streamer.reset()
              }
              break
            }

            case "session.text.delta": {
              const data = event.data as unknown as { sessionID: string; delta?: string }
              const t = sessions.get(data.sessionID)
              if (!t || !data.delta || t.saidInStep) break
              if (!state.connected || !state.active || !isFocused(data.sessionID)) break
              const ready = t.streamer.push(data.delta)
              for (const sentence of ready) {
                enqueueSpeak(t, sentence, "answer")
              }
              break
            }

            case "session.text.ended": {
              const data = event.data as unknown as { sessionID: string; text?: string }
              const t = sessions.get(data.sessionID)
              if (!t || !data.text) break
              t.lastText = data.text
              if (t.saidInStep || !state.connected || !state.active || !isFocused(data.sessionID)) {
                t.streamer.reset()
                break
              }
              const tail = t.streamer.flush()
              if (tail.length > 0) {
                for (const sentence of tail) {
                  enqueueSpeak(t, sentence, "answer")
                }
              } else if (!t.streamer.hasStreamed && data.text.trim().length > 0) {
                enqueueSpeak(t, data.text, "answer")
              }
              t.saidInStep = true
              await t.speakChain
              break
            }

            case "session.execution.succeeded":
            case "session.execution.failed": {
              const data = event.data as unknown as { sessionID: string }
              const t = sessions.get(data.sessionID)
              if (!t) break
              t.inTurn = false
              if (!state.connected) break
              await callDaemon(
                {
                  op: "turn_end",
                  origin: makeOrigin(data.sessionID),
                  last_message: t.lastText || undefined,
                },
                { timeoutMs: QUICK_MS, signal: rootAbort.signal },
              )
              const claimed = await callDaemon(
                { op: "claim", origin: makeOrigin(data.sessionID), at_stop: true },
                { timeoutMs: QUICK_MS, signal: rootAbort.signal },
              )
              if (claimed && claimed.kind === "utterances" && claimed.items.length > 0) {
                t.inTurn = true
                t.lastText = ""
                await deliverUtterances(data.sessionID, claimed.items)
                armWait(t, true)
              } else {
                // Idle now: arm unparked Wait so parlard enters Ready and wakes on speech
                armWait(t, false)
              }
              break
            }

            case "session.execution.interrupted": {
              const data = event.data as unknown as { sessionID: string }
              const t = sessions.get(data.sessionID)
              if (!t) break
              t.inTurn = false
              if (!state.connected) break
              await callDaemon(
                { op: "event", origin: makeOrigin(data.sessionID), event: "interrupted" },
                { timeoutMs: QUICK_MS, signal: rootAbort.signal },
              )
              armWait(t, false)
              break
            }
          }
        }
      } catch {
        // Subscription closed on plugin unload
      }
    })()

    return async () => {
      clearInterval(frameTimer)
      clearInterval(focusTimer)
      rootAbort.abort()
      for (const t of sessions.values()) {
        stopWaiter(t)
      }
      sessions.clear()
      await rpcReg.dispose()
    }
  },
})

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
