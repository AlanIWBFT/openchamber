import type { GitRouteDependencies } from './routes.js';
import type { Response } from '../shared/http-contracts.js';
import { hasSourceControlErrorCode } from '../source-control/input-guards.js';

type FetchInput = { directory: string; remote: string; branch: string; response?: Response; signal?: AbortSignal | undefined;
  getSourceControlBinding?: GitRouteDependencies['getSourceControlBinding']; networkOperations?: GitRouteDependencies['networkOperations'] };
const error = (message: string, code: string, status = 409) => Object.assign(new Error(message), { code, status, rangeFetch: true });

export const prepareRangeFetch = async ({ directory, remote, branch, getSourceControlBinding, networkOperations }: FetchInput) => {
  if (!networkOperations || !getSourceControlBinding) {
    throw error('Git network operations are unavailable', 'RUNTIME_UNSUPPORTED', 501);
  }
  const read = await getSourceControlBinding(directory);
  const binding = read.binding;
  const grant = binding?.remotes.find((entry) => entry.name === remote);
  const configured = read.repository.remotes.find((entry) => entry.name === remote);
  if (!binding || binding.repositoryId !== read.repository.repositoryId || binding.revision !== read.revision
    || !grant || grant.readiness !== 'ready' || !configured
    || grant.fetch.fingerprint !== configured.fetch.fingerprint || grant.push.fingerprint !== configured.push.fingerprint) {
    throw error('Configure the repository connection before fetching the missing comparison branch.', 'SOURCE_CONTROL_BINDING_REQUIRED');
  }
  const plan = () => networkOperations.plan({
    operation: 'fetch', fetchScope: 'ref', directory,
    repositoryId: binding.repositoryId, bindingRevision: binding.revision, configRevision: read.repository.configRevision,
    remote: { name: remote, endpoint: { ...grant.fetch } }, transportMode: grant.mode,
    sourceRef: `refs/heads/${branch}`, destinationRef: `refs/remotes/${remote}/${branch}`,
  });
  return {
    scope: JSON.stringify([binding.repositoryId, binding.revision, read.repository.configRevision, grant.fetch.fingerprint, grant.push.fingerprint]),
    fetch: (signal?: AbortSignal, response?: Response) => executeRangeFetch(networkOperations, plan, signal, response),
  };
};

export const fetchMissingRangeRef = async (input: FetchInput) => (await prepareRangeFetch(input)).fetch(input.signal, input.response);

const executeRangeFetch = async (networkOperations: NonNullable<FetchInput['networkOperations']>,
  plan: () => Promise<{ operationId: string }>, signal?: AbortSignal, response?: Response) => {
  let stopped = response?.destroyed || signal?.aborted;
  let operationId: string | undefined;
  let cancellation: Promise<unknown> | undefined;
  const cancel = () => {
    stopped = true;
    if (operationId && !cancellation) {
      cancellation = Promise.resolve(networkOperations.cancel(operationId)).catch((failure) => {
        console.warn('[git] comparison fetch cancellation failed:', hasSourceControlErrorCode(failure) ? failure.code : 'UNKNOWN');
      });
    }
  };
  const assertActive = () => {
    if (stopped) throw error('Git comparison was cancelled', 'CANCELLED');
  };
  response?.once('close', cancel);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    assertActive();
    operationId = (await plan()).operationId;
    if (stopped) cancel();
    assertActive();
    response?.setHeader('X-OpenChamber-Git-Operation', operationId);
    const result = await networkOperations.execute(operationId);
    assertActive();
    if (result.state !== 'succeeded') {
      throw Object.assign(error(result.error?.message ?? 'Fetching the comparison branch failed', result.error?.code ?? 'GIT_FETCH_FAILED'), { operationId });
    }
  } catch (failure) {
    throw Object.assign(new Error('Comparison fetch failed', { cause: failure }), {
      rangeFetch: true, code: hasSourceControlErrorCode(failure) ? failure.code : undefined,
      status: failure instanceof Error && 'status' in failure ? failure.status : undefined, operationId,
    });
  } finally {
    response?.off('close', cancel);
    signal?.removeEventListener('abort', cancel);
    await cancellation;
  }
};
