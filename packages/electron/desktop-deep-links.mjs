export const readDeepLinkQueryParam = (raw, name) => {
  if (typeof raw !== 'string') return null;
  try {
    const value = new URL(raw).searchParams.get(name);
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
};

export const extensionInstallUrl = (link) => {
  if (link.value !== 'install') return null;
  const value = readDeepLinkQueryParam(link.raw, 'url');
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
};

export const createDesktopDeepLinkQueue = ({ isReady, dispatch, onError }) => {
  const pending = [];
  const extensionInstalls = [];
  let flushing = false;
  const flush = async () => {
    if (flushing) return;
    flushing = true;
    try {
      while (pending.length > 0) {
        let skipped = 0;
        while (skipped < pending.length && pending[skipped].type === 'session' && !isReady(pending[skipped])) skipped += 1;
        if (skipped === pending.length || !isReady(pending[skipped])) break;
        const [link] = pending.splice(skipped, 1);
        try {
          await dispatch(link, () => {
            pending.splice(0, skipped);
            skipped = 0;
          });
        } catch (error) {
          onError(error);
        }
      }
    } finally {
      flushing = false;
    }
  };
  return {
    enqueue(link) {
      if (link.type === 'extensions') {
        if (isReady({ type: 'session' })) dispatch(link);
        else extensionInstalls.push(link);
        return;
      }
      pending.push(link);
      void flush();
    },
    flush() {
      const draining = flush();
      if (extensionInstalls.length && isReady({ type: 'session' })) {
        for (const link of extensionInstalls.splice(0)) dispatch(link);
      }
      return draining;
    },
    takeExtensionInstalls: () => extensionInstalls.splice(0).map(extensionInstallUrl).filter(Boolean),
  };
};

export const createDesktopHostActionQueue = () => {
  let nextId = 0;
  const pending = [];
  const claimed = new Map();
  return {
    enqueue(action) {
      return new Promise((resolve) => pending.push({ action: { ...action, id: ++nextId }, resolve }));
    },
    take(owner) {
      return pending.splice(0).map((entry) => {
        claimed.set(entry.action.id, { owner, resolve: entry.resolve });
        return entry.action;
      });
    },
    complete(owner, id, committed) {
      const entry = claimed.get(id);
      if (!entry || entry.owner !== owner) return false;
      claimed.delete(id);
      entry.resolve(committed === true);
      return true;
    },
    cancelOwner(owner) {
      for (const [id, entry] of claimed) {
        if (entry.owner !== owner) continue;
        claimed.delete(id);
        entry.resolve(false);
      }
    },
  };
};
