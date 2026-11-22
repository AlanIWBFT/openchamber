import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { LocalMonoFont } from '@/lib/fontOptions';
import { useI18n } from '@/lib/i18n';
import { useRuntimeAPIs } from './useRuntimeAPIs';

export function useSystemMonospaceFonts(open: boolean) {
    const { localFonts } = useRuntimeAPIs();
    const { t } = useI18n();
    const [fonts, setFonts] = useState<LocalMonoFont[]>([]);
    useEffect(() => {
        if (!open || !localFonts) return;
        let active = true;
        void localFonts.listMonospace().then((result) => {
            if (active) setFonts(result);
        }).catch(() => {
            if (active) toast.error(t('settings.openchamber.visual.fontDiscoveryFailed'));
        });
        return () => { active = false; };
    }, [open, localFonts, t]);
    return fonts;
}
