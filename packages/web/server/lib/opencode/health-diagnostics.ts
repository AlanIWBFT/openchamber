import type { ManagedOpenCodeProcessSnapshot } from './lifecycle.js';

export interface OpenCodeHealthFailure {
  class: string;
  detail: string;
}

export interface OpenCodeHealthResult {
  healthy: boolean;
  failure: OpenCodeHealthFailure | null;
}

export interface OpenCodeHealthProbeResult extends OpenCodeHealthResult {
  at: number;
}

export interface OpenCodeLaunchDiagnostics {
  launchedAt: string;
  sourceBinary: string;
  binary: string;
  args: string[];
  cwd: string;
  hostname: string;
  port: number;
  wrapperType: string | null;
  pathEntryCount: number;
  hasShellEnv: boolean;
  shellEnvKeysCount: number;
}

export interface OpenCodeHealthFailureSnapshot extends OpenCodeHealthFailure {
  at: string;
  source: string;
}

export interface OpenCodeRestartDiagnostics {
  reason: string;
  healthFailure: OpenCodeHealthFailureSnapshot | null;
  process: (ManagedOpenCodeProcessSnapshot & { alive: boolean }) | null;
  busySessionCount: number;
  at: string;
}

export const hasErrorFields = (cause: unknown): cause is { name?: unknown; code?: unknown; message?: unknown } => cause != null;

export const optionalErrorFields = <Cause>(cause: Cause) => hasErrorFields(cause) ? cause : undefined;

export const HEALTH_FAILURE_DETAIL_MAX_LENGTH = 256;

export const getBoundedTextTail = (value: string | null | undefined, maxBytes: number) => {
  const buffer = Buffer.from(String(value ?? ''));
  if (buffer.byteLength <= maxBytes) return buffer.toString();
  return buffer.subarray(buffer.byteLength - maxBytes).toString();
};

export const sanitizeDiagnosticText = (value: string | null | undefined) => String(value ?? '')
  .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
  .replace(/\b(Bearer)\s+[^\s,;]+/gi, '$1 [redacted]')
  .replace(
    /(^|[\s,{[])((?:"|')?[a-z0-9_.-]{0,80}authorization[a-z0-9_.-]{0,80}(?:"|')?\s*[:=]\s*(?:"|')?(?:basic|bearer|token)\s+)[^\s,;"']+/gim,
    '$1$2[redacted]',
  )
  .replace(/([?&][^=&#\s]*(?:token|api[_-]?key|password|secret|authorization|credential|private[_-]?key)[^=&#\s]*=)[^&#\s]+/gi, '$1[redacted]')
  .replace(
    /(^|[\s,{[])((?:"|')?[a-z0-9_.-]{0,80}(?:token|api[_-]?key|password|secret|authorization|credential|private[_-]?key)[a-z0-9_.-]{0,80}(?:"|')?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gim,
    '$1$2[redacted]',
  );

const getHealthFailureDetail = (cause: unknown) => {
  const name = String(optionalErrorFields(cause)?.name || 'Error');
  const message = String(optionalErrorFields(cause)?.message || cause || 'Unknown error');
  return sanitizeDiagnosticText(`${name}: ${message}`).slice(0, HEALTH_FAILURE_DETAIL_MAX_LENGTH);
};

export const classifyHealthProbeError = (cause: unknown) => {
  const name = String(optionalErrorFields(cause)?.name || '');
  const code = String(optionalErrorFields(cause)?.code || '').toUpperCase();
  const message = String(optionalErrorFields(cause)?.message || cause || '');
  const normalizedMessage = message.toLowerCase();

  if (
    name === 'AbortError'
    || name === 'TimeoutError'
    || normalizedMessage.includes('the operation was aborted')
    || normalizedMessage.includes('abortsignal.timeout')
  ) {
    return { class: 'timeout', detail: getHealthFailureDetail(cause) };
  }
  if (code === 'ECONNREFUSED' || normalizedMessage.includes('econnrefused')) {
    return { class: 'connection_refused', detail: getHealthFailureDetail(cause) };
  }
  if (
    code === 'ECONNRESET'
    || normalizedMessage.includes('econnreset')
    || normalizedMessage.includes('socket hang up')
  ) {
    return { class: 'connection_reset', detail: getHealthFailureDetail(cause) };
  }
  return { class: 'error', detail: getHealthFailureDetail(cause) };
};
