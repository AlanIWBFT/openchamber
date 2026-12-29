import { childOwnerOf } from '../session-lineage.js';
import { asNonEmptyString, isBoolean } from '../shared/guards.js';
import type { ControlInput, ControlOptions } from './contracts.js';
import { OpenChamberControlError } from './error.js';
import type { ControlClient } from './opencode-client.js';
import type { ControlDependencies } from './service.js';

interface InterruptDependencies {
  sessionClient: (sessionId: string) => Promise<ControlClient>;
  sessionService: Pick<ControlDependencies['sessionService'], 'sessionMetadataStore'>;
  isHiddenSession: (sessionId: string) => boolean;
  assertSessionExists: (client: ControlClient, sessionId: string, signal: AbortSignal) => ReturnType<ControlClient['session']['get']>;
  activeSessions: (client: ControlClient, signal: AbortSignal) => ReturnType<ControlClient['session']['active']>;
}

export const interruptChild = async (input: ControlInput, options: ControlOptions, { sessionClient, sessionService, isHiddenSession, assertSessionExists, activeSessions }: InterruptDependencies) => {
  const sessionId = asNonEmptyString(input.sessionId);
  if (!sessionId) throw new OpenChamberControlError('sessionId is required', 400);
  const caller = asNonEmptyString(options.contextSessionId);
  const denied = new OpenChamberControlError('You can interrupt only a local ownWork session you directly manage', 403);
  if (!caller || sessionId === caller || options.hubCaller || options.startedByExtension || input.target !== undefined || isHiddenSession(sessionId)) throw denied;
  options.signal?.throwIfAborted();
  const client = await sessionClient(sessionId);
  return sessionService.sessionMetadataStore.runForSession(sessionId, async () => {
    const timeout = AbortSignal.timeout(15_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const session = await assertSessionExists(client, sessionId, signal);
    const owner = childOwnerOf(session);
    if (session.id !== sessionId || session.parentID || session.time?.archived || owner?.kind !== 'local' || owner.sessionId !== caller) throw denied;
    const active = (await activeSessions(client, signal))[sessionId];
    if (active === undefined) return { sessionId, interrupted: false };
    if (active?.type !== 'running') throw new OpenChamberControlError('Invalid session status response', 502);
    await options.recheckSessionTarget?.();
    signal.throwIfAborted();
    const result = await client.session.interrupt({ sessionID: sessionId }, { signal });
    if (!isBoolean(result?.interrupted)) throw new OpenChamberControlError('Invalid interrupt response', 502);
    return { sessionId, interrupted: result.interrupted };
  });
};
