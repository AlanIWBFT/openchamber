import { ClientError } from "@opencode/client";
import { runtimeRoutingFailureOf } from "./runtime-routing"
import { z } from "zod";
import { isAmbiguousTransportFailure, markAmbiguousTransportFailure, markDefiniteTransportFailure, markUndeliveredTransportFailure } from "@/lib/relay/transport-error";

// external: https://github.com/anomalyco/opencode/tree/v2.3.0/packages/client The generated client throws declared tagged error bodies without their HTTP status.
const STATUS_BY_TAG = new Map<string, number>([
  ["InvalidRequestError", 400],
  ["InvalidCursorError", 400],
  ["FormInvalidAnswerError", 400],
  ["UnauthorizedError", 401],
  ["ForbiddenError", 403],
  ["SessionNotFoundError", 404],
  ["MessageNotFoundError", 404],
  ["PermissionNotFoundError", 404],
  ["FormNotFoundError", 404],
  ["AgentNotFoundError", 404],
  ["CommandNotFoundError", 404],
  ["SkillNotFoundError", 404],
  ["ProviderNotFoundError", 404],
  ["McpServerNotFoundError", 404],
  ["ProjectNotFoundError", 404],
  ["FileNotFoundError", 404],
  ["PtyNotFoundError", 404],
  ["ShellNotFoundError", 404],
  ["ConflictError", 409],
  ["SessionBusyError", 409],
  ["FormAlreadySettledError", 409],
  ["ServiceUnavailableError", 503],
  ["UnknownError", 500],
])

export class OpencodeApiError extends Error {
  readonly operation: string
  readonly status: number | undefined
  readonly tag: string | undefined
  readonly detail: string
  readonly ref: string | undefined

  constructor(operation: string, message: string, options: { status?: number; tag?: string; ref?: string; cause?: unknown }) {
    super(`${operation} failed${options.status ? ` (${options.status})` : ""}: ${message}`, { cause: options.cause })
    this.name = "OpencodeApiError"
    this.operation = operation
    this.status = options.status
    this.tag = options.tag
    this.detail = message
    this.ref = options.ref
  }
}

const taggedErrorSchema = z.object({ _tag: z.string(), message: z.string().optional(), ref: z.string().optional() })

export function normalizeOpencodeError(operation: string, error: unknown): OpencodeApiError {
  if (error instanceof OpencodeApiError) return error
  const routingError = runtimeRoutingFailureOf(error)
  if (routingError) {
    const wrapped = new OpencodeApiError(operation, routingError.message, { status: routingError.status, cause: error })
    return routingError.undelivered ? markUndeliveredTransportFailure(wrapped) : markDefiniteTransportFailure(wrapped)
  }
  if (error instanceof ClientError) {
    if (error.reason === "UnexpectedStatus") {
      const status = (error.cause as { status?: unknown } | undefined)?.status
      return new OpencodeApiError(operation, `unexpected status`, {
        status: typeof status === "number" ? status : undefined,
        cause: error,
      })
    }
    const wrapped = new OpencodeApiError(operation, error.reason === "Transport" ? "transport failure" : error.reason, {
      cause: error.cause ?? error,
    })
    if (error.reason === "Transport") markAmbiguousTransportFailure(wrapped)
    return wrapped
  }
  const tagged = taggedErrorSchema.safeParse(error)
  if (tagged.success) {
    return new OpencodeApiError(operation, tagged.data.message ?? tagged.data._tag, {
      status: STATUS_BY_TAG.get(tagged.data._tag),
      tag: tagged.data._tag,
      ref: tagged.data.ref,
      cause: error,
    })
  }
  if (error instanceof Error) {
    const wrapped = new OpencodeApiError(operation, error.message, { cause: error })
    if (isAmbiguousTransportFailure(error)) markAmbiguousTransportFailure(wrapped)
    return wrapped
  }
  return new OpencodeApiError(operation, String(error), { cause: error })
}
