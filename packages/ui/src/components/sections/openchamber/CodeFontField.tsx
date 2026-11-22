import React from 'react';
import { toast } from 'sonner';
import { useUIStore } from '@/stores/useUIStore';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Icon } from "@/components/icon/Icon";
import { getCodeFontOptions, literalFontFamily, isMonoFontOption, CUSTOM_FONT_ID, DEFAULT_MONO_FONT, type LocalMonoFont } from '@/lib/fontOptions';
import { useI18n } from '@/lib/i18n';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useFontPreferences } from '@/hooks/useFontPreferences';
import { SettingsStackedField, SETTINGS_SELECT_TRIGGER_CLASS, SETTINGS_ICON_BUTTON_CLASS } from '@/components/sections/shared/SettingsSection';

export function CodeFontField({ webFontsBlocked }: { webFontsBlocked: boolean }) {
    const { t } = useI18n();
    const { localFonts } = useRuntimeAPIs();
    const { monoFont } = useFontPreferences();
    const setMonoFont = useUIStore(state => state.setMonoFont);
    const customMonoFont = useUIStore(state => state.customMonoFont);
    const setCustomMonoFont = useUIStore(state => state.setCustomMonoFont);
    const [fontPickerOpen, setFontPickerOpen] = React.useState(false);
    const [systemFonts, setSystemFonts] = React.useState<LocalMonoFont[]>([]);
    React.useEffect(() => {
        if (!fontPickerOpen || !localFonts) return;
        let active = true;
        void localFonts.listMonospace().then((fonts) => {
            if (active) setSystemFonts(fonts);
        }).catch(() => {
            if (active) toast.error(t('settings.openchamber.visual.fontDiscoveryFailed'));
        });
        return () => { active = false; };
    }, [fontPickerOpen, localFonts, t]);
    const codeFontOptions = React.useMemo(() => getCodeFontOptions(systemFonts, customMonoFont), [systemFonts, customMonoFont]);
    const selectedCodeFont = monoFont === CUSTOM_FONT_ID ? codeFontOptions.find((option) => option.family && literalFontFamily(option.family) === customMonoFont) : codeFontOptions.find((option) => option.id === monoFont);
    return (
        <SettingsStackedField
            label={t('settings.openchamber.visual.field.codeFont')}
            description={monoFont === CUSTOM_FONT_ID ? t('settings.openchamber.visual.field.customFontHint') : undefined}
            descriptionPlacement="after"
            controlClassName="w-full flex-wrap"
        >
            <Select value={selectedCodeFont?.id ?? monoFont} onOpenChange={setFontPickerOpen} onValueChange={(value) => {
                const option = codeFontOptions.find((entry) => entry.id === value);
                if (option?.family) {
                    setCustomMonoFont(literalFontFamily(option.family));
                    setMonoFont(CUSTOM_FONT_ID);
                } else if (isMonoFontOption(value)) setMonoFont(value);
            }}>
                <SelectTrigger aria-label={t('settings.openchamber.visual.field.selectCodeFontAria')} className={SETTINGS_SELECT_TRIGGER_CLASS}>
                    <SelectValue>{selectedCodeFont?.label ?? (monoFont === CUSTOM_FONT_ID && customMonoFont ? customMonoFont : t('settings.openchamber.visual.field.customFont'))}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                    {codeFontOptions.map((option) => (
                        <SelectItem key={option.id} value={option.id} disabled={webFontsBlocked && Boolean(option.source)}>
                            <span style={{ fontFamily: option.stack }}>{option.label}</span>
                        </SelectItem>
                    ))}
                    <SelectItem value={CUSTOM_FONT_ID}>{t('settings.openchamber.visual.field.customFont')}</SelectItem>
                </SelectContent>
            </Select>
            <Button size="sm"
                type="button"
                variant="ghost"
                onClick={() => setMonoFont(DEFAULT_MONO_FONT)}
                disabled={monoFont === DEFAULT_MONO_FONT}
                className={SETTINGS_ICON_BUTTON_CLASS}
                aria-label={t('settings.openchamber.visual.actions.resetCodeFontAria')}
                title={t('settings.common.actions.reset')}
            >
                <Icon name="restart" className="h-3.5 w-3.5" />
            </Button>
            {monoFont === CUSTOM_FONT_ID ? (
                <Input
                    value={customMonoFont}
                    onChange={(event) => setCustomMonoFont(event.target.value)}
                    placeholder={t('settings.openchamber.visual.field.customFontPlaceholder')}
                    aria-label={t('settings.openchamber.visual.field.customFontAria')}
                    spellCheck={false}
                    autoComplete="off"
                    className="h-8 basis-full rounded-md px-3"
                />
            ) : null}
        </SettingsStackedField>
    );
}
