import type { Express } from "express";
import type { Server } from "http";

export interface WebUiServerController {
  expressApp: Express;
  httpServer: Server;
  getPort: () => number | null;
  getOpenCodePort: () => number | null;
  getQuitRiskStatus: () => Promise<{
    tunnel: { active: boolean };
    scheduledTasks: {
      hasEnabledScheduledTasks: boolean;
      hasRunningScheduledTasks: boolean;
      enabledScheduledTasksCount: number;
      runningScheduledTasksCount: number;
    };
    sessionActivity: {
      hasRunningSessions: boolean;
      runningSessionsCount: number;
    };
  }>;
  isReady: () => boolean;
  getManagedOpenCodePreflight: () => Promise<boolean>;
  restartOpenCode: () => Promise<void>;
  trustDesktopClientToken: (token: string) => void;
  mintOutsideFileGrant: (filePath: string, scopes: string[]) => Promise<{ path: string; outsideFileGrant: string; expiresAt: number }>;
  stop: (options?: { exitProcess?: boolean; deadline?: number }) => Promise<void>;
}

export interface DesktopUpdateInfo {
  available: boolean;
  currentVersion?: string;
  version?: string | null;
  body?: string | null;
  date?: string | null;
  installBlocked?: 'desktop-host';
}

export interface DesktopUpdater {
  check: () => Promise<DesktopUpdateInfo>;
  install: () => Promise<DesktopUpdateInfo>;
  restart: () => Promise<void> | void;
}

export interface StartWebUiServerOptions {
  port?: number;
  host?: string;
  attachSignals?: boolean;
  exitOnShutdown?: boolean;
  uiPassword?: string | null;
  desktopUpdater?: DesktopUpdater;
  desktopClientToken?: string;
  /** App-owned built-in resources outside Electron's ASAR archive. */
  builtInExtensionsDir?: string;
}

export declare function startWebUiServer(
  options?: StartWebUiServerOptions
): Promise<WebUiServerController>;

export declare function gracefulShutdown(options?: { exitProcess?: boolean; deadline?: number }): Promise<void>;
export declare function getManagedOpenCodeProcessInfo(): { managed: boolean; pid: number | null; port: number | null };
export declare function setupProxy(app: Express): void;
export declare function restartOpenCode(): Promise<void>;
export declare function stopDesktopBackgroundResources(): Promise<void>;
export declare function stopManagedOpenCode(options?: { deadline?: number }): Promise<{ graceful: boolean }>;
export declare function parseArgs(argv?: string[]): {
  port: number;
  host?: string;
  uiPassword: string | null;
  tryCfTunnel: boolean;
  tunnelProvider?: string;
  tunnelMode?: string;
  tunnelConfigPath?: string | null;
  tunnelToken?: string;
  tunnelHostname?: string;
};
