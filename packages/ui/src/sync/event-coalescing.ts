import { syncEventSessionID, type SyncEvent } from "@/lib/opencode/events"
import type { createEventFlushClock } from "./event-flush-clock"

export type DirectoryQueue = {
  queue: SyncEvent[]
  buffer: SyncEvent[]
  coalesced: Map<string, number>
  deltaKeys: Map<string, Set<string>>
  clock: ReturnType<typeof createEventFlushClock>
}

export function clearSupersededEvents(d: DirectoryQueue, event: SyncEvent) {
  if (event.type === "message.part.updated") {
    const deltaPrefix = `message.part.delta:${event.properties.part.messageID}:${event.properties.part.id}:`
    const keys = d.deltaKeys.get(deltaPrefix)
    if (keys) for (const key of keys) d.coalesced.delete(key)
    d.deltaKeys.delete(deltaPrefix)
  } else if (event.type === "message.parts.replaced" || event.type === "message.removed") {
    const prefix = `message.part.delta:${event.properties.messageID}:`
    for (const [part, keys] of d.deltaKeys) {
      if (!part.startsWith(prefix)) continue
      for (const key of keys) d.coalesced.delete(key)
      d.deltaKeys.delete(part)
    }
    if (event.type === "message.removed") d.coalesced.delete(`message.patched:${event.properties.sessionID}:${event.properties.messageID}`)
  } else if (event.type === "message.updated") {
    d.coalesced.delete(`message.patched:${event.properties.info.sessionID}:${event.properties.info.id}`)
  }

  const archiveChanged = event.type === "session.patched" && event.properties.patch.time?.archived !== undefined
  if (event.type === "session.created" || event.type === "session.deleted" || event.type === "session.revert.committed" || archiveChanged) {
    const sessionID = syncEventSessionID(event)
    if (sessionID) {
      for (const [key, index] of d.coalesced) {
        if (syncEventSessionID(d.queue[index]) === sessionID) d.coalesced.delete(key)
      }
    }
  } else if (event.type === "session.idle" || event.type === "session.error") {
    d.coalesced.delete(`session.status:${event.properties.sessionID}`)
  }
}

export function coalesceKey(event: SyncEvent): string | undefined {
  switch (event.type) {
    case "session.status":
      return `session.status:${event.properties.sessionID}`
    case "session.patched":
      if (event.properties.patch.time?.archived !== undefined) return undefined
      return `session.patched:${event.properties.sessionID}`
    case "message.patched":
      return `message.patched:${event.properties.sessionID}:${event.properties.messageID}`
    case "message.part.delta":
      return `message.part.delta:${event.properties.messageID}:${event.properties.partID}:${event.properties.field}`
    case "vcs.branch.updated":
      return "vcs.branch.updated"
    default:
      return undefined
  }
}

export function mergeCoalesced(previous: SyncEvent, next: SyncEvent): SyncEvent {
  if (previous.type === "session.status" && next.type === "session.status") {
    const turnStart = next.properties.turnStart ?? previous.properties.turnStart
    return turnStart && next.properties.status.type !== "idle"
      ? { ...next, properties: { ...next.properties, turnStart } }
      : next
  }
  if (previous.type === "message.part.delta" && next.type === "message.part.delta") {
    return { ...next, properties: { ...next.properties, delta: previous.properties.delta + next.properties.delta } }
  }
  if (previous.type === "session.patched" && next.type === "session.patched") {
    const time = previous.properties.patch.time || next.properties.patch.time
      ? { time: { ...previous.properties.patch.time, ...next.properties.patch.time } }
      : {}
    return { ...next, properties: { ...next.properties, patch: { ...previous.properties.patch, ...next.properties.patch, ...time } } }
  }
  if (previous.type === "message.patched" && next.type === "message.patched") {
    const time = previous.properties.patch.time || next.properties.patch.time
      ? { time: { ...previous.properties.patch.time, ...next.properties.patch.time } }
      : {}
    return { ...next, properties: { ...next.properties, patch: { ...previous.properties.patch, ...next.properties.patch, ...time } } }
  }
  return next
}
