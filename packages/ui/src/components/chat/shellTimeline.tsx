import React from 'react';
import { ShellTimelineContext, useColumnShellTimeline } from '@/hooks/useShellTimeline';

export function ShellTimelineProvider({ sessionId, reveal, children }: {
    sessionId: string | null;
    reveal: (messageId: string) => void;
    children: React.ReactNode;
}) {
    const timeline = useColumnShellTimeline(sessionId, reveal);
    return <ShellTimelineContext.Provider value={timeline}>{children}</ShellTimelineContext.Provider>;
}

export function ShellCountSlot() {
    const timeline = React.useContext(ShellTimelineContext);
    return timeline.sessionId ? <span className="contents" ref={timeline.attach} /> : null;
}
