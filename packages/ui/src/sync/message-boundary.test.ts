import { describe, expect, test } from "bun:test"
import type { Message } from "@/lib/opencode/model"
import { nextUserMessage, previousUserMessage } from "./message-boundary"

const message = (id: string, role: "user" | "assistant"): Message => {
  const base = { id, sessionID: "ses_1", time: { created: 1 } }
  return role === "user" ? { ...base, role } : { ...base, role, agent: "build", providerID: "test", modelID: "test" }
}

describe("message boundaries", () => {
  const messages = [
    message("msg_z_first", "user"),
    message("msg_y_assistant", "assistant"),
    message("msg_m_boundary", "user"),
    message("msg_b_assistant", "assistant"),
    message("msg_a_last", "user"),
  ]

  test("moves undo and restore boundaries between adjacent user messages", () => {
    expect(previousUserMessage(messages, "msg_m_boundary")?.id).toBe("msg_z_first")
    expect(nextUserMessage(messages, "msg_m_boundary")?.id).toBe("msg_a_last")
  })

  test("does not navigate from an absent revert boundary", () => {
    expect(previousUserMessage(messages, "msg_missing")).toBe(undefined)
    expect(nextUserMessage(messages, "msg_missing")).toBe(undefined)
  })

  test("undo and redo skip the user prompt owned by a synthetic revert marker", () => {
    const carrier: Message = { id: "ctx", sessionID: "ses_1", role: "synthetic", text: "context", time: { created: 1 } }
    const withContext = [...messages.slice(0, 2), carrier, ...messages.slice(2)]
    expect(previousUserMessage(withContext, carrier.id)?.id).toBe("msg_z_first")
    expect(nextUserMessage(withContext, carrier.id)?.id).toBe("msg_a_last")
    expect(nextUserMessage([...messages.slice(0, 2), carrier, messages[2]], carrier.id)).toBeUndefined()
  })
})
