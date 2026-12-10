// OpenCode V2 TUI plugin for parlar:
// - Live voice strip above the session composer when voice mode is on
// - /parlar session panel with conversation history, session focus picker, and mic/speaker pickers
// - Palette commands for talk, mute, voice output, and stop

import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { For, Show, createMemo, createSignal } from "solid-js"
import { folderName } from "./format.ts"
import type { Device, Phase } from "./protocol.ts"
import { ParlarRpc, type ParlarSnapshot } from "./rpc.ts"

const USER_COLOR = "#5fafff"
const AGENT_COLOR = "#ffaf00"
const ERROR_COLOR = "#ff5f5f"

const PANEL_NAME = "parlar.panel"
const BARS = "▁▂▃▄▅▆▇█"
const METER_WIDTH = 8
const WORD_WIDTH = 10

const WORDS: Record<Phase, string> = {
  stopped: "off",
  connecting: "connecting",
  ready: "ready",
  listening: "listening",
  interrupting: "listening",
  working: "working",
  speaking: "speaking",
}

const EMPTY_SNAPSHOT: ParlarSnapshot = {
  connected: false,
  phase: "stopped",
  active: false,
  muted: false,
  voiceOff: false,
  levels: [],
  caption: null,
  captionSession: null,
  flare: false,
  sessions: [],
  history: [],
  devices: null,
}

function renderMeter(levels: readonly number[]): string {
  return levels
    .map((l) => BARS[Math.min(BARS.length - 1, Math.floor(Math.sqrt(Math.max(0, l)) * BARS.length))])
    .join("")
    .padEnd(METER_WIDTH)
}

function dedupeDevices(list: readonly Device[]): Device[] {
  const one = list.filter((d, i) => d.current || list.findIndex((x) => x.name === d.name) === i)
  return [...one.filter((d) => d.current), ...one.filter((d) => !d.current)]
}

