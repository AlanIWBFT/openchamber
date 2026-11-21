import { useI18n } from '@/lib/i18n';

export function ContainerUpdateNotice({ version }: { version: string }) {
  const { t } = useI18n();
  return (
    <div className="space-y-2 typography-meta">
      <p className="text-muted-foreground">{t('updateDialog.containerInstall', { version })}</p>
    </div>
  );
}
