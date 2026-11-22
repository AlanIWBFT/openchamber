import type { State } from "./types"
import { hasPendingBlockingRequests } from "./eviction"

export function holdsLiveState(state: State | undefined): boolean {
  if (!state) return false
  if (hasPendingBlockingRequests(state)) return true
  for (const status of Object.values(state.session_status ?? {})) {
    if (status && status.type !== "idle") return true
  }
  return false
}

export function ownsAnySession(state: State, sessionIDs: ReadonlySet<string>): boolean {
  if (state.session.some((session) => sessionIDs.has(session.id))) return true
  return Object.keys(state.session_status ?? {}).some((sessionID) => sessionIDs.has(sessionID))
}
