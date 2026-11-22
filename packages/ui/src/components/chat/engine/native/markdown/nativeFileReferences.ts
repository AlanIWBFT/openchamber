import type { MarkdownActions } from '@/hooks/useNativeMarkdownNavigation';
import type { MarkdownPresentation } from '../../../markdown/MarkdownPresentationContext';
import { activateMarkdownFile, fileReferenceTitle, resolveMarkdownFile } from '../../../markdown/markdownFileReferences';
import { activateTappedInlineCode } from '../../../markdown/markdownLinkActions';
import { setAttributes, syncAttribute } from '../dom';

export function syncFileTitle(link: HTMLElement, title: string | undefined, target: string | undefined, directory: string, reference: ReturnType<typeof resolveMarkdownFile>) {
  const location = target ? fileReferenceTitle(target, directory, reference) : null;
  syncAttribute(link, 'title', [title, location].filter(Boolean).join('\n') || undefined);
}

export const fileMetadata = (element: HTMLElement, raw: string, path: string | null) => setAttributes(element, {
  'data-openchamber-file-link': path ? 'true' : undefined,
  'data-openchamber-file-ref': path ? raw : undefined,
  'data-openchamber-file-path': path ?? undefined,
});

interface InlineFileNavigation {
  directory: string;
  active(): boolean;
  presentation(): MarkdownPresentation | undefined;
  actions(): MarkdownActions | null;
  addButton(path: string): HTMLElement | undefined;
  removeButton(host: HTMLElement | undefined): void;
  publish(): void;
}

export function bindInlineFileReference(code: HTMLElement, raw: string, reference: NonNullable<ReturnType<typeof resolveMarkdownFile>>, title: string | undefined, nav: InlineFileNavigation) {
  let path: string | undefined;
  let button: HTMLElement | undefined;
  const activate = (event: MouseEvent | KeyboardEvent) => {
    const presentation = nav.presentation();
    if (path) {
      activateMarkdownFile(event, (external) => { void nav.actions()?.openTapped(raw, nav.active, 'path', external, path); });
    } else if (!('key' in event) && presentation?.fileNavigation && !presentation.fileReferences) {
      activateTappedInlineCode(event, () => { void nav.actions()?.openTapped(raw, () => nav.active() && code.isConnected); });
    }
  };
  code.addEventListener('click', activate);
  code.addEventListener('keydown', activate);
  return () => {
    const presentation = nav.presentation();
    if (!presentation) return;
    path = undefined;
    nav.removeButton(button);
    button = undefined;
    fileMetadata(code, raw, null);
    setAttributes(code, { role: undefined, tabindex: undefined, title });
    if (!presentation.fileReferences || !resolveMarkdownFile(raw, nav.directory)) return;
    void presentation.confirmFile(raw).then((confirmed) => {
      if (!nav.active() || presentation.confirmFile !== nav.presentation()?.confirmFile || !confirmed || code.closest('a')) return;
      path = confirmed;
      fileMetadata(code, raw, confirmed);
      setAttributes(code, { role: 'button', tabindex: '0', title: fileReferenceTitle(confirmed, nav.directory, reference) });
      button = nav.addButton(confirmed);
      if (button) nav.publish();
    });
  };
}

export function syncHighlightedFileButtons(code: HTMLElement, buttons: Map<Element, HTMLElement>, show: boolean,
  add: (token: HTMLElement, raw: string, path: string) => HTMLElement | undefined, remove: (host: HTMLElement) => void) {
  let changed = false;
  for (const [token, host] of buttons) {
    if (code.contains(token)) continue;
    remove(host);
    buttons.delete(token);
    changed = true;
  }
  if (!show) return changed;
  for (const token of code.querySelectorAll<HTMLElement>('[data-openchamber-file-end="true"]')) {
    const { openchamberFileRef: raw, openchamberFilePath: path } = token.dataset;
    if (!raw || !path || buttons.has(token)) continue;
    const host = add(token, raw, path);
    if (!host) continue;
    buttons.set(token, host);
    changed = true;
  }
  return changed;
}

export function bindHighlightedFileNavigation(outer: HTMLElement, actions: () => MarkdownActions | null) {
  const activate = (event: MouseEvent | KeyboardEvent) => {
    const navigation = actions();
    if (!navigation || !(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLElement>('[data-openchamber-file-link="true"]');
    if (target?.dataset.openchamberFileRef) {
      const { openchamberFileRef, openchamberFilePath } = target.dataset;
      activateMarkdownFile(event, (external) => { void navigation.openTapped(openchamberFileRef, () => outer.isConnected, 'path', external, openchamberFilePath); });
    }
  };
  outer.addEventListener('click', activate);
  outer.addEventListener('keydown', activate);
  return () => {
    outer.removeEventListener('click', activate);
    outer.removeEventListener('keydown', activate);
  };
}
