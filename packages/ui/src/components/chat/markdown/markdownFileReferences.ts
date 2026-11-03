import { BLOCK_PATH_TOKEN_RE, isBareFilePosition, localFileUrl, normalizeReferencePath, parseFileReference, trimPathCandidate } from '../fileReferenceParser';
import { fileReferenceExists, findUniqueFileByName, isLookupableFilePath } from '../fileReferenceStat';
import { getRelativeFilePath, isFilePathWithinDirectory, resolveLexicalFilePath } from '@/lib/path-utils';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import type { ConfirmedCodePath } from './streamdownCode';
import React from 'react';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { canUseLocalDesktopFiles, isBrowserClientRuntime, openDesktopFileInApp, openDesktopPath } from '@/lib/desktop';
import { useOpenInAppsStore } from '@/stores/useOpenInAppsStore';
import { getFileLineEditor } from '@/lib/openInApps';
import { useI18n } from '@/lib/i18n';
import { directoryKeyOn, locationOf } from '@/lib/locations/location';
import { traitsOf } from '@/lib/locations/traits';
import { toast } from '@/components/ui';
import { useUIStore } from '@/stores/useUIStore';
import { useMarkdownPresentation, type FileReferenceSource } from './MarkdownPresentationContext';
import { HighlightResultCache } from './highlightResultCache';
import { hasTextSelectionInside } from '@/lib/textSelection';
import { runNextTask } from '@/lib/timing/runNextTask';

const DRAG_START_DISTANCE_PX = 4;

const onUpstreamOf = (directory: string, path: string): string => {
  const place = locationOf(directory);
  return place.kind === 'node' && locationOf(path).kind === 'local' ? directoryKeyOn(place, path) : path;
};
let press: { reference: HTMLElement; tabIndex: string; x: number; y: number; dragged: boolean } | null = null;

export function activateMarkdownFile(event: React.MouseEvent | React.KeyboardEvent | MouseEvent | KeyboardEvent, open: (external: boolean) => void): void {
  if ('key' in event && event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  event.stopPropagation();
  if (!('key' in event)) {
    const pressed = event.detail > 0 && press && event.target instanceof Node && press.reference.contains(event.target) ? press : null;
    if (event.detail > 0) press = null;
    if (pressed && (pressed.dragged || Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > DRAG_START_DISTANCE_PX)) return;
    if (event.currentTarget instanceof Element && hasTextSelectionInside(event.currentTarget.closest('[data-markdown-content]'))) return;
    if (pressed) {
      pressed.reference.setAttribute('tabindex', pressed.tabIndex);
      pressed.reference.focus({ preventScroll: true });
    }
  }
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  open(isMac ? event.metaKey : event.ctrlKey);
}

export function releaseFileReferenceTabStop(event: React.PointerEvent | PointerEvent): void {
  press = null;
  if (event.button !== 0 || !(event.target instanceof Element)) return;
  const reference = event.target.closest<HTMLElement>('[data-openchamber-file-link="true"][tabindex]');
  const tabIndex = reference?.getAttribute('tabindex');
  if (!reference || tabIndex == null) return;
  reference.removeAttribute('tabindex');
  const gesture = { reference, tabIndex, x: event.clientX, y: event.clientY, dragged: false };
  press = gesture;
  const track = (move: PointerEvent) => {
    if (move.pointerId === event.pointerId && Math.hypot(move.clientX - gesture.x, move.clientY - gesture.y) > DRAG_START_DISTANCE_PX) gesture.dragged = true;
  };
  const end = (done: PointerEvent) => {
    if (done.pointerId !== event.pointerId) return;
    window.removeEventListener('pointermove', track, true);
    window.removeEventListener('pointerup', end, true);
    window.removeEventListener('pointercancel', end, true);
    if (done.type === 'pointercancel' && press === gesture) press = null;
  };
  window.addEventListener('pointermove', track, true);
  window.addEventListener('pointerup', end, true);
  window.addEventListener('pointercancel', end, true);
  runNextTask(() => {
    if (reference.isConnected) reference.setAttribute('tabindex', tabIndex);
  });
}

const codePathCandidates = new HighlightResultCache<Array<{ raw: string; start: number }>>({ maxEntries: 64, maxBytes: 1024 * 1024 });

const isHostFile = (directory: string, path?: string) => !traitsOf(directory).foreignDisk && !traitsOf(path).foreignDisk;

export const canOpenNativeMarkdownFile = (directory: string, path?: string) => canUseLocalDesktopFiles() && isHostFile(directory, path);

export function useNativeMarkdownFiles(path?: string): boolean {
  const { directory, fileNavigation } = useMarkdownPresentation();
  const apis = React.useContext(RuntimeAPIContext);
  // The native bridge can stay present when the active instance becomes remote.
  const local = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, canUseLocalDesktopFiles, () => false);
  return fileNavigation && !apis?.runtime.isVSCode && local && isHostFile(directory, path);
}

