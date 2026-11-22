import { z } from "zod"
import type { JsonValue, Metadata } from "./model"
import { optionalText } from "./toolInputSchemas"

const executeRawCallSchema = z
  .object({
    toolCalls: z
      .array(z.object({ tool: optionalText, status: optionalText, input: z.json().optional().catch(undefined) }).nullable().catch(null))
      .optional()
      .catch(undefined),
  })
  .catch({})

export function lastExecuteToolCall(metadata: Metadata | undefined): { tool: string; input?: JsonValue } | undefined {
  const calls = executeRawCallSchema.parse(metadata ?? {}).toolCalls ?? []
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index]
    if (call?.tool) return { tool: call.tool, input: call.input }
  }
  return undefined
}

export function soleRawCall(metadata: Metadata | undefined): { tool: string; input?: JsonValue; status?: string } | undefined {
  const calls = executeRawCallSchema.parse(metadata ?? {}).toolCalls ?? []
  if (calls.length !== 1 || !calls[0]?.tool) return undefined
  return { ...calls[0], tool: calls[0].tool }
}
