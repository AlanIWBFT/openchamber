export const BROWSER_CONTROL_ACTIONS = [
  'browser.open',
  'browser.snapshot',
  'browser.click',
  'browser.type',
  'browser.select',
  'browser.scroll',
  'browser.back',
  'browser.forward',
  'browser.inspect',
  'browser.capture',
  'browser.resize',
  'browser.close',
] as const;

export type BrowserControlAction = (typeof BROWSER_CONTROL_ACTIONS)[number];

export const BROWSER_VIEWPORT_MODES = ['mobile', 'tablet', 'desktop', 'fill'] as const;

export type BrowserViewportMode = (typeof BROWSER_VIEWPORT_MODES)[number];

export const BROWSER_SCROLL_DIRECTIONS = ['up', 'down', 'top', 'bottom'] as const;

export type BrowserScrollDirection = (typeof BROWSER_SCROLL_DIRECTIONS)[number];

export const BROWSER_PROVIDER_OPEN_TIMEOUT_MS = 45_000;

export const BROWSER_PROVIDER_ACTION_TIMEOUT_MS = 20_000;

export const BROWSER_PROVIDER_RESPONSE_MAX = 12_000_000;

export const BROWSER_PROVIDER_IDLE_MS = 10 * 60_000;

export type BrowserTabTarget = { tabId?: string };

export type BrowserOpenParameters = BrowserTabTarget & { url: string; viewport?: BrowserViewportMode; newTab?: boolean };

export type BrowserSnapshotParameters = BrowserTabTarget & { selector?: string };

export type BrowserClickParameters = BrowserTabTarget & { selector?: string; text?: string };

export type BrowserTypeParameters = BrowserTabTarget & { selector: string; value: string; submit: boolean };

export type BrowserSelectParameters = BrowserTabTarget & {
  selector: string;
} & ({ label: string; value?: never } | { value: string; label?: never });

export type BrowserScrollParameters = BrowserTabTarget & { selector?: string; direction?: BrowserScrollDirection };

export type BrowserInspectParameters = BrowserTabTarget & { selector: string };

export type BrowserCaptureParameters = BrowserTabTarget & { label?: string };

export type BrowserResizeParameters = BrowserTabTarget & { viewport: BrowserViewportMode };

export type BrowserCloseParameters = BrowserTabTarget;

export type BrowserProviderContext = { directory: string | null; sessionId: string | null };

type ProviderRequestEnvelope = { requestId: string; context: BrowserProviderContext };

export type BrowserProviderRequest = ProviderRequestEnvelope & (
  | { action: 'browser.open'; parameters: BrowserOpenParameters }
  | { action: 'browser.snapshot'; parameters: BrowserSnapshotParameters }
  | { action: 'browser.click'; parameters: BrowserClickParameters }
  | { action: 'browser.type'; parameters: BrowserTypeParameters }
  | { action: 'browser.select'; parameters: BrowserSelectParameters }
  | { action: 'browser.scroll'; parameters: BrowserScrollParameters }
  | { action: 'browser.back'; parameters: BrowserTabTarget }
  | { action: 'browser.forward'; parameters: BrowserTabTarget }
  | { action: 'browser.inspect'; parameters: BrowserInspectParameters }
  | { action: 'browser.capture'; parameters: BrowserCaptureParameters }
  | { action: 'browser.resize'; parameters: BrowserResizeParameters }
  | { action: 'browser.close'; parameters: BrowserCloseParameters }
);

export type BrowserViewportSummary = {
  mode: BrowserViewportMode | 'custom';
  width: number | null;
  height: number | null;
};

export type BrowserElementBounds = { x: number; y: number; width: number; height: number };

export type BrowserSnapshotOption = {
  label: string;
  value: string;
  selected: boolean;
  disabled: boolean;
};

export type BrowserSnapshotElement = {
  selector: string;
  tag: string;
  bounds: BrowserElementBounds;
  inViewport?: true;
  type?: string;
  role?: string;
  label?: string;
  disabled?: true;
  options?: BrowserSnapshotOption[];
  optionsTruncated?: boolean;
  multiple?: boolean;
  missingAccessibleName?: true;
};

