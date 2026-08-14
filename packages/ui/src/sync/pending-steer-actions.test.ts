import { describe, expect, test } from "bun:test"
import { OpencodeApiError } from "@/lib/opencode/client"
import type { Metadata, SyntheticMessage, UserMessage } from "@/lib/opencode/model"
import { pendingSteerContext, withdrawFromInbox } from "./pending-steer-actions"

type Step = "ok" | number

// The OpenCode inbox as the server answers it: cancel succeeds even for an item it already delivered.
const inbox = (cancel: Step, read: Step) => {
  const calls: string[] = []
  const answer = (operation: string, step: Step) => {
    if (step !== "ok") throw new OpencodeApiError(operation, "refused", { status: step })
  }
  return {
    calls,
    client: {
      cancelInboxItem: async (sessionId: string, inboxId: string) => {
        calls.push(`cancel ${sessionId}/${inboxId}`)
        answer("session.inbox.cancel", cancel)
      },
      getSessionMessage: async (sessionId: string, messageId: string) => {
        calls.push(`read ${sessionId}/${messageId}`)
        answer("session.message.get", read)
        return { info: { id: messageId, sessionID: sessionId, role: "user" as const, time: { created: 1 } }, parts: [] }
      },
    },
  }
}

describe("pending steer withdrawal", () => {
  const prompt: UserMessage = { role: "user", id: "prompt", sessionID: "s", time: { created: 4 }, pending: true, steer: true }
  const context = (id: string, metadata?: Metadata): SyntheticMessage =>
    ({ role: "synthetic", id, text: id, metadata, sessionID: "s", time: { created: 1 }, pending: true })

  test("a recovered answer can be deleted but cannot be resubmitted as plain text", () => {
    const answer = { ...prompt, metadata: { openchamberRecoveredQuestionAnswer: { messageId: "q", toolId: "tool", questions: [], answers: [["Yes"]] } } }
    expect(pendingSteerContext([answer], prompt.id, "edit")).toBeNull()
    expect(pendingSteerContext([answer], prompt.id, "queue")).toBeNull()
    expect(pendingSteerContext([answer], prompt.id, "delete")).toEqual([])
  })

  test("withdrawal takes only plain and attached context after an independent answer or job result", () => {
    const independent = [
      context("card", { openchamberUiBlockAnswer: { block: "card" } }),
      context("page", { source: "openchamber-page-answer" }),
      context("share", { source: "openchamber-share-answer" }),
      context("lead", { openchamberLeadAnswer: { answers: [{ id: "q", at: 1 }] } }),
      context("shell", { source: "shell", shellID: "sh_1", state: "completed" }),
      context("script", { source: "codemode", jobID: "job_1", state: "completed" }),
      context("agent", { source: "subagent", childID: "child", state: "completed" }),
      { ...context("notice"), description: "Plugin notification" },
    ]
    const quote = context("quote", { openchamberContext: { kind: "file-quote", fileLabel: "file.ts", quote: "value", text: "Explain" } })
    const comment = context("comment", { opencodeComment: { path: "file.ts", comment: "Fix" } })
    const page = context("received", { openchamberContext: { kind: "shared-page", receivedId: "rp_1", host: "relay.test", title: "Plan", marker: "[Page aaaa1234]", opened: true } })
    for (const boundary of independent) {
      const messages = [context("earlier"), boundary, page, context("plain"), quote, comment, prompt]
      for (const action of ["edit", "queue", "delete"] as const) {
        expect(pendingSteerContext(messages, prompt.id, action)).toEqual([
          { id: page.id, text: page.text, metadata: page.metadata },
          { id: "plain", text: "plain" }, { id: "quote", text: "quote" }, { id: "comment", text: "comment" },
        ])
      }
    }
  })
})

describe("withdrawFromInbox", () => {
  test("a message gone after the cancel was withdrawn before the agent took it", async () => {
    const { client, calls } = inbox("ok", 404)
    expect(await withdrawFromInbox("ses_1", "msg_steer", "/repo", client)).toEqual({ outcome: "withdrawn" })
    expect(calls).toEqual(["cancel ses_1/msg_steer", "read ses_1/msg_steer"])
  })

  test("a message still readable after the cancel already reached the agent", async () => {
    const { client } = inbox("ok", "ok")
    expect(await withdrawFromInbox("ses_1", "msg_steer", "/repo", client)).toEqual({ outcome: "delivered" })
  })

  test("a refused cancel is a failure, never a withdrawal", async () => {
    const refused = inbox(500, 404)
    const cancel = await withdrawFromInbox("ses_1", "msg_steer", "/repo", refused.client)
    expect(cancel.outcome).toBe("failed")
    expect(refused.calls).toEqual(["cancel ses_1/msg_steer"])

    const missingSession = await withdrawFromInbox("ses_1", "msg_steer", "/repo", inbox(404, 404).client)
    expect(missingSession.outcome).toBe("failed")
  })

  test("an accepted cancel whose outcome cannot be read is unknown, after one more read", async () => {
    const unreadable = inbox("ok", 503)
    expect((await withdrawFromInbox("ses_1", "msg_steer", "/repo", unreadable.client)).outcome).toBe("unknown")
    expect(unreadable.calls).toEqual(["cancel ses_1/msg_steer", "read ses_1/msg_steer", "read ses_1/msg_steer"])
  })
})
