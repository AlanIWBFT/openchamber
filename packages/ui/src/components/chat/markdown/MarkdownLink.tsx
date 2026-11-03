import React from 'react';
import type { ExtraProps } from 'streamdown';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { ensureFileTypeSymbol } from '@/lib/fileTypeIcons';
import { isLoopbackHttpUrl } from '@/lib/url';
import { LinkFavicon } from './LinkFavicon';
import { requestGuestInstall } from '@/lib/guests/install-request';
import { isDesktopShell } from '@/lib/desktop';
import { sessionLinkKey } from '@/lib/sessionLinks';
import { SessionMentionChipsContext } from '../message/parts/sessionMentionChips';
import { SessionMentionChipButton } from '../message/parts/SessionMentionChipButton';
import { ReferenceLinkChipsContext } from '../message/parts/referenceLinkChips';
import { ReceivedPagePill } from '../sharePages/received/ReceivedPagePill';
import { ReferenceLinkChipButton } from '../message/parts/ReferenceLinkChipButton';
import { useUIStore } from '@/stores/useUIStore';
import { HoverTooltip } from '@/components/ui/row-tooltip';
import { useI18n } from '@/lib/i18n';
import { INLINE_REFERENCE_CHIP_CLASS, INTERACTIVE_REFERENCE_CHIP_CLASS, REFERENCE_CHIP_LABEL_CLASS, buildAgentMentionUrl } from '@/lib/messages/inlineMessageLinks';
import { useConfirmedInlineFile, useOpenTappedMarkdownFile } from '@/hooks/useMarkdownFileLink';
import { useOpenChatLink } from '../useOpenChatLink';
import { useMarkdownPresentation } from './MarkdownPresentationContext';
import { activateMarkdownFile, fileReferenceTitle, resolveMarkdownFile, useRevealMarkdownPath } from './markdownFileReferences';
import { MarkdownFileOpenButton } from './MarkdownFileOpenButton';
import { wholeBareLinkUrl } from './remarkBareLinks';
import { MarkdownMediaLinkContext, useMarkdownMedia } from './markdown-media-context';
import { openMarkdownDocumentLink } from '@/components/views/files/previews/useMarkdownLocalAssets';
import { claimGuestIdentifier } from '@/lib/guests/links';
import { useComposerTarget } from '@/components/chat/chatColumnSession';
import { useGuestScopeStore } from '@/lib/guests/folders';
import { useGuestInWindow } from '@/lib/guests/machine-store';
import {
  activateMarkdownAuxHref, activateMarkdownGuestIdentifier, activateMarkdownHref, activateTappedInlineCode,
  classifyMarkdownHref, markdownGuestIdentifier, markdownLinkText, SHORT_INLINE_CODE_CHARS, type MarkdownActivationEvent,
} from './markdownLinkActions';
import { InlineWidget } from './InlineWidget';
import { markdownInlineWidgetLink, openInlineWidgetUrl } from './markdownInlineWidget';

export function MarkdownInlineCode({ children, node: _node, ...props }: React.ComponentProps<'code'> & ExtraProps) {
  const raw = _node?.children.map((child) => child.type === 'text' ? child.value : '').join('') ?? '';
  const insideLink = React.useContext(MarkdownMediaLinkContext);
  const path = useConfirmedInlineFile(insideLink ? '' : raw);
  const openTapped = useOpenTappedMarkdownFile();
  const { directory, fileNavigation, fileReferences } = useMarkdownPresentation();
  const activate = (event: React.MouseEvent | React.KeyboardEvent) => {
    if (path) activateMarkdownFile(event, (external) => { void openTapped(raw, undefined, 'path', external, path); });
  };
  const checksOnTap = !insideLink && fileNavigation && !fileReferences && resolveMarkdownFile(raw, directory) !== null;
  const tap = (event: React.MouseEvent) => activateTappedInlineCode(event, () => { void openTapped(raw); });
  return (
    <>
    <code
      {...props}
      dir="ltr"
      data-streamdown="inline-code"
      data-short={raw.length > 0 && raw.length <= SHORT_INLINE_CODE_CHARS ? '' : undefined}
      data-openchamber-file-link={path ? 'true' : undefined}
      data-openchamber-file-ref={path ? raw : undefined}
      data-openchamber-file-path={path ?? undefined}
      title={path ? fileReferenceTitle(path, directory, resolveMarkdownFile(raw, directory)) : props.title}
      role={path ? 'button' : undefined}
      tabIndex={path ? 0 : undefined}
      onClick={path ? activate : checksOnTap ? tap : undefined}
      onKeyDown={path ? activate : undefined}
    >
      {children}
    </code>
      {path && <MarkdownFileOpenButton raw={raw} path={path} />}
    </>
  );
}

