import type { Session } from "@/lib/opencode/model"
import { resolveGlobalSessionDirectory, useGlobalSessionsStore } from "@/stores/useGlobalSessionsStore"
import { sessionReadDirectory } from "./session-read-directory"

export const detachedChildDirectory = (sessionID: string, directory: string, records = useGlobalSessionsStore.getState().entityById): string | null => {
  const record = records.get(sessionID)
  const ownDirectory = record?.parentID ? resolveGlobalSessionDirectory(record) : null
  return ownDirectory !== directory && sessionReadDirectory(sessionID, ownDirectory) === directory ? ownDirectory : null
}

export const detachedChildren = (directory: string, sessionIDs: readonly string[]): Session[] => sessionIDs.flatMap((id) => (
  detachedChildDirectory(id, directory) ? useGlobalSessionsStore.getState().entityById.get(id) ?? [] : []
))

export const heldDetachedRequests = <T extends { sessionID: string }>(directory: string, groups: Record<string, T[]>): T[] => (
  Object.values(groups).flat().filter((request) => detachedChildDirectory(request.sessionID, directory))
)
