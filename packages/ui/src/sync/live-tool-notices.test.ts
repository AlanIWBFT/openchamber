import { expect, spyOn, test } from "bun:test"
import { setImmediate } from "node:timers/promises"
import { opencodeClient } from "@/lib/opencode/client"
import { getRuntimeKey } from "@/lib/runtime-switch"
import { invalidateToolNotices, observeToolNotices } from "./live-tool-notices"

test("only the current notice snapshot can refresh the visible session", async () => {
  const scope = { runtimeKey: getRuntimeKey(), directory: "/repo", sessionID: "ses_1", guestId: "review" }
  const item = { id: "one", guestId: scope.guestId, tool: "check", text: "pending" }
  let resolveLate!: (response: { output: unknown }) => void
  const late = new Promise<{ output: unknown }>((resolve) => { resolveLate = resolve })
  const first = { output: { notices: [item, { ...item, guestId: "other" }, { ...item, expires: "2001-01-01T00:00:00Z" }] } }
  const rpc = spyOn(opencodeClient.getScopedSdkClient(scope.directory).rpc, "call")
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error("unreachable"))
    .mockImplementationOnce(() => late)
    .mockResolvedValueOnce({ output: { notices: [] } })
  const updates: string[][] = []
  const close = observeToolNotices(scope, (notices) => updates.push(notices.map((notice) => notice.id)))
  try {
    await setImmediate()
    expect(updates).toEqual([["one"]])
    expect(rpc.mock.calls[0]?.[0]).toEqual({ rpcID: "openchamber.notices.review", method: "list", input: { sessionID: "ses_1" } })
    for (const other of [{ runtimeKey: "other" }, { directory: "/elsewhere" }, { sessionID: "ses_2" }, { guestId: "other" }]) {
      invalidateToolNotices({ ...scope, ...other })
    }
    expect(rpc).toHaveBeenCalledTimes(1)
    invalidateToolNotices(scope)
    await setImmediate()
    expect(updates).toEqual([["one"]])
    invalidateToolNotices({ runtimeKey: scope.runtimeKey })
    invalidateToolNotices(scope)
    await setImmediate()
    resolveLate(first)
    await setImmediate()
    expect(updates).toEqual([["one"], []])
    close()
    invalidateToolNotices(scope)
    expect(rpc).toHaveBeenCalledTimes(4)
  } finally {
    close()
    rpc.mockRestore()
  }
})
