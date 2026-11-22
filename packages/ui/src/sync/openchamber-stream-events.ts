import { openchamberNotificationSchema } from "@/lib/notifications/notificationShapes"
import { z } from "zod"
import { hostTurnStart, type SyncEvent } from "@/lib/opencode/events"
import { compact, type Metadata, type SessionStatus } from "@/lib/opencode/model"
import { spaceCreationStepSchema, spaceTaskTitleSchema } from "@/lib/spaces/spaces-api"
import { workflowRunSchema } from "@/lib/workflows/model"

const openchamberStatusSchema = z.object({
  type: z.literal("openchamber:session-status"),
  properties: z.object({
    sessionID: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    status: z.enum(["idle", "busy", "retry"]),
    timestamp: z.number().optional(),
    turnStartedAt: z.number().optional(),
    metadata: z.object({
      attempt: z.number(), message: z.string(), next: z.number(),
      action: z.object({
        reason: z.string(), provider: z.string(), title: z.string(), message: z.string(), label: z.string(), link: z.string().optional(),
      }).optional().catch(undefined),
    }).partial().optional(),
  }),
})

const openchamberArchivedSchema = z.object({
  type: z.literal("openchamber:session-archived"),
  properties: z.object({ sessionID: z.string().min(1), archivedAt: z.number().nullable() }),
})

const openchamberMetadataSchema = z.object({
  type: z.literal("openchamber:session-metadata"),
  properties: z.object({ sessionID: z.string().min(1), metadata: z.record(z.string(), z.unknown()) }),
})

const openchamberPageWaitingSchema = z.object({
  type: z.literal("openchamber:page-waiting"),
  properties: z.object({
    sessionID: z.string().min(1),
    directory: z.string().min(1).nullable().catch(null),
    page: z.object({ id: z.string().min(1), title: z.string() }),
  }),
})

const openchamberPageSettledSchema = z.object({
  type: z.literal("openchamber:page-settled"),
  properties: z.object({ sessionID: z.string().min(1), pageID: z.string().min(1) }),
})

const openchamberSessionAssistSchema = z.object({
  type: z.literal("openchamber:session-assist"),
  properties: z.object({
    sessionID: z.string().min(1),
    directory: z.string().min(1).nullable().catch(null),
    pending: z.boolean(),
  }),
})

const openchamberWorkflowRunSchema = z.object({
  type: z.literal("openchamber:workflow-run"),
  properties: z.object({ run: workflowRunSchema }),
})

const openchamberWorkflowRunRemovedSchema = z.object({
  type: z.literal("openchamber:workflow-run-removed"),
  properties: z.object({ runId: z.string().min(1), parentSessionId: z.string().min(1) }),
})

export const openchamberSpaceStreamSchema = z.object({
  type: z.literal("openchamber:space-stream"),
  properties: z.object({
    spaceId: z.string().regex(/^[0-9a-f]{12}$/),
    status: z.enum(["connected", "disconnected"]),
    wasReady: z.boolean(),
  }),
})

export const openchamberSpaceProgressSchema = z.object({
  type: z.literal("openchamber:space-progress"),
  properties: z.object({
    spaceId: z.string().regex(/^[0-9a-f]{12}$/),
    step: z.union([spaceCreationStepSchema, z.literal("failed"), z.literal("removed")]),
    failure: z.object({ code: z.string(), message: z.string() }).nullable(),
  }),
})

export const openchamberSpaceTaskTitleSchema = z.object({
  type: z.literal("openchamber:space-task-title.updated"),
  properties: z.object({ spaceId: z.string().regex(/^[0-9a-f]{12}$/), taskTitle: spaceTaskTitleSchema.nullable() }),
})

export type SpaceProgress = z.infer<typeof openchamberSpaceProgressSchema>["properties"]

export const openchamberSpaceSetupSchema = z.object({
  type: z.literal("openchamber:space-setup"),
  properties: z.object({ spaceId: z.string().regex(/^[0-9a-f]{12}$/) }),
})

