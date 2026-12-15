import { useEffect, useState } from 'react';
import type { LiveToolNotice } from '@/lib/opencode/tool-notices';
import { observeToolNotices } from '@/sync/live-tool-notices';

export function useLiveToolNotices(sessionID: string, directory: string | undefined, runtimeKey: string, sources: string) {
    const [live, setLive] = useState<Record<string, LiveToolNotice[]>>({});
    useEffect(() => {
        if (!directory || !sources) return;
        const dispose = sources.split(',').map((guestId) => observeToolNotices(
            { sessionID, directory, runtimeKey, guestId },
            (notices) => setLive((current) => ({ ...current, [guestId]: notices })),
        ));
        return () => dispose.forEach((stop) => stop());
    }, [sessionID, directory, runtimeKey, sources]);
    return live;
}
