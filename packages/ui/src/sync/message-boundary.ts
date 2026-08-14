import type { Message } from "@/lib/opencode/model"
import { findMessageIndex } from "./message-ordering"

export function previousUserMessage(messages: readonly Message[], messageID: string): Message | undefined {
  const boundary = findMessageIndex(messages, messageID)
  if (boundary < 0) return undefined
  for (let index = boundary - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return messages[index]
  }
  return undefined
}

export function nextUserMessage(messages: readonly Message[], messageID: string): Message | undefined {
  const boundary = findMessageIndex(messages, messageID)
  if (boundary < 0) return undefined
  // A revert marker can precede its user message on attached synthetic context.
  let foundRevertedUser = false
  for (let index = boundary; index < messages.length; index += 1) {
    if (messages[index]?.role !== "user") continue
    if (foundRevertedUser) return messages[index]
    foundRevertedUser = true
  }
  return undefined
}
