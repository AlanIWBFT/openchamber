import { z } from "zod"
import { opencodeClient } from "./client"

export const noticeSchema = z.object({
  guestId: z.string(),
  id: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(512),
  hint: z.string().max(256).optional(),
})

const liveNotice = noticeSchema.extend({
  tool: z.string().min(1).max(128),
  expires: z.iso.datetime({ offset: true }).optional(),
})
const snapshot = z.object({ notices: z.array(liveNotice).max(16) })
export type LiveToolNotice = z.infer<typeof liveNotice>

export async function listToolNotices(directory: string, sessionID: string, guestId: string, signal: AbortSignal) {
  const client = opencodeClient.getScopedSdkClient(directory)
  const response = await client.rpc.call(
    { rpcID: `openchamber.notices.${guestId}`, method: "list", input: { sessionID } },
    { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) },
  )
  return snapshot.parse(response.output).notices.filter((notice) => notice.guestId === guestId)
}
