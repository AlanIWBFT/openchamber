import { z } from 'zod';

export const FILE_VERSION = 2;

const PROMPT_CHAR_LIMIT = 100_000;

export const sessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{4,128}$/);

const messageIdSchema = z.string().regex(/^msg_[A-Za-z0-9]{8,64}$/);

const timeSchema = z.number().finite().nonnegative();

const promptSchema = z.string().max(PROMPT_CHAR_LIMIT);

const STATUSES = ['running', 'stopping', 'stop_failed', 'clean', 'disputed', 'limit', 'failed', 'stopped'] as const;

export const holdsQueue = (run: Run | undefined) => run?.status === 'running' || run?.status === 'stopping' || run?.status === 'stop_failed';

const STEPS = ['handoff', 'review', 'implement'] as const;

const templatesSchema = z.object({
  reviewStart: promptSchema,
  reviewRules: promptSchema,
  feedbackToImplementer: promptSchema,
  responseToReviewer: promptSchema,
});

export const startInputSchema = z.object({
  originalSessionID: sessionIdSchema,
  reviewSessionID: sessionIdSchema,
  directory: z.string().trim().min(1),
  handoff: z.object({ text: promptSchema.min(1), instructions: promptSchema }).optional(),
  prompts: templatesSchema,
});

const sendSchema = z.object({
  sessionID: sessionIdSchema,
  text: z.string(),
  context: z.array(z.string()),
  messageID: messageIdSchema.optional(),
  afterIdleID: z.string().min(1).nullable().optional(),
  settle: z.literal('clean').optional(),
});

const runSchema = z.object({
  originalSessionID: sessionIdSchema,
  reviewSessionID: sessionIdSchema,
  directory: z.string().min(1),
  status: z.enum(STATUSES),
  step: z.enum(STEPS),
  round: z.number().int().nonnegative(),
  prompts: templatesSchema,
  send: sendSchema.nullable(),
  awaiting: z.object({ sessionID: sessionIdSchema, afterIdleID: z.string().min(1).nullable() }).nullable(),
  ownedMessages: z.array(z.object({ sessionID: sessionIdSchema, messageID: messageIdSchema })),
  error: z.string().optional(),
  dispute: z.string().optional(),
  startedAt: timeSchema,
  updatedAt: timeSchema,
});

export const storedFileSchema = z.object({ version: z.literal(FILE_VERSION), revision: z.number().int().nonnegative().optional(), runs: z.array(runSchema) });

export type Run = z.infer<typeof runSchema>;

export type Send = z.infer<typeof sendSchema>;

type RunStatus = Run['status'];

export type SettledStatus = Exclude<RunStatus, 'running' | 'stopping' | 'stop_failed'>;

export type PublicRun = Pick<Run, 'originalSessionID' | 'reviewSessionID' | 'directory' | 'status' | 'step' | 'round' | 'startedAt' | 'updatedAt' | 'error' | 'dispute'> & { maxRounds: number };
