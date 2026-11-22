import React from 'react';
import { isDesktopShell, invokeDesktop, openSessionInOwningHostWindow, takePendingDesktopSessionLinks } from '@/lib/desktop';
import { openSession, openSessionLink } from '@/lib/router/openSessionFromRoute';

export function useDesktopSessionLinks() {
  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; directory?: string; messageId?: string; runtimeKey?: string; requireKnownSession?: boolean }>).detail;
      const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId.trim() : '';
      if (!sessionId) return;
      const directory = typeof detail?.directory === 'string' && detail.directory.trim().length > 0
        ? detail.directory.trim()
        : null;
      const messageId = typeof detail?.messageId === 'string' ? detail.messageId.trim() || null : null;
      if (openSessionInOwningHostWindow(sessionId, String(detail?.runtimeKey ?? '').trim(), messageId)) return;
      void openSession(sessionId, { directory, messageId, requireKnownSession: detail?.requireKnownSession === true });
    };

    window.addEventListener('openchamber:open-session', handler as EventListener);
    void takePendingDesktopSessionLinks().then((links) => {
      for (const link of links) {
        if (openSessionInOwningHostWindow(link.sessionId, link.runtimeKey, link.messageId)) continue;
        if (link.requireKnownSession) void openSession(link.sessionId, { messageId: link.messageId, requireKnownSession: true });
        else void openSessionLink(link.sessionId, link.messageId);
      }
    });
    return () => {
      window.removeEventListener('openchamber:open-session', handler as EventListener);
      if (isDesktopShell() && window.parent === window) {
        void invokeDesktop('desktop_navigation_ready', { ready: false }).catch((error) => {
          console.warn('[desktop] Failed to report navigation readiness:', error);
        });
      }
    };
  }, []);
}
