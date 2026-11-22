export const isMacPlatform = (platform: string): boolean => /mac|iphone|ipad|ipod/i.test(platform);

export function isTerminalCopyShortcut(
  event: Pick<KeyboardEvent, 'ctrlKey' | 'key' | 'metaKey' | 'shiftKey'>,
  platform = navigator.platform,
) {
  if (event.key.toLowerCase() !== 'c') return false;
  return isMacPlatform(platform) ? event.metaKey : event.ctrlKey;
}

export function primeTerminalCopyInput(
  input: Pick<HTMLTextAreaElement, 'value' | 'select'>,
  selection: string,
): void {
  input.value = selection;
  input.select();
}

export function clearPrimedTerminalCopyInput(
  input: Pick<HTMLTextAreaElement, 'value'>,
  primedSelection: string,
  restingValue: string,
): void {
  if (primedSelection.length === 0 || input.value !== primedSelection) return;
  input.value = restingValue;
}

export function terminalRestingInputValue(userAgent: string): string {
  return /Android/i.test(userAgent) ? ' ' : '';
}
