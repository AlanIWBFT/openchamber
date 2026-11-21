import { expect, it, vi } from 'vitest';
import { updateCommand } from './commands-update.js';

it('directs standalone installations to a fork package without stopping instances or querying a registry', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    await expect(updateCommand()).rejects.toThrow(/fork Web tarball/);
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});