const openchamberAutoAcceptSchema = z.object({
  type: z.literal("openchamber:permission-auto-accept.updated"),
  properties: z.object({
    sessions: z.record(z.string(), z.boolean()),
    modes: z.record(z.string(), z.enum(["ask", "safety", "auto"])).optional(),
    revision: z.number().optional(),
    spaceId: z.string().regex(/^[0-9a-f]{12}$/).optional(),
  }),
})

export const openchamberSpacePermissionStreamSchema = z.object({
  type: z.literal("openchamber:space-permission-stream"),
  properties: z.object({ spaceId: z.string().regex(/^[0-9a-f]{12}$/), status: z.literal("connected") }),
})

const openchamberLeftForUserSchema = z.object({
  type: z.literal("openchamber:permission-auto-accept.left-for-user"),
  properties: z.object({
    permissionId: z.string().min(1),
    sessionId: z.string().min(1),
    directory: z.string().nullable(),
    spaceId: z.string().regex(/^[0-9a-f]{12}$/).optional(),
  }),
})

export const payloadTypeSchema = z.object({ type: z.string() })

export const OPENCHAMBER_TYPE_PREFIX = "openchamber:"

function translateOpenchamberStatus(payload: unknown): SyncEvent | null {
  const parsed = openchamberStatusSchema.safeParse(payload)
  if (!parsed.success) return null
  const { sessionID, sessionId, status, metadata, timestamp, turnStartedAt } = parsed.data.properties
  const id = sessionID ?? sessionId
  if (!id) return null
  const turnStart = status !== "idle" && timestamp !== undefined && turnStartedAt !== undefined
    ? { turnStart: hostTurnStart(turnStartedAt, timestamp) }
    : {}
  if (status === "retry") {
    if (metadata?.attempt === undefined || metadata.message === undefined || metadata.next === undefined) return null
    return {
      type: "session.status",
      properties: { sessionID: id, status: compact<SessionStatus>({
        type: "retry", attempt: metadata.attempt, message: metadata.message, next: metadata.next,
        action: metadata.action,
      }), ...turnStart },
    }
  }
  return { type: "session.status", properties: { sessionID: id, status: { type: status }, ...turnStart } }
}

export function translateOpenchamberEvent(type: string, payload: unknown): SyncEvent | null {
  switch (type) {
    case "openchamber:session-status":
      return translateOpenchamberStatus(payload)
    case "openchamber:session-archived": {
      const parsed = openchamberArchivedSchema.safeParse(payload)
      if (!parsed.success) return null
      const { sessionID, archivedAt } = parsed.data.properties
      return { type: "session.patched", properties: { sessionID, patch: { time: { archived: archivedAt } } } }
    }
    case "openchamber:session-metadata": {
      const parsed = openchamberMetadataSchema.safeParse(payload)
      if (!parsed.success) return null
      const { sessionID } = parsed.data.properties
      // SAFETY: the server serialises this object from JSON, so every value is a JsonValue.
      const value = parsed.data.properties.metadata as Metadata
      return { type: "session.patched", properties: { sessionID, patch: { metadata: value } } }
    }
    case "openchamber:notification": {
      const parsed = openchamberNotificationSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.notification", properties: parsed.data.properties } : null
    }
    case "openchamber:permission-auto-accept.updated": {
      const parsed = openchamberAutoAcceptSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.permission-auto-accept", properties: parsed.data.properties } : null
    }
    case "openchamber:page-waiting": {
      const parsed = openchamberPageWaitingSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.page-waiting", properties: parsed.data.properties } : null
    }
    case "openchamber:page-settled": {
      const parsed = openchamberPageSettledSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.page-settled", properties: parsed.data.properties } : null
    }
    case "openchamber:session-assist": {
      const parsed = openchamberSessionAssistSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.session-assist", properties: parsed.data.properties } : null
    }
    case "openchamber:permission-auto-accept.left-for-user": {
      const parsed = openchamberLeftForUserSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.permission-left-for-user", properties: parsed.data.properties } : null
    }
    case "openchamber:workflow-run": {
      const parsed = openchamberWorkflowRunSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.workflow-run", properties: parsed.data.properties } : null
    }
    case "openchamber:workflow-run-removed": {
      const parsed = openchamberWorkflowRunRemovedSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.workflow-run-removed", properties: parsed.data.properties } : null
    }
    default:
      return null
  }
}
