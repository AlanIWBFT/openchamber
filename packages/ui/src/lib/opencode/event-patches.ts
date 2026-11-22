import { type Message, type Metadata, type ModelRef, type PermissionRuleset, type Session, type StructuredError, type TokenUsageInfo } from "./model";

export type SessionPatch = {
  title?: string
  directory?: string
  projectID?: string
  subpath?: string | null
  agent?: string
  model?: ModelRef
  cost?: number
  tokens?: TokenUsageInfo
  permissions?: PermissionRuleset
  revert?: Session["revert"] | null
  outcome?: Session["outcome"]
  metadata?: Metadata
  time?: Partial<Omit<Session["time"], "archived">> & { archived?: number | null }
}

export type MessagePatch = {
  time?: { created?: number; firstToken?: number; streamed?: number; completed?: number }
  finish?: Extract<Message, { role: "assistant" }>["finish"]
  error?: StructuredError
  cost?: number
  tokens?: TokenUsageInfo
  snapshot?: { start?: string; end?: string; files?: string[] }
  retry?: Extract<Message, { role: "assistant" }>["retry"] | null
  shell?: { status: "running" | "exited" | "timeout" | "killed"; exit?: number; signal?: string; output?: Extract<Message, { role: "shell" }>["output"] }
}

export type SessionTurnStart = { at: number; source: "host" | "live" }

export const hostTurnStart = (startedAt: number, hostNow: number): SessionTurnStart => ({
  at: Date.now() - Math.max(0, hostNow - startedAt),
  source: "host",
})
