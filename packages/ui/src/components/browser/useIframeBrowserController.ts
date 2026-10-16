import { useEffect } from 'react';
import { z } from 'zod';
import { registerBrowserController } from '@/lib/browser/controlClient';
import { normalizeBrowserUrl } from '@/lib/browser/url';
import { normalizeContextPanelDirectoryKey } from '@/stores/useUIStore';

export type BrowserPaneProps = {
  initialUrl: string;
  directory: string;
  siteDirectory: string;
  tabID: string;
  ownerSessionId: string | null;
  usesUserLogins?: boolean;
  userPreviewOnly?: boolean;
  showHome?: boolean;
  registerBackHandler?: (handler: (() => boolean) | null) => void;
  visible: boolean;
  panelOpen?: boolean;
};

const browserOpenUrlSchema = z.string().min(1);

export const browserOpenUrl = (value: unknown): string => {
  const parsed = browserOpenUrlSchema.safeParse(value);
  if (!parsed.success) throw new Error('url is required');
  return parsed.data;
};

export const useIframeBrowserController = (
  { directory, tabID, ownerSessionId, usesUserLogins, userPreviewOnly }: BrowserPaneProps,
  address: string,
  navigate: (url: string) => void,
) => {
  useEffect(() => userPreviewOnly ? undefined : registerBrowserController({
    tabId: tabID,
    directory: normalizeContextPanelDirectoryKey(directory),
    ownerSessionId,
    usesUserLogins,
    describe: () => ({ title: '', url: address }),
    run: async (action, parameters) => {
      if (action !== 'browser.open') throw new Error('This browser is display-only; page interaction requires a Chromium host');
      const url = browserOpenUrl(parameters.url);
      navigate(url);
      return { url: normalizeBrowserUrl(url), opened: true, settled: false, viewportApplied: false };
    },
  }), [address, directory, navigate, ownerSessionId, tabID, userPreviewOnly, usesUserLogins]);
};
