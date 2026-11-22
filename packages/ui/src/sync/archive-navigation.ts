import { useSessionUIStore } from "./session-ui-store"
import { normalizePath } from "@/lib/pathNormalization"
import { useGlobalSessionsStore } from "@/stores/useGlobalSessionsStore"
import { spaceIdOfDirectory } from "@/lib/spaces/space-route"

export const followCurrentChatToArchive = (goneIds: ReadonlySet<string>): boolean => {
  const ui = useSessionUIStore.getState()
  const current = normalizePath(ui.currentSessionDirectory)
  const spaceId = spaceIdOfDirectory(current)
  if (!ui.currentSessionId || spaceId === null || !goneIds.has(spaceId)) return true
  const archived = normalizePath(useGlobalSessionsStore.getState().entityById.get(ui.currentSessionId)?.directory)
  if (!archived || archived === current) return false
  ui.setSessionDirectory(ui.currentSessionId, archived)
  return true
}
