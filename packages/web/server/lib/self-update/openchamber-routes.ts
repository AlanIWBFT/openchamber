import { isEnterpriseMode, publicEnterprisePolicy } from '../enterprise-mode.js';
import { isDoNotTrackSet } from '../usage-reporting.js';
import { forkWebUpdateStatus, manualWebUpdate } from './fork-web.js';
import type { Application, QueryValue, Request, Response } from '../shared/http-contracts.js';
import type { UpdateCheckResult } from '../package-manager.js';
import type { DesktopUpdater } from '../../index.js';
import type { createNotificationTemplateRuntime } from '../notifications/template-runtime.js';
import { isString } from '../shared/object-guards.js';

export interface OpenChamberRouteDependencies {
  fs: typeof import('node:fs');
  os?: Pick<typeof import('node:os'), 'homedir'>;
  path: typeof import('node:path');
  process: Pick<NodeJS.Process, 'env' | 'platform' | 'execPath' | 'exit'> & Partial<Pick<NodeJS.Process, 'getuid'>>;
  server: Pick<import('node:http').Server, 'address' | 'close'>;
  cliEntry?: string;
  openchamberDataDir: string;
  modelsDevApiUrl: string;
  modelsMetadataCacheTtl: number;
  readSettingsFromDiskMigrated: ReturnType<typeof import('../settings/settings-runtime.js').createSettingsRuntime>['readSettingsFromDiskMigrated'];
  fetchFreeZenModels: ReturnType<typeof createNotificationTemplateRuntime>['fetchFreeZenModels'];
  getCachedZenModels: ReturnType<typeof createNotificationTemplateRuntime>['getCachedZenModels'];
  desktopUpdater?: DesktopUpdater | null | undefined;
  isHubCaller: (req: Request) => Promise<boolean>;
}

type RouteUpdateInfo = Omit<UpdateCheckResult, 'currentVersion' | 'body'> & {
  currentVersion?: UpdateCheckResult['currentVersion'];
  body?: string | null | undefined;
  updateOwner?: string;
  installBlocked?: string;
};

const hasErrorName = (value: unknown): value is { name?: unknown } => value !== null && value !== undefined;
const REMOTE_UPDATE_ENTERPRISE_ERROR = 'Updates of this machine are managed by your organization. Update OpenChamber on the machine itself.';

