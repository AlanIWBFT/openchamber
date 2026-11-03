import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { activateMarkdownFile, fileReferenceTitle, resolveMarkdownFile, useNativeMarkdownFiles } from './markdownFileReferences';
import { useOpenTappedMarkdownFile } from '@/hooks/useMarkdownFileLink';
import { useMarkdownPresentation, type FileReferenceSource } from './MarkdownPresentationContext';
import { MarkdownMediaLinkContext } from './markdown-media-context';
import { getFileLineEditor } from '@/lib/openInApps';
import { useOpenInAppsStore } from '@/stores/useOpenInAppsStore';

export function MarkdownFileOpenButton({ raw, path, inputKind = 'path' }: { raw: string; path: string; inputKind?: FileReferenceSource }) {
  const native = useNativeMarkdownFiles(path);
  const insideLink = React.useContext(MarkdownMediaLinkContext);
  const open = useOpenTappedMarkdownFile();
  const { t } = useI18n();
  const { directory } = useMarkdownPresentation();
  const selectedEditor = useOpenInAppsStore(getFileLineEditor);
  if (!native || insideLink) return null;
  const reference = resolveMarkdownFile(raw, directory, 'click', inputKind);
  const editor = reference?.line ? selectedEditor : null;
  const label = editor ? t('openInApp.actions.openInAria', { app: editor.label }) : t('sidebarFilesTree.menu.openInDefaultApp');
  const title = `${label}\n${fileReferenceTitle(path, directory, reference)}`;
  return (
    <Button
      variant="ghost"
      size="xs"
      className="ms-1 align-middle"
      data-export-ignore="true"
      data-message-image-export-exclude="true"
      data-openchamber-file-open={path}
      title={title}
      aria-label={title}
      onClick={(event) => activateMarkdownFile(event, () => { void open(raw, undefined, inputKind, true, path); })}
    >
      <Icon name="external-link" className="size-3.5" />
    </Button>
  );
}
