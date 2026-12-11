import { z } from "zod"
import type { Metadata, ToolInput } from "./model"
import { optionalCount, optionalText } from "./toolInputSchemas"

const fileDiffSchema = z.object({
  file: optionalText,
  openPath: z.string().nullable().optional(),
  patch: optionalText,
  additions: optionalCount,
  deletions: optionalCount,
  status: z.enum(["added", "deleted", "modified"]).optional().catch(undefined),
  comparison: z.enum(["unavailable", "unreadable", "limit", "binary", "large", "summary", "partial"]).optional().catch(undefined),
})

const filesSchema = z.array(fileDiffSchema.nullable().catch(null))
type ToolFileDiff = z.infer<typeof fileDiffSchema> & { file: string }

export function toolFileDiffs(metadata: Metadata | undefined): ToolFileDiff[] {
  const files = filesSchema.safeParse(metadata?.files).data ?? []
  return files.filter((entry): entry is ToolFileDiff => entry !== null && entry.file !== undefined)
}

const PATCH_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/

export function patchInputFiles(input: ToolInput | undefined): string[] {
  const patchText = optionalText.parse(input?.patchText)
  if (!patchText) return []
  const files: string[] = []
  for (const line of patchText.split("\n")) {
    const match = PATCH_HEADER.exec(line.trim())
    const file = match?.[1]?.trim()
    if (file && !files.includes(file)) files.push(file)
  }
  return files
}
