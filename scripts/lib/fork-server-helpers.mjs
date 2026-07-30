import path from 'node:path';

export const windowsServiceHelpers = [
  { key: 'recycleHelper', name: 'windows-recycle', binary: 'bin/Release/netstandard2.0/OpenCode.Windows.RecycleBin.dll' },
];
const project = (h) => `packages/core/src/${h.name}`;
export const helperOutput = (source, h) => path.join(source, project(h), h.binary);
