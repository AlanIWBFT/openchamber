import React from 'react';
import { BrowserFrame } from './BrowserFrame';
import { useI18n } from '@/lib/i18n';
import { openExternalUrl } from '@/lib/url';
import { normalizeContextPanelDirectoryKey, useUIStore } from '@/stores/useUIStore';
import { BLANK_URL, browserUrlLabel, normalizeBrowserUrl } from '@/lib/browser/url';
import { forgetBrowserTabOpenedWithAddress } from '@/lib/browser/devServerWait';
import { registerBrowserController } from '@/lib/browser/controlClient';
import { suggestFromHistory } from '@/lib/browser/history';
import { selectBrowserHistory, useBrowserHistoryStore } from '@/stores/useBrowserHistoryStore';
import { isRemoteWebLoopbackUrl, resolveBrowsableUrl, resolveIframeBrowserUrl } from '@/lib/browser/devTunnel';
import { spaceIdOfDirectory } from '@/lib/spaces/space-route';
import { isCapacitorApp } from '@/lib/platform';
import { isPreviewFrameGuard, pushPreviewFrameGuard } from '@/lib/router/backGuard';
import { useSpaceMarkLabel } from '@/lib/spaces/space-mark';
import { Icon } from '@/components/icon/Icon';
import { Spinner } from '@/components/ui/spinner';
import { BrowserToolbar } from './BrowserToolbar';
import { BrowserEmptyState } from './BrowserEmptyState';
import type { BrowserPaneProps } from './BrowserPane';

import { addressMarkOf, browserOpenUrlSchema } from './browserAddress';