export const registerOpenChamberRoutes = (app: Application, dependencies: OpenChamberRouteDependencies) => {
  const {
    process,
    modelsDevApiUrl,
    modelsMetadataCacheTtl,
    fetchFreeZenModels,
    getCachedZenModels,
    desktopUpdater,
    isHubCaller,
  } = dependencies;

  const refuseHubInEnterprise = async (req: Request, res: Response) => {
    if (!await isHubCaller(req).catch(() => false)) return { hub: false, refused: false };
    if (!isEnterpriseMode()) return { hub: true, refused: false };
    res.status(403).json({ code: 'enterprise_mode', error: REMOTE_UPDATE_ENTERPRISE_ERROR });
    return { hub: true, refused: true };
  };

  let desktopRestartError: string | null = null;

  app.get('/api/openchamber/enterprise-policy', (_req, res) => {
    res.json({ ...publicEnterprisePolicy(), doNotTrack: isDoNotTrackSet() });
  });

  app.get('/api/openchamber/update-check', async (req, res) => {
    try {
      const caller = await refuseHubInEnterprise(req, res);
      if (caller.refused) return;
      const parseString = (value: QueryValue | undefined) => (isString(value) && value.trim().length > 0 ? value.trim() : undefined);
      const parseReportUsage = (value: string | undefined) => {
        if (value === undefined) return true;
        const normalized = value.trim().toLowerCase();
        if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
        return true;
      };
      const inferDeviceClass = (ua: string) => {
        const value = (ua || '').toLowerCase();
        if (!value) return 'unknown';
        if (value.includes('ipad') || value.includes('tablet')) return 'tablet';
        if (value.includes('mobi') || value.includes('android') || value.includes('iphone')) return 'mobile';
        return 'desktop';
      };
      const userAgent = isString(req.headers['user-agent']) ? req.headers['user-agent'] : '';
      const updateRequest = {
        appType: parseString(req.query.appType),
        deviceClass: parseString(req.query.deviceClass) || inferDeviceClass(userAgent),
        platform: parseString(req.query.platform),
        arch: parseString(req.query.arch),
        instanceMode: parseString(req.query.instanceMode),
        currentVersion: parseString(req.query.currentVersion),
        installId: parseString(req.query.installId),
        reportUsage: !caller.hub && parseReportUsage(parseString(req.query.reportUsage)),
      };
      let updateInfo: RouteUpdateInfo;
      const webClient = !['desktop-electron', 'mobile-capacitor', 'vscode'].includes(updateRequest.appType ?? '');
      if (process.env.OPENCHAMBER_RUNTIME === 'desktop' && webClient) {
        if (desktopRestartError && req.query.updateStatus === 'true') {
          return res.status(503).json({
            code: 'DESKTOP_UPDATE_RESTART_FAILED',
            error: desktopRestartError,
          });
        }
        if (!desktopUpdater) {
          return res.status(503).json({
            available: false,
            code: 'DESKTOP_UPDATER_UNAVAILABLE',
            error: 'The desktop updater is not available.',
          });
        }
        updateInfo = {
          ...await desktopUpdater.check(),
          packageManager: 'electron',
          updateOwner: 'electron-updater',
        };
      } else {
        const { checkForUpdates, getCurrentVersion } = await import('../package-manager.js');
        updateInfo = webClient ? forkWebUpdateStatus(String(getCurrentVersion())) : await checkForUpdates(updateRequest);
      }
      res.json(updateInfo);
    } catch (error) {
      console.error('Failed to check for updates:', error);
      res.status(500).json({
        available: false,
        error: error instanceof Error ? error.message : 'Failed to check for updates',
      });
    }
  });

  app.get('/api/openchamber/release-notes', async (req, res) => {
    const { fetchReleaseNotes, VERSION_PATTERN, CANARY_VERSION_PATTERN } = await import('../changelog/update-notes.js');
    const isVersion = (value: string) => VERSION_PATTERN.test(value) || CANARY_VERSION_PATTERN.test(value);
    const version = String(req.query.version ?? '');
    const since = req.query.since === undefined ? undefined : String(req.query.since);
    if (!isVersion(version) || (since !== undefined && !isVersion(since))) {
      return res.status(400).json({ error: 'version and since must be OpenChamber versions' });
    }
    const { compareVersions } = await import('../version-order.js');
    const releases = await fetchReleaseNotes(version, since, compareVersions);
    if (!releases) {
      return res.status(502).json({ error: 'Release notes are unavailable' });
    }
    res.json({ releases });
  });

  app.post('/api/openchamber/update-install', async (req, res) => {
    try {
      const caller = await refuseHubInEnterprise(req, res);
      if (caller.refused) return;
      if (process.env.OPENCHAMBER_RUNTIME === 'desktop') {
        if (!desktopUpdater) {
          return res.status(503).json({
            code: 'DESKTOP_UPDATER_UNAVAILABLE',
            error: 'The desktop updater is not available.',
          });
        }

        desktopRestartError = null;
        const updateInfo = await desktopUpdater.install();
        if (!updateInfo?.available) {
          return res.status(400).json({ error: 'No update available' });
        }
        if (updateInfo.installBlocked === 'desktop-host') {
          return res.status(409).json({
            code: 'DESKTOP_UPDATE_LOCAL_ONLY',
            error: 'Update OpenChamber on the computer it runs on.',
          });
        }

        res.json({
          success: true,
          message: 'Desktop update downloaded, host will restart shortly',
          version: updateInfo.version,
          packageManager: 'electron',
          updateOwner: 'electron-updater',
          autoRestart: true,
          restartManager: 'electron-updater',
        });

        setImmediate(() => {
          Promise.resolve()
            .then(() => desktopUpdater.restart())
            .catch((error) => {
              desktopRestartError = error instanceof Error ? error.message : 'Failed to restart after desktop update';
              console.error('Failed to restart after desktop update:', error);
            });
        });
        return;
      }

      return res.status(409).json({ code: 'MANUAL_FORK_UPDATE', error: manualWebUpdate });
    } catch (error) {
      console.error('Failed to install update:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to install update',
      });
    }
  });

  app.get('/api/openchamber/models-metadata', async (_req, res) => {
    try {
      const { getModelsMetadataJson } = await import('../opencode/models-metadata.js');
      const { json, fromCache, stale } = await getModelsMetadataJson({
        url: modelsDevApiUrl,
        ttlMs: modelsMetadataCacheTtl,
      });
      res.setHeader('Cache-Control', fromCache && !stale ? 'public, max-age=60' : 'public, max-age=300');
      res.type('json').send(json);
    } catch (error) {
      console.warn('Failed to fetch models.dev metadata via server:', error);
      const statusCode = hasErrorName(error) && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 504 : 502;
      res.status(statusCode).json({ error: 'Failed to retrieve model metadata' });
    }
  });

  app.get('/api/zen/models', async (_req, res) => {
    try {
      const models = await fetchFreeZenModels();
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json({ models });
    } catch (error) {
      console.warn('Failed to fetch zen models:', error);
      const cachedZenModels = getCachedZenModels();
      if (cachedZenModels) {
        res.setHeader('Cache-Control', 'public, max-age=60');
        res.json(cachedZenModels);
      } else {
        const statusCode = hasErrorName(error) && error.name === 'AbortError' ? 504 : 502;
        res.status(statusCode).json({ error: 'Failed to retrieve zen models' });
      }
    }
  });
};
