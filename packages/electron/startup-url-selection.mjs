import { normalizeHostUrl } from './desktop-hosts-storage.mjs';

export const resolveHmrApiPort = (development, value) => {
  const port = Number(value);
  return development && Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
};

export const resolveHostPageUrl = (targetUrl, { sidecarUrl, localUiUrl }) => (
  localUiUrl && targetUrl === normalizeHostUrl(sidecarUrl) ? localUiUrl : targetUrl
);

export const resolveStartupUrlProbePlan = ({ development, packagedUi }) => ({
  probeHmrUi: development === true && packagedUi !== true,
});

export const describeStartupEnvironmentOverrides = ({ skipLocalServer, serverUrl }) => {
  const lines = [];
  if (skipLocalServer) {
    lines.push('OPENCHAMBER_SKIP_LOCAL_SERVER=1 is set: not starting the built-in server');
  }
  const raw = (serverUrl ?? '').trim();
  if (raw) {
    let origin = '';
    try {
      const url = new URL(raw);
      if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin;
    } catch {
      // Not a URL: startup ignores it, and the line below says so.
    }
    lines.push(origin
      ? `OPENCHAMBER_SERVER_URL is set: opening ${origin}`
      : 'OPENCHAMBER_SERVER_URL is set but is not an http(s) address: ignoring it');
  }
  return lines;
};

export const shouldIgnoreLoopbackConnectionLimit = ({ development, packagedUi }) => (
  development !== true || packagedUi === true
);