export function useOpenMarkdownFile() {
  const { directory } = useMarkdownPresentation();
  const runtimeKey = getRuntimeKey();
  const apis = React.useContext(RuntimeAPIContext);
  const editor = apis?.editor;
  const isVSCode = apis?.runtime.isVSCode;
  const mobileActions = useMobileAppActions();
  const { t } = useI18n();
  return React.useCallback(async (raw: string, path?: string, external = false, inputKind: FileReferenceSource = 'path') => {
    if (getRuntimeKey() !== runtimeKey) return;
    const reference = resolveMarkdownFile(raw, directory, 'click', inputKind);
    if (!reference) return;
    const target = path ?? reference.resolvedPath;
    if (!isVSCode && canOpenNativeMarkdownFile(directory, target)) {
      if (external) {
        const position = reference.line ? { line: reference.line, column: reference.column } : undefined;
        const app = position ? getFileLineEditor(useOpenInAppsStore.getState()) : null;
        const opened = app
          ? await openDesktopFileInApp(target, app.id, app.appName, position)
          : await openDesktopPath(target, undefined, position);
        if (!opened) toast.error(t('contextFileOpen.failure.unreadable', { name: target }));
      } else {
        try {
          const result = await apis?.files.revealPath?.(target, { directory });
          if (!result?.success) toast.error(t('sidebarFilesTree.toast.revealFailed'));
        } catch {
          toast.error(t('sidebarFilesTree.toast.revealFailed'));
        }
      }
      return;
    }
    if (isVSCode && editor) { void editor.openFile(target, reference.line, reference.column); return; }
    const ui = useUIStore.getState();
    if (reference.line) ui.openContextFileAtLine(directory, target, reference.line, reference.column ?? 1);
    else ui.openContextFile(directory, target);
    mobileActions?.openFiles();
  }, [directory, runtimeKey, editor, isVSCode, mobileActions, apis, t]);
}

export function useRevealMarkdownPath(): ((path: string) => void) | null {
  const { directory } = useMarkdownPresentation();
  const runtimeKey = getRuntimeKey();
  const apis = React.useContext(RuntimeAPIContext);
  const { t } = useI18n();
  const files = apis?.files;
  const platform = apis?.runtime.platform;
  return React.useMemo(() => {
    const reveal = files?.revealPath?.bind(files);
    if (!reveal || !platform || platform === 'vscode' || isBrowserClientRuntime(platform)) return null;
    return (path: string) => {
      if (runtimeKey !== getRuntimeKey()) return;
      const failed = () => toast.error(t('sidebarFilesTree.toast.revealFailed'));
      void reveal(path, { directory }).then((result) => { if (!result.success) failed(); }, failed);
    };
  }, [directory, runtimeKey, files, platform, t]);
}

const KNOWN_FILE_BASENAMES = new Set(['dockerfile', 'makefile', 'readme', 'license', '.env', '.gitignore', '.npmrc']);

type FileReferencePurpose = 'probe' | 'click';

const isLikelyFilePath = (path: string, purpose: FileReferencePurpose, explicitHref: boolean): boolean => {
  if (!path) return false;
  if (!explicitHref && (path.startsWith('--') || path.includes('://') || /[<>]/.test(path) || /\s{2,}/.test(path))) return false;
  if (!explicitHref && purpose === 'probe' && path.includes('@') && !path.includes('/')) return false;
  const normalized = normalizeReferencePath(path);
  const name = normalized.split('/').filter(Boolean).pop() ?? '';
  if (!name || name === '.' || name === '..') return false;
  const lower = name.toLowerCase();
  if (KNOWN_FILE_BASENAMES.has(lower) || (lower.startsWith('.') && lower.length > 1)) return true;
  if (name.endsWith('.')) return false;
  return purpose === 'click' ? /\.[A-Za-z0-9_-]{1,16}$/.test(name) : /\.[A-Za-z][A-Za-z0-9_-]{0,15}$/.test(name);
};

