import React from 'react';
import { create } from 'zustand';
import { useChatActionUnavailable } from '@/components/connection/connectionRecovery';
import { Icon } from '@/components/icon/Icon';
import { GuestIconMask } from '@/components/layout/GuestRailIcon';
import { Button } from '@/components/ui/button';
import { useLiveToolNotices } from '@/hooks/useLiveToolNotices';
import { isGuestActive } from '@/lib/guests/capabilities';
import { guestPackageIconSrc, resolveGuestIconName } from '@/lib/guests/icon';
import { machineGuestLabel, machineIconSrc, useNoticeGuests, type MachineGuest } from '@/lib/guests/machine-store';
import { useGuestIconSource } from '@/lib/guests/useGuestIconSource';
import { useI18n } from '@/lib/i18n';
import { nodeIdOfLocation, upstreamKeyOf } from '@/lib/locations/location';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';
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

export function ToolNoticeDock({ sessionId, directory, runtimeKey }: Props) {
    const status = useSessionStatus(sessionId, directory)?.type;
    const offline = useChatActionUnavailable();
    if (offline || (status !== 'busy' && status !== 'retry')) return null;
    return <SessionNotices sessionId={sessionId} directory={directory} runtimeKey={runtimeKey} />;
}

function SessionNotices({ sessionId, directory, runtimeKey }: Props) {
    const listing = useGlobalSessionsStore((state) => directory ? detachedChildDirectory(sessionId, directory, state.entityById) ?? directory : undefined);
    const guests = useNoticeGuests(nodeIdOfLocation(listing)).filter((guest) => isGuestActive(guest) && guest.tools?.some((rule) => !rule.match.endsWith('*')));
    if (!guests.length) return null;
    const sources = guests.filter((guest) => guest.tools?.some((rule) => rule.liveNotices && !rule.match.endsWith('*'))).map((guest) => guest.id);
    const key = JSON.stringify([runtimeKey, directory, listing, sessionId, sources]);
    return <ActiveNotices key={key} sessionId={sessionId} directory={directory} listing={listing} runtimeKey={runtimeKey} guests={guests} sources={sources.join(',')} />;
}

function ActiveNotices({ sessionId, directory, listing, runtimeKey, guests, sources }: Props & { listing: string | undefined; guests: MachineGuest[]; sources: string }) {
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
        if (!guest?.tools?.some((rule) => rule.match === part.tool)) continue;
        const key = JSON.stringify([runtimeKey, upstreamKeyOf(listing), sessionId, part.messageID, part.callID, guestId, id]);
        if (!dismissed.has(key)) notices.push({ key, guest, text, hint });
    }
    for (const guest of guests) {
        for (const { id, tool, text, hint } of live[guest.id] ?? []) {
            if (!guest.tools?.some((rule) => rule.liveNotices && rule.match === tool)) continue;
            const key = JSON.stringify([runtimeKey, upstreamKeyOf(listing), sessionId, guest.id, id]);
            if (!dismissed.has(key)) notices.push({ key, guest, text, hint });
        }
    }
    return notices.length ? <NoticePanel key={notices[0].key} notices={notices} nodeId={nodeIdOfLocation(listing)} /> : null;
}

type Notice = { key: string; guest: MachineGuest; text: string; hint?: string };

function NoticePanel({ notices, nodeId }: { notices: Notice[]; nodeId: string | null }) {
    const { t } = useI18n();
    const bodyRef = React.useRef<HTMLDivElement>(null);
    const maxHeight = useMobileAutocompleteMaxHeight(bodyRef, true, 256, 96);
    const [{ guest, text, hint, key }] = notices;
    const label = nodeId ? machineGuestLabel(nodeId, guest.id) : guest.name;
    const src = nodeId ? machineIconSrc(guest, guest.icon) : guestPackageIconSrc(guest.id, guest.icon, getRuntimeUrlResolver().authenticatedAsset);
    const mask = useGuestIconSource(src ?? '');
    return (
        <ComposerFloatingPanel
            role="region"
            ariaLabel={label}
            maxHeight={maxHeight ?? 256}
            header={<div className="-mx-2 flex min-w-0 flex-1 items-center">
                <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                    {mask ? <GuestIconMask src={mask} className="ms-2 size-4 shrink-0 text-primary" /> : <Icon name={resolveGuestIconName(guest.icon)} className="ms-2 size-4 shrink-0 text-primary" />}
                    <span dir="auto" className="typography-ui-label min-w-0 flex-1 truncate oc-ui-start-align text-foreground">{label}</span>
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