export type BrowserOpenData = {
  tabId?: string;
  tabCreated?: boolean;
  url: string;
  title: string;
  opened: true;
  settled: boolean;
  viewport: BrowserViewportSummary;
};

export type BrowserSnapshotData = {
  url: string;
  title: string;
  scope: string;
  scrollY: number;
  maxScrollY: number;
  text: string;
  elements: BrowserSnapshotElement[];
  textTruncated?: true;
  textTotalChars?: number;
  elementsTruncated?: true;
  interactiveElementsOnPage?: number;
  viewport: BrowserViewportSummary;
  consoleProblems?: BrowserConsoleProblem[];
  tabs?: BrowserTab[];
};

export type BrowserTab = { id: string; title: string; url: string; active: boolean };

export type BrowserConsoleProblem = {
  level: 'warning' | 'error';
  message: string;
  source: string;
};

export type BrowserClickData = { clicked: string; label: string; url: string };

export type BrowserTypeData = { selector: string; url: string };

export type BrowserSelectData = { selector: string; label: string; value: string; url: string };

export type BrowserScrollData = {
  scrollY: number;
  maxScrollY: number;
  atTop: boolean;
  atBottom: boolean;
  scrolledTo?: string;
  direction?: BrowserScrollDirection;
};

export type BrowserNavigationData = { url: string; title: string };

export type BrowserInspectData = {
  selector: string;
  tag: string;
  label: string;
  bounds: BrowserElementBounds;
  inViewport: boolean;
  styles: Record<string, string>;
};

export type BrowserCaptureData = {
  base64: string;
  mime: string;
  width: number;
  height: number;
  url: string;
  title: string;
  viewport: BrowserViewportSummary;
};

export type BrowserResizeData = { viewport: BrowserViewportSummary };

export type BrowserCloseData = { closed: true; tabId?: string };

export type BrowserProviderData =
  | BrowserOpenData
  | BrowserSnapshotData
  | BrowserClickData
  | BrowserTypeData
  | BrowserSelectData
  | BrowserScrollData
  | BrowserNavigationData
  | BrowserInspectData
  | BrowserCaptureData
  | BrowserResizeData
  | BrowserCloseData;

export type BrowserProviderResult =
  | { ok: true; data: BrowserProviderData }
  | { ok: false; error: string };

const CONTROL_ACTIONS: ReadonlySet<string> = new Set(BROWSER_CONTROL_ACTIONS);

export const isBrowserControlAction = (value: string): value is BrowserControlAction => CONTROL_ACTIONS.has(value);

type WireContext = { directory?: unknown; sessionId?: unknown };

type WireRequest = { requestId?: unknown; action?: unknown; parameters?: unknown; context?: WireContext };

const readContext = (wire: WireContext | undefined): BrowserProviderContext => {
  const directory = wire?.directory;
  const sessionId = wire?.sessionId;
  return {
    directory: String(directory) === directory && directory.length > 0 ? directory : null,
    sessionId: String(sessionId) === sessionId && sessionId.length > 0 ? sessionId : null,
  };
};

export const readBrowserProviderRequest = (body: string): BrowserProviderRequest | null => {
  let wire: WireRequest;
  try {
    const parsed: WireRequest | null = JSON.parse(body);
    if (Object(parsed) !== parsed || parsed === null) return null;
    wire = parsed;
  } catch {
    return null;
  }
  const { requestId, action, parameters, context } = wire;
  if (String(requestId) !== requestId || requestId.length === 0) return null;
  if (String(action) !== action || !isBrowserControlAction(action)) return null;
  if (Object(parameters) !== parameters) return null;
  // SAFETY: requestId, action, and the parameters object were checked above,
  // and the host validated the parameters for this action before posting.
  return { requestId, action, parameters, context: readContext(context) } as BrowserProviderRequest;
};
