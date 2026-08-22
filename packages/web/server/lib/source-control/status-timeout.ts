const STATUS_RESOLVE_TIMEOUT_MS = 12_000;

export const withStatusTimeout = async <Value>(task: (signal: AbortSignal) => Promise<Value>, label: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const promise = Promise.resolve().then(() => task(controller.signal));
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`${label} timed out after ${STATUS_RESOLVE_TIMEOUT_MS}ms`), { code: 'ETIMEDOUT' });
      controller.abort(error);
      reject(error);
    }, STATUS_RESOLVE_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};
