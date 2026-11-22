import type { DirectoryStore } from "./child-store"
import { idsOutsideInbox, mergePendingInboxRecords } from "./optimistic"
import type { DirectoryStoreSetter, LoaderEntry, SessionMessagePageSource, SessionMessageTarget } from "./session-message-loader"

const readInbox = (sdk: SessionMessagePageSource, target: SessionMessageTarget) =>
  sdk.getSessionInbox?.(target.sessionID, target.directory).catch(() => null) ?? null

export async function readSettledIDs(sdk: SessionMessagePageSource, target: SessionMessageTarget, candidates: readonly string[]) {
  return candidates.length ? idsOutsideInbox(candidates, await readInbox(sdk, target)) : []
}

export async function seedPendingInbox(
  sdk: SessionMessagePageSource,
  target: SessionMessageTarget,
  entry: LoaderEntry,
  store: { getState: () => DirectoryStore; setState: DirectoryStoreSetter },
  isCurrent: () => boolean,
  candidates?: readonly string[],
  refreshTail?: () => Promise<void>,
): Promise<void> {
  const items = await readInbox(sdk, target)
  if (!items || !isCurrent()) return
  if (refreshTail && candidates && idsOutsideInbox(candidates, items).length > 0) return refreshTail()
  entry.inboxSeeded = true
  if (items.length === 0) return
  try {
    const patch = mergePendingInboxRecords(store.getState(), target.sessionID, items, entry.optimistic)
    if (patch) store.setState(patch)
  } catch {
    return
  }
}
