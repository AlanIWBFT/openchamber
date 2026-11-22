import type { Message } from "@/lib/opencode/model"
import { isUserMessage } from "./session-cold-window"

export type SessionMessageRequirement =
  | { kind: "message"; messageID: string }
  | { kind: "message-context"; messageID: string }
  | { kind: "latest-user" }
  | { kind: "previous-user"; messageID: string }

export function hasSessionMessageRequirement(messages: readonly Message[], requirement: SessionMessageRequirement, complete = false): boolean {
  if (requirement.kind === "message") return messages.some((message) => message.id === requirement.messageID)
  if (requirement.kind === "latest-user") return messages.some(isUserMessage)
  const boundary = messages.findIndex((message) => message.id === requirement.messageID)
  if (boundary < 0) return false
  if (requirement.kind === "previous-user") return messages.slice(0, boundary).some(isUserMessage)
  for (let index = boundary - 1; index >= 0; index -= 1) {
    if (messages[index].role !== "synthetic") return true
  }
  return complete
}
