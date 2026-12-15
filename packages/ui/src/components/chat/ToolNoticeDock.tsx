import React from 'react';
import { create } from 'zustand';
import { useChatActionUnavailable } from '@/components/connection/connectionRecovery';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useLiveToolNotices } from '@/hooks/useLiveToolNotices';
import { isGuestActive } from '@/lib/guests/capabilities';
import { resolveGuestIconName } from '@/lib/guests/icon';
import { useGuestsStore } from '@/lib/guests/store';
import type { InstalledGuest } from '@/lib/guests/types';
import { useI18n } from '@/lib/i18n';
import { upstreamKeyOf } from '@/lib/locations/location';
import { noticeSchema } from '@/lib/opencode/tool-notices';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { getSafeSessionStorage } from '@/stores/utils/safeStorage';
import { detachedChildDirectory } from '@/sync/detached-child';
import { useSessionMessagesSelector, useSessionStatus } from '@/sync/sync-context';
import { ComposerFloatingPanel } from './composer/ui/ComposerFloatingPanel';
import { useMobileAutocompleteMaxHeight } from './useMobileAutocompleteMaxHeight';

type Props = { sessionId: string; directory?: string; runtimeKey: string };

const storageKey = 'openchamber.dismissedToolNotices';
function takeDismissals() {
    const storage = getSafeSessionStorage();
    const saved = storage.getItem(storageKey);
    if (saved) storage.removeItem(storageKey);
    return new Set(saved?.split('\n'));
}

const useDismissals = create(() => ({ keys: takeDismissals() }));
globalThis.window?.addEventListener('pagehide', () => {
    const { keys } = useDismissals.getState();
    if (keys.size) getSafeSessionStorage().setItem(storageKey, [...keys].join('\n'));
});
globalThis.window?.addEventListener('pageshow', (event) => {
    if (event.persisted) useDismissals.setState({ keys: takeDismissals() });
});

function dismiss(key: string) {
    useDismissals.setState(({ keys }) => ({ keys: new Set(keys).add(key) }));
}

export function ToolNoticeDock(props: Props) {
    const enabled = useGuestsStore((state) => state.guests.some((guest) => guest.tools?.length && isGuestActive(guest)));
    return enabled ? <SessionNotices {...props} /> : null;
}

function SessionNotices({ sessionId, directory, runtimeKey }: Props) {
    const status = useSessionStatus(sessionId, directory)?.type;
    const offline = useChatActionUnavailable();
    const guests = useGuestsStore((state) => state.guests);
    const listing = useGlobalSessionsStore((state) => directory ? detachedChildDirectory(sessionId, directory, state.entityById) ?? directory : undefined);
    if (offline || (status !== 'busy' && status !== 'retry')) return null;
    const sources = guests.filter((guest) => isGuestActive(guest) && guest.tools?.some((rule) => rule.liveNotices && !rule.match.endsWith('*'))).map((guest) => guest.id);
    const key = JSON.stringify([runtimeKey, directory, listing, sessionId, sources]);
    return <ActiveNotices key={key} sessionId={sessionId} directory={directory} listing={listing} runtimeKey={runtimeKey} guests={guests} sources={sources.join(',')} />;
}

function ActiveNotices({ sessionId, directory, listing, runtimeKey, guests, sources }: Props & { listing: string | undefined; guests: InstalledGuest[]; sources: string }) {
    const dismissed = useDismissals((state) => state.keys);
    const live = useLiveToolNotices(sessionId, listing, runtimeKey, sources);
    const parts = useSessionMessagesSelector(sessionId, directory, (messages, state) => {
        for (let i = messages.length - 1; i >= 0; i--) {
            const message = messages[i];
            if (message.role !== 'assistant') continue;
            if (message.time.completed) return;
            const current = state.part[message.id];
            return current?.some((part) => part.type === 'tool' && part.state.status === 'running' && part.state.metadata?.openchamberNotice) ? current : undefined;
        }
    }, Object.is, true);

    const notices: Notice[] = [];
    for (const part of parts ?? []) {
        if (part.type !== 'tool' || part.executed || part.state.status !== 'running') continue;
        const raw = part.state.metadata?.openchamberNotice;
        if (!raw) continue;
        const notice = noticeSchema.safeParse(raw);
        if (!notice.success) continue;
        const { guestId, id, text, hint } = notice.data;
        const guest = guests.find((item) => item.id === guestId);
        if (!guest || !isGuestActive(guest) || !guest.tools?.some((rule) => rule.match === part.tool)) continue;
        const key = JSON.stringify([runtimeKey, sessionId, part.messageID, part.callID, guestId, id]);
        if (!dismissed.has(key)) notices.push({ key, guest, text, hint });
    }
    for (const guest of guests) {
        for (const { id, tool, text, hint } of live[guest.id] ?? []) {
            if (!guest.tools?.some((rule) => rule.liveNotices && rule.match === tool)) continue;
            const key = JSON.stringify([runtimeKey, upstreamKeyOf(listing), sessionId, guest.id, id]);
            if (!dismissed.has(key)) notices.push({ key, guest, text, hint });
        }
    }
    return notices.length ? <NoticePanel key={notices[0].key} notices={notices} /> : null;
}

type Notice = { key: string; guest: { name: string; icon: string }; text: string; hint?: string };

function NoticePanel({ notices }: { notices: Notice[] }) {
    const { t } = useI18n();
    const bodyRef = React.useRef<HTMLDivElement>(null);
    const maxHeight = useMobileAutocompleteMaxHeight(bodyRef, true, 256, 96, true);
    const [{ guest, text, hint, key }] = notices;
    return (
        <ComposerFloatingPanel
            role="region"
            ariaLabel={guest.name}
            maxHeight={maxHeight ?? 256}
            header={<div className="-mx-2 flex min-w-0 flex-1 items-center">
                <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                    <Icon name={resolveGuestIconName(guest.icon)} className="ms-2 size-4 shrink-0 text-primary" />
                    <span dir="auto" className="typography-ui-label min-w-0 flex-1 truncate oc-ui-start-align text-foreground">{guest.name}</span>
                    {notices.length > 1 && <span className="typography-micro me-2 truncate text-muted-foreground">{t('chat.formDock.waiting', { count: String(notices.length - 1) })}</span>}
                </div>
                <Button type="button" variant="ghost" size="icon" className="size-9 shrink-0" aria-label={t('dialog.common.actions.close')} onClick={() => dismiss(key)}>
                    <Icon name="close" className="size-4" />
                </Button>
            </div>}
        >
            <div ref={bodyRef} role="status" className="min-h-0 overflow-y-auto overscroll-contain px-3 pb-3 [overflow-wrap:anywhere]">
                <div dir="auto" className="typography-ui-label oc-ui-start-align text-foreground">{text}</div>
                {hint && <div dir="auto" className="typography-meta mt-1 oc-ui-start-align text-muted-foreground">{hint}</div>}
            </div>
        </ComposerFloatingPanel>
    );
}
