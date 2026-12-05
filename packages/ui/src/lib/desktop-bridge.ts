import { z } from 'zod';
import type { RuntimeAPIs } from '@/lib/api/types';

type DesktopClipboardBridge = {
  readSelection?: () => Promise<string>;
  writeSelection?: (text: string) => Promise<boolean>;
};

type DesktopBridgeGlobal = {
  listMonospaceFonts?: NonNullable<RuntimeAPIs['localFonts']>['listMonospace'];
  pickThemeFile?: () => Promise<{ name: string; size: number; text?: string; bytes?: Uint8Array } | null>;
  clipboard?: DesktopClipboardBridge;
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  openDialog?: (options: Record<string, unknown>) => Promise<unknown>;
  grantFileAccess?: (path: string) => Promise<unknown>;
  openExternal?: (url: string) => Promise<unknown>;
  pathForFile?: (file: File) => string;
  listen?: (
    event: string,
    handler: (evt: { payload?: unknown }) => void,
  ) => Promise<() => void>;
};

export const getDesktopBridge = (): DesktopBridgeGlobal | null => {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __OPENCHAMBER_DESKTOP__?: DesktopBridgeGlobal }).__OPENCHAMBER_DESKTOP__ ?? null;
};

export const createDesktopClipboardAPI = (): RuntimeAPIs['clipboard'] => {
  const bridge = getDesktopBridge()?.clipboard;
  if (!bridge?.readSelection || !bridge.writeSelection) return undefined;
  const { readSelection, writeSelection } = bridge;
  return {
    selection: {
      readText: async () => z.string().parse(await readSelection()),
      writeText: async (text) => {
        z.literal(true).parse(await writeSelection(text));
      },
    },
  };
};

export const createDesktopLocalFontsAPI = (): RuntimeAPIs['localFonts'] => {
  if (!getDesktopBridge()?.listMonospaceFonts) return undefined;
  const schema = z.array(z.object({
    family: z.string().trim().min(1).regex(/^[^\r\n]+$/),
    label: z.string().min(1),
  }));
  let pending: ReturnType<NonNullable<RuntimeAPIs['localFonts']>['listMonospace']> | undefined;
  return {
    listMonospace() {
      if (!pending) {
        pending = (async () => {
          const list = getDesktopBridge()?.listMonospaceFonts;
          if (!list) throw new Error('Local font discovery is unavailable');
          return schema.parse(await list());
        })().catch((error) => {
          pending = undefined;
          throw error;
        });
      }
      return pending;
    },
  };
};
