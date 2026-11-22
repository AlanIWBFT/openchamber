import React from 'react';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { archiveUndoToastOptions, collectSessionSubtreeIds, deleteSessionsAfterUndo } from '@/components/session/sidebar/sessions/sessionSubtreeActions';
import { useI18n } from '@/lib/i18n';
import { toast } from '@/components/ui';

export function useHeaderSessionRetention() {
  const { t } = useI18n();
  const archiveSessions = useSessionUIStore((state) => state.archiveSessions);
  const deleteSessions = useSessionUIStore((state) => state.deleteSessions);
  const [pendingHeaderRetentionAction, setPendingHeaderRetentionAction] = React.useState<{ action: 'archive' | 'delete'; sessionId: string } | null>(null);
  const pendingRetentionSessionTitle = useGlobalSessionsStore((state) => (pendingHeaderRetentionAction
    ? state.entityById.get(pendingHeaderRetentionAction.sessionId)?.title?.trim() || null
    : null)) ?? t('sessions.sidebar.session.untitled');
  const runHeaderRetentionAction = React.useCallback(async (action: 'archive' | 'delete', sessionId: string) => {
    const ids = [sessionId, ...collectSessionSubtreeIds(sessionId, [], action === 'delete')];
    const reopenId = useSessionUIStore.getState().currentSessionId === sessionId ? sessionId : null;
    if (action === 'delete') {
      const result = await deleteSessionsAfterUndo({ ids, message: t('sessions.sidebar.session.delete.success'), remove: deleteSessions }, t);
      if (result && result.failedIds.length > 0) toast.error(t('sessions.sidebar.session.delete.error'));
      return;
    }
    const { archivedIds, failedIds } = await archiveSessions(ids);
    if (failedIds.length > 0) {
      toast.error(t('sessions.sidebar.session.archive.error'));
      return;
    }
    toast.success(t('sessions.sidebar.session.archive.success'), archiveUndoToastOptions(archivedIds, reopenId, t));
  }, [archiveSessions, deleteSessions, t]);

  const requestHeaderRetentionAction = React.useCallback((action: 'archive' | 'delete', sessionId: string) => {
    const settings = useUIStore.getState();
    const showConfirmation = action === 'delete' ? settings.showDeletionDialog : settings.showArchiveDialog;
    if (!showConfirmation) {
      void runHeaderRetentionAction(action, sessionId);
      return;
    }
    setPendingHeaderRetentionAction({ action, sessionId });
  }, [runHeaderRetentionAction]);

  const confirmHeaderRetentionAction = React.useCallback(async () => {
    if (!pendingHeaderRetentionAction) return;
    const { action, sessionId } = pendingHeaderRetentionAction;
    setPendingHeaderRetentionAction(null);
    await runHeaderRetentionAction(action, sessionId);
  }, [pendingHeaderRetentionAction, runHeaderRetentionAction]);
  return { pendingHeaderRetentionAction, setPendingHeaderRetentionAction, pendingRetentionSessionTitle, requestHeaderRetentionAction, confirmHeaderRetentionAction };
}
