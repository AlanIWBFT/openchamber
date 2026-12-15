import type { OpenCodeEvent } from "@opencode/client"
import { z } from "zod"

export type ToolNoticeChange = { type: "tool.notices.changed"; properties: { sessionID: string; guestId: string } }
const noticeChange = z.object({ sessionID: z.string().min(1).max(128) })

export function toolNoticeEvents(event: OpenCodeEvent): ToolNoticeChange[] {
  const guestId = /^rpc\.openchamber\.notices\.([a-z][a-z0-9-]*)\.changed$/.exec(event.type)?.[1]
  if (!guestId) return []
  const parsed = noticeChange.safeParse(event.data)
  return parsed.success ? [{ type: "tool.notices.changed", properties: { guestId, sessionID: parsed.data.sessionID } }] : []
}
