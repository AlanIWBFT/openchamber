import path from 'node:path';

export const normalizeGitOutputPath = (value: string, platform = process.platform) => {
  if (platform !== 'win32') return value;
  return value.replace(/^\/([a-z])(?:\/|$)/i, (_: string, drive: string) => `${drive.toUpperCase()}:/`);
};

export const resolveGitOutputPath = (directory: string, value?: string) => {
  const normalized = normalizeGitOutputPath(String(value || '').trim());
  if (!normalized) throw new Error('Git returned an empty repository path');
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(directory, normalized);
};
