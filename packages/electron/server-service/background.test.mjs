import { expect, test } from 'bun:test';
import { keepServerRunning } from './background.mjs';

test.each(['win32', 'darwin', 'linux'])('quit on %s respects the explicit setting and the platform default', (platform) => {
  expect(keepServerRunning({}, platform)).toBe(platform !== 'win32');
  expect(keepServerRunning({ desktopKeepServerRunning: false }, platform)).toBe(false);
  expect(keepServerRunning({ desktopKeepServerRunning: true }, platform)).toBe(true);
});