export function MarkdownLink(props: React.ComponentProps<'a'> & ExtraProps) {
  const presentation = useMarkdownPresentation();
  const { purpose } = presentation;
  const exported = purpose === 'image' && props.href ? markdownInlineWidgetLink(presentation.inlineWidgets, props.href, classifyMarkdownHref(props.href, presentation, null)) : null;
  if (exported) return <InlineWidget claim={exported} inert openUrl={noop} />;
  if (purpose) {
    const { node: _node, children, ...rest } = props;
    return (
      <a {...rest}>
        <MarkdownMediaLinkContext.Provider value={true}>{children}</MarkdownMediaLinkContext.Provider>
      </a>
    );
  }
  return <ScreenMarkdownLink {...props} />;
}

const noop = () => {};

function GuestIdentifierLink({ identifier, className, children }: { identifier: string; className?: string; children: React.ReactNode }) {
  const { guestLinks, directory } = useMarkdownPresentation();
  const { t } = useI18n();
  const claim = guestLinks ? claimGuestIdentifier(guestLinks, identifier) : null;
  const guest = useGuestInWindow(claim?.guestId ?? '');
  const scopePaths = useGuestScopeStore((state) => state.paths);
  const openChatLink = useOpenChatLink(directory);
  const guestAttachTarget = useComposerTarget();
  const action = markdownGuestIdentifier(claim, guest, scopePaths, t);
  if (!action) return <>{children}</>;
  const activate = (event: MarkdownActivationEvent) => activateMarkdownGuestIdentifier(event, action, openChatLink, t, guestAttachTarget);
  return (
    <a
      role="button"
      tabIndex={0}
      className={className ? `${className} cursor-pointer` : 'cursor-pointer'}
      data-oc-guest-link={action.claim.guestId}
      title={action.label}
      aria-label={action.label}
      onClick={activate}
      onKeyDown={activate}
    >
      {children}
    </a>
  );
}

function ScreenMarkdownLink({ href, children: originalChildren, node, ...props }: React.ComponentProps<'a'> & ExtraProps) {
  if (node?.properties.dataOcGuestLink !== undefined) {
    return <GuestIdentifierLink identifier={markdownLinkText(node)} className={props.className}>{originalChildren}</GuestIdentifierLink>;
  }
  if (!href) {
    const { target: _target, rel: _rel, ...inert } = props;
    return <a {...inert}><MarkdownMediaLinkContext.Provider value={true}>{originalChildren}</MarkdownMediaLinkContext.Provider></a>;
  }
  return <ScreenMarkdownHref href={href} node={node} {...props}>{originalChildren}</ScreenMarkdownHref>;
}

