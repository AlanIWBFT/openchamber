import { manualWebUpdate } from '../../server/lib/self-update/fork-web.js';

export async function updateCommand(): Promise<never> {
  throw new Error(manualWebUpdate);
}