export default Plugin.define({
  id: "parlar.tui",
  setup(context) {
    const rpc = context.client.rpc(ParlarRpc)
    const [snap, setSnap] = createSignal<ParlarSnapshot>(EMPTY_SNAPSHOT)

    const currentSessionID = (): string | undefined => {
      const route = context.ui.router.current()
      return route?.type === "session" ? route.sessionID : undefined
    }

    const syncSnapshot = async (includeDevices = false) => {
      try {
        const res = (await rpc.snapshot({ includeDevices })) as { snapshot?: ParlarSnapshot }
        if (res?.snapshot) setSnap(res.snapshot)
      } catch {
        // server plugin may still be loading
      }
    }

    const stopState = rpc.events.on("state", (event) => {
      const data = event.data as { snapshot?: ParlarSnapshot }
      if (data?.snapshot) setSnap(data.snapshot)
    })

    const stopNotice = rpc.events.on("notice", (event) => {
      const data = event.data as { text?: string }
      if (data?.text) {
        context.ui.toast.show({
          title: "Parlar",
          message: data.text,
          duration: 8_000,
        })
      }
    })

    void syncSnapshot(false)

    // Global commands: /parlar opens the voice panel; palette shortcuts control voice quickly
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "parlar.panel",
          title: "Open voice panel",
          group: "Parlar",
          palette: true,
          slash: { name: "parlar", aliases: ["voice"] },
          run: async () => {
            if (context.ui.panel.current()?.name === PANEL_NAME) {
              context.ui.panel.close()
              return
            }
            const opened = context.ui.panel.open(PANEL_NAME)
            if (!opened) {
              context.ui.toast.show({
                title: "Parlar",
                message: "Open a session first to view the voice panel.",
              })
              return
            }
            await syncSnapshot(true)
          },
        },
        {
          id: "parlar.talk",
          title: "Talk to this session",
          group: "Parlar",
          palette: true,
          run: async () => {
            const sid = currentSessionID()
            if (!sid) {
              context.ui.toast.show({ title: "Parlar", message: "Open a session first." })
              return
            }
            const res = (await rpc.talk({ sessionID: sid })) as { ok: boolean; message: string }
            context.ui.toast.show({
              title: "Parlar",
              message: res.message,
              variant: res.ok ? "success" : "error",
            })
          },
        },
        {
          id: "parlar.mute",
          title: "Toggle mic mute",
          group: "Parlar",
          palette: true,
          run: async () => {
            const next = !snap().muted
            await rpc.mute({ muted: next })
            context.ui.toast.show({ title: "Parlar", message: next ? "Mic muted" : "Mic on" })
          },
        },
        {
          id: "parlar.voice",
          title: "Toggle spoken voice output",
          group: "Parlar",
          palette: true,
          run: async () => {
            const next = !snap().voiceOff
            await rpc.voice({ voiceOff: next })
            context.ui.toast.show({ title: "Parlar", message: next ? "Captions only (voice off)" : "Voice on" })
          },
        },
        {
          id: "parlar.stop",
          title: "Stop voice conversation",
          group: "Parlar",
          palette: true,
          run: async () => {
            await rpc.stop({})
            context.ui.toast.show({ title: "Parlar", message: "Voice mode stopped" })
          },
        },
      ],
    }))

    // Voice strip above the session composer (only shown while a conversation is active)
    const disposeStrip = context.ui.slot({
      append: "session.composer.top",
      render: (slotProps: { sessionID?: string }) => {
        const s = snap
        const sid = () => slotProps?.sessionID ?? currentSessionID()
        const focused = createMemo(() => {
          const id = sid()
          return !!id && s().sessions.some((x) => x.session === id && x.focused)
        })
        const metering = createMemo(() => {
          const p = s().phase
          return p === "listening" || p === "interrupting" || p === "speaking"
        })
        const word = createMemo(() => (s().muted ? "mic muted" : WORDS[s().phase]))
        const talkColor = createMemo(() => (s().phase === "speaking" ? AGENT_COLOR : USER_COLOR))
        const statusColor = createMemo(() => {
          const cur = s()
          if (cur.flare) return ERROR_COLOR
          if (cur.muted || !focused()) return context.theme.text.muted
          if (cur.phase === "working") return AGENT_COLOR
          return talkColor()
        })
        const captionLine = createMemo(() => {
          const cur = s()
          if (!cur.caption) return null
          const mine = cur.captionSession ? cur.captionSession === sid() : focused()
          if (!mine) return null
          const who = cur.caption.who === "user" ? "you" : cur.caption.who === "parlar" ? "parlar" : "agent"
          return `${who}: ${cur.caption.text}`
        })

        return (
          <Show when={s().connected && s().phase !== "stopped"}>
            <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1}>
              <text fg={statusColor()}>
                {focused() ? "●" : "○"} voice {word().padEnd(WORD_WIDTH)}
              </text>
              <Show when={metering()}>
                <text fg={talkColor()}>{renderMeter(s().levels)}</text>
              </Show>
              <Show when={!focused()}>
                <text fg={context.theme.text.muted}>not focused here</text>
              </Show>
              <Show when={s().voiceOff}>
                <text fg={context.theme.text.muted}>captions only</text>
              </Show>
              <Show when={captionLine()}>
                {(line) => <text fg={context.theme.text.muted}>{line()}</text>}
              </Show>
              <text fg={context.theme.text.muted}>[/parlar]</text>
            </box>
          </Show>
        )
      },
    })

    // Full voice panel in session.panel (/parlar)
    function ParlarPanel(props: { panel: PanelInput }) {
      const pluginCtx = usePlugin()
      const s = snap
      const sid = () => props.panel.sessionID

      const focusedHere = createMemo(() => s().sessions.some((x) => x.session === sid() && x.focused))
      const focusedSession = createMemo(() => s().sessions.find((x) => x.focused))
      const conversing = createMemo(() => s().connected && s().phase !== "stopped")
      const statusWord = createMemo(() => {
        const cur = s()
        if (!cur.connected) return "parlard is not running"
        if (cur.muted) return "mic muted"
        return WORDS[cur.phase]
      })

      const currentInput = createMemo(() => {
        const list = dedupeDevices(s().devices?.inputs ?? [])
        return list.find((d) => d.current)?.name ?? "none"
      })
      const currentOutput = createMemo(() => {
        const list = dedupeDevices(s().devices?.outputs ?? [])
        return list.find((d) => d.current)?.name ?? "none"
      })

      const pickDevice = async (kind: "input" | "output") => {
        await syncSnapshot(true)
        const list = dedupeDevices(kind === "input" ? (s().devices?.inputs ?? []) : (s().devices?.outputs ?? []))
        if (list.length === 0) {
          pluginCtx.ui.toast.show({ title: "Parlar", message: `No ${kind} devices reported.` })
          return
        }
        const chosen = await pluginCtx.ui.dialog.select({
          title: kind === "input" ? "Select microphone" : "Select speaker",
          current: list.find((d) => d.current)?.id,
          options: list.map((d) => ({
            title: d.name,
            value: d.id,
            description: d.current ? "current" : d.id,
          })),
        })
        if (!chosen) return
        if (kind === "input") await rpc.setInput({ id: chosen })
        else await rpc.setOutput({ id: chosen })
        await syncSnapshot(true)
      }

      const pickSession = async () => {
        await syncSnapshot(false)
        const list = s().sessions.filter((x) => x.session)
        const options = [
          {
            title: `${folderName(pluginCtx.location?.directory ?? "")} (this session)`,
            value: `__here__:${sid()}`,
            description: focusedHere() ? "focused" : "switch voice focus here",
          },
          ...list
            .filter((x) => x.session !== sid())
            .map((x) => ({
              title: `${folderName(x.cwd)} (${x.harness})`,
              value: x.session!,
              description: x.focused ? "focused" : x.cwd,
            })),
        ]
        const chosen = await pluginCtx.ui.dialog.select({
          title: "Talk to session",
          options,
        })
        if (!chosen) return
        if (chosen.startsWith("__here__:")) {
          await rpc.talk({ sessionID: sid() })
        } else {
          await rpc.focus({ sessionID: chosen })
        }
        await syncSnapshot(false)
      }

      pluginCtx.keymap.layer(() => ({
        commands: [
          {
            id: "parlar.panel.talk",
            title: "Talk here",
            bind: "t",
            run: async () => {
              await rpc.talk({ sessionID: sid() })
              await syncSnapshot(false)
            },
          },
          {
            id: "parlar.panel.mute",
            title: "Mute/unmute mic",
            bind: "m",
            run: async () => {
              await rpc.mute({ muted: !s().muted })
            },
          },
          {
            id: "parlar.panel.voice",
            title: "Toggle voice output",
            bind: "v",
            run: async () => {
              await rpc.voice({ voiceOff: !s().voiceOff })
            },
          },
          {
            id: "parlar.panel.power",
            title: "Start/stop voice",
            bind: "s",
            run: async () => {
              if (conversing()) await rpc.stop({})
              else await rpc.start({})
            },
          },
          {
            id: "parlar.panel.session",
            title: "Switch focused session",
            bind: "w",
            run: pickSession,
          },
          {
            id: "parlar.panel.mic",
            title: "Select mic",
            bind: "i",
            run: () => pickDevice("input"),
          },
          {
            id: "parlar.panel.speaker",
            title: "Select speaker",
            bind: "o",
            run: () => pickDevice("output"),
          },
          {
            id: "parlar.panel.refresh",
            title: "Refresh devices and state",
            bind: "r",
            run: () => syncSnapshot(true),
          },
          {
            id: "parlar.panel.fullscreen",
            title: "Toggle fullscreen",
            bind: "f",
            run: () => props.panel.toggleFullscreen(),
          },
          {
            id: "parlar.panel.close",
            title: "Close voice panel",
            bind: "q",
            run: () => props.panel.close(),
          },
        ],
      }))

      return (
        <box flexDirection="column" padding={1} gap={1}>
          <box flexDirection="row" gap={2}>
            <text fg={focusedHere() ? USER_COLOR : pluginCtx.theme.text.base}>
              {focusedHere() ? "●" : "○"} voice {statusWord()}
            </text>
            <Show when={s().voiceOff}>
              <text fg={pluginCtx.theme.text.muted}>(captions only)</text>
            </Show>
          </box>

          <box flexDirection="column">
            <text fg={pluginCtx.theme.text.muted}>
              Talking to: {focusedSession() ? `${folderName(focusedSession()!.cwd)} (${focusedSession()!.harness})` : "nobody"}
            </text>
            <text fg={pluginCtx.theme.text.muted}>Mic: {currentInput()}</text>
            <text fg={pluginCtx.theme.text.muted}>Speaker: {currentOutput()}</text>
          </box>

          <text fg={pluginCtx.theme.text.muted}>
            [t] talk here  [m] {s().muted ? "unmute" : "mute"}  [v] {s().voiceOff ? "voice on" : "voice off"}  [s]{" "}
            {conversing() ? "stop" : "start"}  [w] session  [i] mic  [o] speaker  [q] close
          </text>

          <box flexDirection="column" marginTop={1}>
            <Show when={s().history.length === 0}>
              <text fg={pluginCtx.theme.text.muted}>Nothing said yet.</text>
            </Show>
            <For each={s().history.slice(-30)}>
              {(line) => (
                <text fg={line.who === "you" ? USER_COLOR : AGENT_COLOR}>
                  {line.who} ▸ {line.text}
                </text>
              )}
            </For>
          </box>
        </box>
      )
    }

    const disposePanel = context.ui.slot({
      append: "session.panel",
      render: (panel: PanelInput) => (
        <Show when={panel.name === PANEL_NAME}>
          <ParlarPanel panel={panel} />
        </Show>
      ),
    })

    return () => {
      stopState()
      stopNotice()
      disposeStrip()
      disposePanel()
    }
  },
})
