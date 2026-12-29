import { z } from 'zod';

import { OpenChamberControlError, controlErrorFields } from './error.js';
import type { ControlInput } from './contracts.js';
import type { LocalRefs } from './local-refs.js';
import type { createExtensionWaitsRuntime } from '../extension-waits/runtime.js';
import type { PublicWait } from '../extension-waits/public-wait.js';
import { sessionIdSchema } from '../extension-waits/wait-file.js';
import type { createPrWatchRuntime } from '../pr-watch/runtime.js';

export interface WaitActionRequest {
  action: string;
  input: ControlInput;
  sessionID: string;
  extensionWaits: ReturnType<typeof createExtensionWaitsRuntime>;
  prWatch: ReturnType<typeof createPrWatchRuntime> | null;
  localRefs?: LocalRefs;
  resolveDirectory: () => Promise<string | null>;
}

export const dispatchWait = async ({ action, input, sessionID, extensionWaits, prWatch, resolveDirectory, localRefs }: Omit<WaitActionRequest, 'extensionWaits'> & {
  extensionWaits: WaitActionRequest['extensionWaits'] | null;
}) => {
  if (!sessionIdSchema.safeParse(sessionID).success) throw new OpenChamberControlError(`${action} must be called from a session`, 400);
  try {
    if (action === 'pr.watch' || action === 'pr.unwatch') {
      if (!prWatch) throw new OpenChamberControlError('Waiting on a pull request is not available on this server', 503);
      if (action === 'pr.unwatch') return await prWatch.unwatch(sessionID, input.url);
      return await prWatch.watch({ sessionID, directory: await resolveDirectory(), url: input.url });
    }
    if (!extensionWaits) throw new OpenChamberControlError('Waits are not available on this server', 503);
    return await runWaitAction({ action, input, sessionID, extensionWaits, prWatch, resolveDirectory, ...(localRefs && { localRefs }) });
  } catch (error) {
    if (error instanceof OpenChamberControlError) throw error;
    const fields = controlErrorFields(error);
    const status = z.number().int().safeParse(fields?.status);
    throw new OpenChamberControlError(fields?.message ?? String(error), status.success ? status.data : 500);
  }
};

const EXTENSION_WAIT_ID_PREFIX = 'wait_';

const sourceSchema = z.string().trim();
const waitIdSchema = z.string().trim().min(1);
const stopSelector = z.strictObject({
  action: z.literal('wait.stop').optional(), waitId: waitIdSchema.optional(), url: waitIdSchema.optional(),
  ref: z.number().int().positive().safe().optional(), all: z.literal(true).optional(),
});
const jsonTextSchema = z.string().transform((text, context) => {
  try {
    return JSON.parse(text);
  } catch {
    context.addIssue({ code: 'custom', message: 'not JSON' });
    return z.NEVER;
  }
});
const prWaitArgsSchema = z.strictObject({ url: z.unknown() });

const readPrWaitUrl = (input: ControlInput) => {
  const text = jsonTextSchema.safeParse(input.args);
  const args = prWaitArgsSchema.safeParse(text.success ? text.data : input.args);
  if (!args.success) {
    const unknown = args.error.issues.find((issue) => issue.code === 'unrecognized_keys');
    if (unknown) throw new OpenChamberControlError(`Unknown argument ${JSON.stringify(unknown.keys[0])}; a pull request wait takes url`, 400);
  }
  return (args.success ? args.data.url : undefined) ?? input.url;
};

const stopUsage = 'Use one waitId, PR url or ref from wait.list, or all:true to stop every wait.';
const missing = () => new OpenChamberControlError('No matching active wait. Use wait.list to choose one.', 404);

export const runWaitAction = async ({ action, input, sessionID, extensionWaits, prWatch, resolveDirectory, localRefs }: WaitActionRequest) => {
  const prSource = prWatch?.waitSource() ?? null;
  const pulls = prSource ? prWatch : null;
  const scope = { caller: sessionID, kind: 'wait', scope: sessionID };
  const issue = (id: string) => {
    try {
      return localRefs?.issue(scope, id);
    } catch {
      return undefined;
    }
  };
  const numbered = (wait: PublicWait): PublicWait & { ref?: number } => {
    const ref = issue(wait.waitId);
    return ref ? { ...wait, ref } : wait;
  };
  const pullWaits = () => pulls?.listWaits(sessionID, issue) ?? [];
  const others = async () => {
    await extensionWaits.load();
    return extensionWaits.snapshot().waits.filter((wait) => wait.sessionID === sessionID).map(numbered);
  };

  if (action === 'wait.list') {
    const listed = await extensionWaits.listWaits(sessionID);
    const [timer, ...extensions] = listed.sources;
    return {
      waiting: [...await pullWaits(), ...listed.waiting.map(numbered)],
      sources: prSource ? [timer, prSource, ...extensions].filter(Boolean) : listed.sources,
    };
  }

  if (action === 'wait.stop') {
    const parsed = stopSelector.safeParse(input);
    if (!parsed.success) throw new OpenChamberControlError(stopUsage, 400);
    const { waitId, url, ref, all } = parsed.data;
    if ([waitId, url, ref, all].filter((value) => value !== undefined).length !== 1) {
      const candidates = [...await pullWaits(), ...await others()].map(({ waitId, source, ref }) => ({ waitId, source, ref }));
      throw new OpenChamberControlError(stopUsage, 400, { candidates });
    }
    const id = ref ? localRefs?.resolve(scope, ref) : waitId ?? url;
    if (!all && !id) throw missing();
    if (id && (url || !id.startsWith(EXTENSION_WAIT_ID_PREFIX))) {
      if (!pulls) throw missing();
      const waiting = await others();
      const stopped = ref ? await pulls.stopGeneration(sessionID, id) : (await pulls.unwatch(sessionID, id)).stopped;
      if (!stopped) throw missing();
      return { waiting: [...await pullWaits(), ...waiting], stopped: 1 };
    }
    const previous = await pullWaits();
    const result = await extensionWaits.stopWaits(sessionID, all ? undefined : id);
    const waiting = result.waiting.map(numbered);
    if (!all || !pulls) return { waiting: [...previous, ...waiting], stopped: result.stopped };
    try {
      await pulls.unwatch(sessionID);
    } catch (error) {
      throw new OpenChamberControlError(`Stopped ${result.stopped} timer and extension waits, but the pull request waits go on: ${controlErrorFields(error)?.message ?? error}`, 500);
    }
    return { waiting, stopped: previous.length + result.stopped };
  }

  const directory = await resolveDirectory();
  const source = sourceSchema.safeParse(input.source);
  if (prSource && prWatch && source.success && source.data === prSource.source) {
    return prWatch.watch({ sessionID, directory, url: readPrWaitUrl(input) }, issue);
  }
  const result = await extensionWaits.startWait({ sessionID, directory, source: input.source, args: input.args });
  return { ...result, waiting: numbered(result.waiting) };
};
