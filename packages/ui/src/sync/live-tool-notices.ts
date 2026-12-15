import { upstreamKeyOf, type UpstreamKey } from "@/lib/locations/location"
import { listToolNotices, type LiveToolNotice } from "@/lib/opencode/tool-notices"
import { normalizePath } from "@/lib/pathNormalization"
import { getRuntimeKey } from "@/lib/runtime-switch"
import { afterDelay } from "@/lib/timing/afterDelay"

type Scope = { runtimeKey: string; directory: string; sessionID: string; guestId: string }
type Change = Partial<Scope> & { runtimeKey: string; upstream?: UpstreamKey }
const listeners = new Set<(change: Change) => void>()

export function invalidateToolNotices(change: Change) {
  for (const listener of listeners) listener(change)
}

export function observeToolNotices(
  scope: Scope,
  publish: (notices: LiveToolNotice[]) => void,
) {
  const { runtimeKey, directory, sessionID, guestId } = scope
  const path = normalizePath(directory)
  let request: AbortController | undefined
  let cancelRetry: (() => void) | undefined
  let cancelExpiry: (() => void) | undefined

  function show(notices: LiveToolNotice[]) {
    cancelExpiry?.()
    const now = Date.now()
    const live = notices.filter((notice) => !notice.expires || Date.parse(notice.expires) > now)
    publish(live)
    const next = Math.min(...live.map((notice) => notice.expires ? Date.parse(notice.expires) : Infinity))
    if (Number.isFinite(next)) cancelExpiry = afterDelay(Math.min(next - now, 2_147_483_647), () => show(live))
  }

  async function refresh(attempt = 0) {
    if (getRuntimeKey() !== runtimeKey) return
    cancelRetry?.()
    request?.abort()
    request = new AbortController()
    const { signal } = request
    try {
      const notices = await listToolNotices(directory, sessionID, guestId, signal)
      if (!signal.aborted && getRuntimeKey() === runtimeKey) show(notices)
    } catch (error) {
      if (signal.aborted || getRuntimeKey() !== runtimeKey) return
      if (error instanceof Object && "type" in error && (error.type === "rpc.unavailable" || error.type === "rpc.method_not_found")) {
        show([])
        return
      }
      if (attempt < 3) cancelRetry = afterDelay(500 * 2 ** attempt, () => void refresh(attempt + 1))
    }
  }

  const changed = (change: Change) => {
    if (change.runtimeKey !== runtimeKey || (change.sessionID && change.sessionID !== sessionID)) return
    if (change.upstream && upstreamKeyOf(directory) !== change.upstream) return
    if (change.guestId && change.guestId !== guestId) return
    if (change.directory && change.directory !== "global" && normalizePath(change.directory) !== path) return
    void refresh()
  }
  listeners.add(changed)
  void refresh()
  return () => {
    listeners.delete(changed)
    request?.abort()
    cancelExpiry?.()
    cancelRetry?.()
  }
}
