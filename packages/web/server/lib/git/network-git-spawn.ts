import type { NetworkSpawn } from './network-execution-contracts.js';
import { getProcessBrokerSpawn } from './process-broker.js';
import { GIT_LAUNCH_DIRECTORY, gitArgsIn } from './git-launch.js';

export const createNetworkGitSpawn = (gitBinary: string, spawn: NetworkSpawn): NetworkSpawn => (command, args, options) => {
  const start = getProcessBrokerSpawn() ?? spawn;
  return command === gitBinary && options.cwd
    ? start(command, gitArgsIn(options.cwd, args), { ...options, cwd: GIT_LAUNCH_DIRECTORY })
    : start(command, args, options);
};