function ScreenMarkdownHref({ href, children: originalChildren, node, ...props }: React.ComponentProps<'a'> & ExtraProps & { href: string }) {
  const children = <MarkdownMediaLinkContext.Provider value={true}>{originalChildren}</MarkdownMediaLinkContext.Provider>;
  const presentation = useMarkdownPresentation();
  const { directory } = presentation;
  const { t } = useI18n();
  const openChatLink = useOpenChatLink(directory);
  const guestAttachTarget = useComposerTarget();
  const openTapped = useOpenTappedMarkdownFile();
  const media = useMarkdownMedia();
  const openLinksInBrowserPanel = useUIStore((state) => state.openLinksInBrowserPanel);
  const text = markdownLinkText(node);
  const revealPath = useRevealMarkdownPath();
  const fileSource = node?.data?.bareFileReference ?? href;
  const route = classifyMarkdownHref(href, presentation, revealPath, fileSource);
  const { skill, agent, attachment, session, extensionInstall, app, file, probeHref, external, desktopMailto } = route;
  const mentionChips = React.useContext(SessionMentionChipsContext);
  const mentionChip = session ? mentionChips.get(sessionLinkKey(session)) : undefined;
  const referenceLink = React.useContext(ReferenceLinkChipsContext).get(href);
  const probe = file ? fileSource : probeHref ? '' : text;
  const path = useConfirmedInlineFile(probe, probeHref ? 'href' : 'path');
  const textFile = Boolean(path && !probeHref);
  const filePath = path ?? (file ? file.resolvedPath : null);
  const location = !media?.documentAssets && filePath ? fileReferenceTitle(filePath, directory, file || resolveMarkdownFile(text, directory)) : null;
  const reference = node?.properties.dataOcReference !== undefined || node?.properties.dataOcBareLink !== undefined;
  const showPreview = presentation.loopbackPreview && isLoopbackHttpUrl(href) && directory
    && !(isDesktopShell() && openLinksInBrowserPanel);
  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    const assets = media?.documentAssets;
    if (assets && openMarkdownDocumentLink(event, assets)) return;
    activateMarkdownHref(event, href, text, path, presentation, { openTapped, openChatLink, revealPath, t, guestAttachTarget }, Boolean(assets), fileSource);
  };
  if (attachment) {
    ensureFileTypeSymbol(attachment.iconId);
    return (
      <span
        className={attachment.openable ? INTERACTIVE_REFERENCE_CHIP_CLASS : INLINE_REFERENCE_CHIP_CLASS}
        data-attachment-citation={attachment.iconId}
        data-attachment-open={attachment.openable ? attachment.filename : undefined}
        role={attachment.openable ? 'button' : undefined}
        tabIndex={attachment.openable ? 0 : undefined}
        title={attachment.filename}
      >
        <svg className="size-[1.1em] shrink-0" aria-hidden="true"><use href={`#${attachment.iconId}`} /></svg>
        <span className={REFERENCE_CHIP_LABEL_CLASS}>{attachment.filename}</span>
      </span>
    );
  }
  if (extensionInstall) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="my-1 align-middle"
        onClick={() => requestGuestInstall({ source: extensionInstall.source, confirmed: extensionInstall.kind === 'path' })}
      >
        <Icon name="download" className="size-4" />
        {children}
      </Button>
    );
  }

  if (session && mentionChip) {
    return <SessionMentionChipButton chip={mentionChip} target={session} />;
  }
  if (referenceLink) {
    if ('page' in referenceLink) return <ReceivedPagePill payload={referenceLink.page} />;
    return <ReferenceLinkChipButton chip={referenceLink.chip} url={referenceLink.url} />;
  }
  const widget = presentation.settled ? markdownInlineWidgetLink(presentation.inlineWidgets, href, route) : null;
  if (widget) {
    return (
      <InlineWidget
        claim={widget}
        sessionId={presentation.settledReply?.sessionId}
        openUrl={(url) => openInlineWidgetUrl(url, { guestLinks: presentation.guestLinks, openChatLink, t, guestAttachTarget })}
        onOpenLink={handleClick}
        onAuxLink={(event) => activateMarkdownAuxHref(event, href, app, desktopMailto)}
      />
    );
  }
  if (agent) {
    return (
      <a data-openchamber-agent-mention="true" className="text-primary hover:underline" href={buildAgentMentionUrl(agent)} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  return (
    <>
      {external && !path && !reference && <LinkFavicon href={href} />}
      <a
        {...props}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        dir={text === href || wholeBareLinkUrl(text) === href ? 'ltr' : props.dir}
        className={skill ? INTERACTIVE_REFERENCE_CHIP_CLASS : props.className}
        data-skill-name={skill ?? undefined}
        title={skill ? `$${skill}` : [props.title, location].filter(Boolean).join('\n') || undefined}
        data-openchamber-file-link={path ? 'true' : undefined}
        data-openchamber-file-ref={path ? probe : undefined}
        data-openchamber-file-path={path ?? undefined}
        onClick={handleClick}
        onAuxClick={(event) => activateMarkdownAuxHref(event, href, app, desktopMailto)}
        onDragStart={app ? (event) => event.preventDefault() : undefined}
      >
        {skill && <Icon name="book-open" className="size-[1.1em] shrink-0" />}
        {skill ? <span className={REFERENCE_CHIP_LABEL_CLASS}>{skill}</span> : children}
      </a>
      {!media?.documentAssets && (file || textFile) && filePath && (
        <MarkdownFileOpenButton raw={probe} path={filePath} inputKind={probeHref ? 'href' : 'path'} />
      )}
      {showPreview && (
        <HoverTooltip label={t('terminalView.preview.openTitle')}>
          <Button
            variant="ghost"
            size="xs"
            className="ms-1 align-middle"
            data-export-ignore
            aria-label={t('terminalView.preview.open')}
            onClick={() => useUIStore.getState().openContextPreview(directory, href)}
          >
            <Icon name="global" className="size-3.5" />
          </Button>
        </HoverTooltip>
      )}
    </>
  );
}