export function resolveMarkdownFile(raw: string, directory: string, purpose: FileReferencePurpose = 'probe', inputKind: FileReferenceSource = 'path') {
  const fileUrl = /^\s*file:/i.test(raw) ? localFileUrl(raw) : undefined;
  if (fileUrl === null) return null;
  if (!fileUrl && inputKind === 'href' && raw.startsWith('//')) return null;
  if (!fileUrl && /^[A-Za-z][A-Za-z\d+.-]*:/.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw) && !isBareFilePosition(raw)) return null;
  const reference = parseFileReference(fileUrl ? fileUrl.pathname.replace(/^\/(?=[A-Za-z]:\/)/, '') + fileUrl.hash : raw);
  const explicitHref = inputKind === 'href' || Boolean(fileUrl);
  if (reference && explicitHref) {
    try {
      reference.path = decodeURIComponent(reference.path);
    } catch {
      if (fileUrl) return null;
      // Malformed escapes retain their literal spelling, as native paths do.
    }
  }
  if (!reference || !directory || !isLikelyFilePath(reference.path, purpose, explicitHref)) return null;
  const path = resolveLexicalFilePath(directory, reference.path, { preserveWhitespace: explicitHref });
  return path ? { ...reference, resolvedPath: onUpstreamOf(directory, path) } : null;
}

export function fileReferenceTitle(path: string, directory: string, reference: ReturnType<typeof parseFileReference>) {
  const name = getRelativeFilePath(path, resolveLexicalFilePath('', directory), { preserveWhitespace: true });
  if (!reference?.line) return name;
  if (reference.endLine !== undefined) return `${name}:${reference.line}-${reference.endLine}`;
  return reference.column ? `${name}:${reference.line}:${reference.column}` : `${name}:${reference.line}`;
}

export async function confirmMarkdownFile(raw: string, directory: string, inputKind: FileReferenceSource = 'path'): Promise<string | null> {
  const reference = resolveMarkdownFile(raw, directory, 'probe', inputKind);
  if (!reference) return null;
  if (!isFilePathWithinDirectory(reference.resolvedPath, resolveLexicalFilePath('', directory), { preserveWhitespace: true })) return reference.resolvedPath;
  if (await fileReferenceExists(reference.resolvedPath, directory)) return reference.resolvedPath;
  if (!isLookupableFilePath(reference.path)) return null;
  return findUniqueFileByName(reference.path, directory);
}

export function createMarkdownFileConfirmer(directory: string, runtimeKey: string, isVSCode: boolean, enabled: boolean) {
  const results = new Map<string, Promise<string | null>>();
  return (source: string, inputKind: FileReferenceSource = 'path'): Promise<string | null> => {
    if (!enabled || !resolveMarkdownFile(source, directory, 'probe', inputKind) || getRuntimeKey() !== runtimeKey) {
      return Promise.resolve(null);
    }
    const key = `${inputKind}:${source}`;
    const existing = results.get(key);
    if (existing) return existing;
    if (results.size >= (isVSCode ? 40 : 80)) return Promise.resolve(null);
    const request = confirmMarkdownFile(source, directory, inputKind).then(
      (path) => getRuntimeKey() === runtimeKey ? path : null,
    );
    results.set(key, request);
    return request;
  };
}

export async function confirmCodePaths(code: string, directory: string, limit: number, confirm: (raw: string) => Promise<string | null> = (raw) => confirmMarkdownFile(raw, directory)): Promise<ConfirmedCodePath[]> {
  if (code.length > 200_000) return [];
  let matches = codePathCandidates.get(code);
  if (!matches) {
    matches = Array.from(code.matchAll(BLOCK_PATH_TOKEN_RE), (match) => ({ raw: /^file:/i.test(match[0]) ? trimPathCandidate(match[0]) : match[0], start: match.index }));
    const bytes = code.length * 2 + matches.reduce((sum, match) => sum + match.raw.length * 2 + 32, 0);
    if (bytes <= 1024 * 1024) codePathCandidates.set(code, matches, bytes);
  }
  const candidates = [];
  for (const match of matches) {
    if (candidates.length >= limit) break;
    const reference = resolveMarkdownFile(match.raw, directory);
    if (reference) candidates.push({ match, reference });
  }
  const confirmed = await Promise.all(candidates.map(async ({ match, reference }) => {
    const path = await confirm(match.raw);
    return path ? {
      start: match.start, end: match.start + match.raw.length, raw: match.raw, path,
      title: fileReferenceTitle(path, directory, reference),
    } : null;
  }));
  return confirmed.filter((value): value is ConfirmedCodePath => value !== null);
}
