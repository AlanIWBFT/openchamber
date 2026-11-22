import { syncEventSessionID, type SyncEvent } from "@/lib/opencode/events"

type DirectoryQueue = { queue: SyncEvent[]; coalesced: Map<string, number> }

function clearPartDeltaCoalescing(queue: DirectoryQueue, messageID: string, partID?: string) {
  const prefix = partID ? `message.part.delta:${messageID}:${partID}:` : `message.part.delta:${messageID}:`
  for (const key of queue.coalesced.keys()) {
    if (key.startsWith(prefix)) queue.coalesced.delete(key)
  }
}

function clearSessionCoalescing(queue: DirectoryQueue, sessionID: string) {
  for (const [key, index] of queue.coalesced) {
    if (syncEventSessionID(queue.queue[index]) === sessionID) queue.coalesced.delete(key)
  }
}

export function clearSupersededEvents(queue: DirectoryQueue, event: SyncEvent) {
  if (event.type === "message.part.updated") {
    clearPartDeltaCoalescing(queue, event.properties.part.messageID, event.properties.part.id)
  } else if (event.type === "message.parts.replaced" || event.type === "message.removed") {
    clearPartDeltaCoalescing(queue, event.properties.messageID)
    if (event.type === "message.removed") queue.coalesced.delete(`message.patched:${event.properties.sessionID}:${event.properties.messageID}`)
  } else if (event.type === "message.updated") {
    queue.coalesced.delete(`message.patched:${event.properties.info.sessionID}:${event.properties.info.id}`)
  }

  const archiveChanged = event.type === "session.patched" && event.properties.patch.time?.archived !== undefined
  if (event.type === "session.created" || event.type === "session.deleted" || event.type === "session.revert.committed" || archiveChanged) {
    const sessionID = syncEventSessionID(event)
    if (sessionID) clearSessionCoalescing(queue, sessionID)
  } else if (event.type === "session.idle" || event.type === "session.error") {
    queue.coalesced.delete(`session.status:${event.properties.sessionID}`)
  }
}
