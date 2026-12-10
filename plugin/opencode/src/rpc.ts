// Typed RPC contract shared between the OpenCode server plugin and TUI plugin.

import { Rpc } from "@opencode/plugin/rpc"
import type { Device, Phase, SessionInfo } from "./protocol.ts"

export type HistoryLine = {
  who: "you" | "parlar"
  text: string
  session?: string
}

export type Caption = {
  who: string
  text: string
  partial?: boolean
}

export type ParlarSnapshot = {
  connected: boolean
  phase: Phase
  active: boolean
  muted: boolean
  voiceOff: boolean
  levels: number[]
  caption: Caption | null
  captionSession: string | null
  flare: boolean
  sessions: SessionInfo[]
  history: HistoryLine[]
  devices: { inputs: Device[]; outputs: Device[] } | null
}

const emptyObj = { type: "object", additionalProperties: false } as const

export const ParlarRpc = Rpc.define({
  id: "parlar",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: {
          includeDevices: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          snapshot: { type: "object" },
        },
        required: ["snapshot"],
        additionalProperties: false,
      },
    },
    talk: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["ok", "message"],
        additionalProperties: false,
      },
    },
    start: {
      input: emptyObj,
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    stop: {
      input: emptyObj,
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    mute: {
      input: {
        type: "object",
        properties: { muted: { type: "boolean" } },
        required: ["muted"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    voice: {
      input: {
        type: "object",
        properties: { voiceOff: { type: "boolean" } },
        required: ["voiceOff"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    focus: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    setInput: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    setOutput: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    state: {
      schema: {
        type: "object",
        properties: {
          snapshot: { type: "object" },
        },
        required: ["snapshot"],
        additionalProperties: false,
      },
    },
    notice: {
      schema: {
        type: "object",
        properties: {
          text: { type: "string" },
        },
        required: ["text"],
        additionalProperties: false,
      },
    },
  },
})
