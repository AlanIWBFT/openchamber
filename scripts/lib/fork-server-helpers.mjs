import path from 'node:path';

export const windowsServiceHelpers = [
  { key: 'processBroker', pkg: 'util', name: 'windows-process-broker', binary: 'bin/OpenCode.ProcessBroker.exe' },
  { key: 'recycleHelper', pkg: 'core', name: 'windows-recycle', binary: 'bin/Release/netstandard2.0/OpenCode.Windows.RecycleBin.dll' },
];
const project = (h) => `packages/${h.pkg}/src/${h.name}`;
export const helperOutput = (source, h) => path.join(source, project(h), h.binary);
