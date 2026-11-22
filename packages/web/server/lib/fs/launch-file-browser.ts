import type { spawn as nodeSpawn, ChildProcess } from 'node:child_process';

export const launchFileBrowser = (spawn: typeof nodeSpawn, platform: NodeJS.Platform, command: string, args: string[]) => new Promise<void>((resolve, reject) => {
  let child: ChildProcess;
  try {
    child = spawn(command, args, { windowsHide: true, stdio: 'ignore', detached: true });
  } catch (error) {
    reject(new Error('Failed to launch file browser', { cause: error }));
    return;
  }
  const onError = (error: Error) => {
    child.removeListener('spawn', onSpawn);
    reject(new Error('Failed to launch file browser', { cause: error }));
  };
  const onSpawn = () => {
    child.unref();
    if (platform !== 'darwin') resolve();
  };
  child.once('error', onError);
  child.once('spawn', onSpawn);
  if (platform === 'darwin') {
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`File browser launcher failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`));
    });
  }
});
