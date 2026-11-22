import React from 'react';
import type { MobileControlsPanel } from './mobileControlsUtils';

export function useMobileControlsPanel(mobilePanel: MobileControlsPanel | undefined, onMobilePanelChange?: (panel: MobileControlsPanel) => void) {
    const [localMobilePanel, setLocalMobilePanel] = React.useState<MobileControlsPanel>(null);
    const usingExternalMobilePanel = mobilePanel !== undefined && typeof onMobilePanelChange === 'function';
    const activeMobilePanel = usingExternalMobilePanel ? mobilePanel : localMobilePanel;
    const setActiveMobilePanel = usingExternalMobilePanel ? onMobilePanelChange : setLocalMobilePanel;
    const [mobileModelQuery, setMobileModelQuery] = React.useState('');
    const closeMobilePanel = React.useCallback(() => setActiveMobilePanel(null), [setActiveMobilePanel]);
    React.useEffect(() => {
        if (activeMobilePanel !== 'model') {
            setMobileModelQuery('');
        }
    }, [activeMobilePanel]);
    return { activeMobilePanel, setActiveMobilePanel, mobileModelQuery, setMobileModelQuery, closeMobilePanel };
}
