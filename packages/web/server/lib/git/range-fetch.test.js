import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { fetchMissingRangeRef, prepareRangeFetch } from './range-fetch.js';
import { createRemoteRefRefresher } from './refresh-remote-ref.js';

const fixture = () => {
  const remote = { name: 'origin', fetch: { fingerprint: 'fetch' }, push: { fingerprint: 'push' } };
  const read = {
    revision: 2, repository: { repositoryId: 'repo', configRevision: 'config', remotes: [remote] },
    binding: { repositoryId: 'repo', revision: 2, remotes: [{ ...remote, mode: 'managed', readiness: 'ready' }] },
  };
  const response = Object.assign(new EventEmitter(), { destroyed: false, setHeader: vi.fn() });
  const networkOperations = {
    plan: vi.fn(async () => ({ operationId: 'op' })),
    execute: vi.fn(async () => ({ state: 'succeeded' })),
    cancel: vi.fn(async () => ({ state: 'cancelled' })),
  };
  const input = { directory: '/repo', remote: 'origin', branch: 'parent', response, getSourceControlBinding: vi.fn(async () => read), networkOperations };
  return { read, input, response, networkOperations };
};

describe('missing comparison ref transfer ownership', () => {
  it('checks each binding before sharing and cancels only the old binding when its last view leaves', async () => {
    const { input, read, networkOperations } = fixture();
    const requests = new Map();
    networkOperations.plan.mockImplementation(async ({ bindingRevision }) => ({ operationId: `op${bindingRevision}` }));
    networkOperations.execute.mockImplementation((id) => {
      const task = Promise.withResolvers();
      requests.set(id, task);
      return task.promise;
    });
    networkOperations.cancel.mockImplementation(async (id) => requests.get(id).resolve({ state: 'cancelled' }));
    const git = { getRemotes: async () => [{ name: 'origin' }], raw: async () => '/repo' };
    const refresh = createRemoteRefRefresher({ createRepositoryGitContext: async () => ({ git, repoRoot: '/repo' }), runGitCommand: async () => ({ success: true }) });
    const run = (controller) => refresh('/repo', 'origin/parent', { signal: controller.signal, prepareFetch: () => prepareRangeFetch(input) });
    const a = new AbortController(), b = new AbortController(), c = new AbortController();
    const old = run(a);
    await vi.waitFor(() => expect(requests.has('op2')).toBe(true));
    const same = run(b);
    await vi.waitFor(() => expect(input.getSourceControlBinding).toHaveBeenCalledTimes(2));
    a.abort();
    await old;
    expect(networkOperations.cancel).not.toHaveBeenCalled();
    read.binding.revision = ++read.revision;
    const fresh = run(c);
    await vi.waitFor(() => expect(requests.has('op3')).toBe(true));
    b.abort();
    await same;
    expect(networkOperations.cancel.mock.calls).toEqual([['op2']]);
    requests.get('op3').resolve({ state: 'succeeded' });
    await fresh;
    await run(c);
    expect(networkOperations.execute).toHaveBeenCalledTimes(2);
    read.binding = null;
    await expect(run(c)).rejects.toMatchObject({ code: 'SOURCE_CONTROL_BINDING_REQUIRED' });
  });
  it('pins the exact bound branch and exposes its registered operation', async () => {
    const { input, response, networkOperations } = fixture();
    await fetchMissingRangeRef(input);
    expect(networkOperations.plan).toHaveBeenCalledWith({
      operation: 'fetch', fetchScope: 'ref', directory: '/repo', repositoryId: 'repo', bindingRevision: 2, configRevision: 'config',
      remote: { name: 'origin', endpoint: { fingerprint: 'fetch' } }, transportMode: 'managed',
      sourceRef: 'refs/heads/parent', destinationRef: 'refs/remotes/origin/parent',
    });
    expect(response.setHeader).toHaveBeenCalledWith('X-OpenChamber-Git-Operation', 'op');
    expect(networkOperations.execute).toHaveBeenCalledWith('op');
    expect(response.listenerCount('close')).toBe(0);
  });

  it.each(['missing', 'stale'])('refuses a %s binding instead of using ambient credentials', async (state) => {
    const { input, read, networkOperations } = fixture();
    if (state === 'missing') read.binding = null;
    else read.binding.revision++;
    await expect(fetchMissingRangeRef(input)).rejects.toMatchObject({ code: 'SOURCE_CONTROL_BINDING_REQUIRED' });
    expect(networkOperations.plan).not.toHaveBeenCalled();
  });

  it('cancels a plan returned after the comparison closed without executing it', async () => {
    const { input, response, networkOperations } = fixture();
    const plan = Promise.withResolvers();
    networkOperations.plan.mockReturnValue(plan.promise);
    const run = fetchMissingRangeRef(input);
    const assertion = expect(run).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.waitFor(() => expect(networkOperations.plan).toHaveBeenCalled());
    response.emit('close');
    plan.resolve({ operationId: 'op' });
    await assertion;
    expect(networkOperations.cancel).toHaveBeenCalledWith('op');
    expect(networkOperations.execute).not.toHaveBeenCalled();
  });

  it('cancels the owned running operation and awaits its terminal result', async () => {
    const { input, response, networkOperations } = fixture();
    const execution = Promise.withResolvers();
    networkOperations.execute.mockReturnValue(execution.promise);
    networkOperations.cancel.mockImplementation(async () => { execution.resolve({ state: 'cancelled' }); });
    const run = fetchMissingRangeRef(input);
    const assertion = expect(run).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.waitFor(() => expect(networkOperations.execute).toHaveBeenCalled());
    response.emit('close');
    await assertion;
    expect(networkOperations.cancel).toHaveBeenCalledTimes(1);
    expect(response.listenerCount('close')).toBe(0);
  });

  it('propagates the existing executor deadline as a failed comparison', async () => {
    const { input, networkOperations } = fixture();
    networkOperations.execute.mockResolvedValue({ state: 'cancelled', error: { code: 'TIMEOUT', message: 'timed out' } });
    await expect(fetchMissingRangeRef(input)).rejects.toMatchObject({ code: 'TIMEOUT', operationId: 'op' });
  });
});