export const IframeBrowser: React.FC<BrowserPaneProps> = ({ initialUrl, directory: tabsDirectory, siteDirectory: directory, tabID, ownerSessionId, usesUserLogins, userPreviewOnly, visible, showHome = false, registerBackHandler }) => {
  const { t } = useI18n();
  const setContextPanelTabTargetPath = useUIStore((state) => state.setContextPanelTabTargetPath);
  const normalized = normalizeBrowserUrl(initialUrl);
  const startUrl = normalized !== BLANK_URL ? normalized : '';

  const [address, setAddress] = React.useState(startUrl);
  const [loadedUrl, setLoadedUrl] = React.useState(resolveIframeBrowserUrl(startUrl, directory));
  const [unreachableUrl, setUnreachableUrl] = React.useState(
    !isCapacitorApp() && isRemoteWebLoopbackUrl(startUrl, directory) ? startUrl : '',
  );
  const [tunnelFailedUrl, setTunnelFailedUrl] = React.useState('');
  const [resolvingTunnel, setResolvingTunnel] = React.useState(false);
  const navigationId = React.useRef(0);
  const frameGuard = React.useRef<{ id: string; url: string } | null>(null);
  const insideSpace = spaceIdOfDirectory(directory) !== null;
  const spaceMark = useSpaceMarkLabel(directory);
  const [history, setHistory] = React.useState<string[]>(startUrl ? [startUrl] : []);
  const [historyIndex, setHistoryIndex] = React.useState(startUrl ? 0 : -1);
  const [reloadNonce, bumpReload] = React.useReducer((value: number) => value + 1, 0);
  const persistUrl = React.useCallback((url: string) => {
    if (!url || url === BLANK_URL || !tabsDirectory || !tabID) return;
    setContextPanelTabTargetPath(tabsDirectory, tabID, url);
  }, [tabsDirectory, tabID, setContextPanelTabTargetPath]);

  const visitedAddresses = useBrowserHistoryStore(selectBrowserHistory(directory));
  const recordHistoryVisit = useBrowserHistoryStore((state) => state.recordVisit);
  const forgetHistoryVisit = useBrowserHistoryStore((state) => state.forget);
  const suggestions = React.useMemo(
    () => suggestFromHistory(visitedAddresses, address),
    [visitedAddresses, address],
  );

  const loadAddress = React.useCallback((url: string) => {
    const requestId = ++navigationId.current;
    setLoadedUrl('');
    setUnreachableUrl('');
    setTunnelFailedUrl('');
    setResolvingTunnel(false);
    if (!isCapacitorApp() || !isRemoteWebLoopbackUrl(url, directory)) {
      const resolved = resolveIframeBrowserUrl(url, directory);
      setLoadedUrl(resolved);
      setUnreachableUrl(resolved ? '' : url);
      return;
    }
    setResolvingTunnel(true);
    void resolveBrowsableUrl(url, directory).then((resolved) => {
      if (requestId !== navigationId.current) return;
      setLoadedUrl(resolved);
      setResolvingTunnel(false);
    }).catch(() => {
      if (requestId !== navigationId.current) return;
      setTunnelFailedUrl(url);
      setResolvingTunnel(false);
    });
  }, [directory]);

  React.useEffect(() => {
    forgetBrowserTabOpenedWithAddress(normalizeContextPanelDirectoryKey(tabsDirectory), tabID);
    if (startUrl && isCapacitorApp() && isRemoteWebLoopbackUrl(startUrl, directory)) {
      loadAddress(startUrl);
    }
    return () => { navigationId.current += 1; };
  }, [directory, loadAddress, startUrl, tabsDirectory, tabID]);

  const navigate = React.useCallback((value: string) => {
    const next = normalizeBrowserUrl(value);
    if (next === BLANK_URL) return;
    setAddress(next);
    loadAddress(next);
    persistUrl(next);
    recordHistoryVisit(directory, { url: next });
    setHistory((current) => {
      const kept = historyIndex >= 0 ? current.slice(0, historyIndex + 1) : [];
      if (kept[kept.length - 1] === next) {
        setHistoryIndex(kept.length - 1);
        return kept;
      }
      setHistoryIndex(kept.length);
      return [...kept, next];
    });
  }, [directory, historyIndex, loadAddress, persistUrl, recordHistoryVisit]);

  const goHome = React.useCallback(() => {
    navigationId.current += 1;
    frameGuard.current = null;
    setAddress('');
    setLoadedUrl('');
    setUnreachableUrl('');
    setTunnelFailedUrl('');
    setResolvingTunnel(false);
    setHistoryIndex(-1);
    if (tabsDirectory && tabID) setContextPanelTabTargetPath(tabsDirectory, tabID, '');
  }, [setContextPanelTabTargetPath, tabID, tabsDirectory]);

  React.useEffect(() => userPreviewOnly ? undefined : registerBrowserController({
    tabId: tabID,
    directory: normalizeContextPanelDirectoryKey(tabsDirectory),
    ownerSessionId: ownerSessionId ?? null,
    usesUserLogins,
    describe: () => ({ title: '', url: address }),
    run: async (action, parameters) => {
      if (action !== 'browser.open') throw new Error('This browser is display-only; page interaction requires a Chromium host');
      const parsed = browserOpenUrlSchema.safeParse(parameters.url);
      if (!parsed.success) throw new Error('url is required');
      const url = parsed.data;
      navigate(url);
      return { url: normalizeBrowserUrl(url), opened: true, settled: false, viewportApplied: false };
    },
  }), [address, tabsDirectory, navigate, ownerSessionId, tabID, userPreviewOnly, usesUserLogins]);

  const goTo = React.useCallback((index: number) => {
    const next = history[index];
    if (!next) return;
    setHistoryIndex(index);
    setAddress(next);
    loadAddress(next);
    persistUrl(next);
  }, [history, loadAddress, persistUrl]);

  const stepBack = React.useCallback(() => {
    if (showHome && historyIndex === 0) goHome();
    else goTo(historyIndex - 1);
  }, [goHome, goTo, historyIndex, showHome]);

  const tracksFrameHistory = Boolean(registerBackHandler);
  const stepBackRef = React.useRef(stepBack);
  React.useEffect(() => {
    stepBackRef.current = stepBack;
  }, [stepBack]);

  React.useEffect(() => {
    if (!tracksFrameHistory || !loadedUrl) return;
    const current = frameGuard.current;
    if (current?.url === loadedUrl && isPreviewFrameGuard(current.id)) return;
    const id = crypto.randomUUID();
    pushPreviewFrameGuard(id);
    frameGuard.current = { id, url: loadedUrl };
  }, [loadedUrl, tracksFrameHistory]);

  React.useEffect(() => {
    if (!tracksFrameHistory) return;
    const handlePopState = () => {
      if (!frameGuard.current) return;
      frameGuard.current = null;
      stepBackRef.current();
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [tracksFrameHistory]);

  const goBack = React.useCallback(() => {
    const current = frameGuard.current;
    if (loadedUrl && current && isPreviewFrameGuard(current.id)) {
      window.history.back();
      return;
    }
    stepBack();
  }, [loadedUrl, stepBack]);

  const reload = React.useCallback(() => {
    const current = history[historyIndex];
    if (current && isCapacitorApp() && isRemoteWebLoopbackUrl(current, directory)) loadAddress(current);
    else bumpReload();
  }, [directory, history, historyIndex, loadAddress]);

  React.useEffect(() => {
    if (!registerBackHandler) return;
    registerBackHandler(() => {
      if (historyIndex < 0) return false;
      goBack();
      return true;
    });
    return () => registerBackHandler(null);
  }, [goBack, historyIndex, registerBackHandler]);

  return (
    <div className="absolute inset-0 flex flex-col bg-background">
      <BrowserToolbar
        address={address}
        onAddressChange={setAddress}
        onSubmit={navigate}
        onHome={showHome ? goHome : undefined}
        suggestions={suggestions}
        onForgetSuggestion={(url) => forgetHistoryVisit(directory, url)}
        onBack={goBack}
        onForward={() => goTo(historyIndex + 1)}
        onReload={reload}
        onOpenExternal={() => void openExternalUrl(loadedUrl || address)}
        addressMark={addressMarkOf(directory, address, spaceMark ?? t('contextPanel.browser.spaceAddress'))}
        canOpenExternal={!unreachableUrl && !tunnelFailedUrl && !(isCapacitorApp() && isRemoteWebLoopbackUrl(address, directory))}
        canGoBack={historyIndex > 0 || (showHome && historyIndex === 0)}
        canGoForward={historyIndex < history.length - 1}
        isLoading={false}
      />
      <div className="relative min-h-0 flex-1 bg-background">
        {tunnelFailedUrl ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background p-6 text-center">
            <span className="typography-ui-header text-foreground">{t('contextPanel.browser.tunnelFailed')}</span>
            <span className="typography-micro text-muted-foreground">
              {t(insideSpace ? 'contextPanel.browser.spaceTunnelFailedHint' : 'contextPanel.browser.tunnelFailedHint', { url: tunnelFailedUrl })}
            </span>
          </div>
        ) : resolvingTunnel ? (
          <div className="absolute inset-0 flex items-center justify-center bg-background">
            <Spinner className="size-5 text-muted-foreground" aria-label={t('common.loading')} />
          </div>
        ) : unreachableUrl ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background p-6 text-center">
            {insideSpace ? (
              <Icon name="instance" className="size-8 text-muted-foreground opacity-70" aria-hidden="true" />
            ) : null}
            <span className="typography-ui-header text-foreground">
              {t(insideSpace ? 'contextPanel.browser.spaceLoopback.title' : 'contextPanel.browser.remoteLoopback.title', { url: browserUrlLabel(unreachableUrl) })}
            </span>
            <span className="typography-micro text-muted-foreground">
              {t('contextPanel.browser.remoteLoopback.hint')}
            </span>
          </div>
        ) : loadedUrl ? (
          <BrowserFrame key={`${loadedUrl}|${reloadNonce}`} src={loadedUrl} title={t('contextPanel.browser.frameTitle')} />
        ) : (
          <BrowserEmptyState onOpen={navigate} directory={directory} visible={visible} />
        )}
      </div>
    </div>
  );
};
