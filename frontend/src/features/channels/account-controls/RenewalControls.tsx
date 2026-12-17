import { useTranslation } from 'react-i18next'
import { OptionalSection } from '@/components/ui/optional-section'
import { Input, Label } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import type { ControlDraft } from './use-control-draft'

export function RenewalControls({ draft, refreshable }: { draft: ControlDraft; refreshable: boolean }) {
  const { t } = useTranslation()
  const { policy, numbers, refreshValid, changeNumber, setRenewal } = draft
  const managed = policy.refresh_mode === 'managed'
  const summary = !refreshable ? t('admin:channelTokenOnlySummary') : !managed ? t('admin:channelRefreshOff')
    : [t('admin:channelRefreshOn'), refreshValid && t('admin:channelRefreshMarginSummary', { seconds: numbers.refresh_margin_secs })].filter(Boolean).join(' · ')
  return (
    <OptionalSection id="channel-authorization-options" title={t('admin:channelAuthorizationTitle')} summary={summary}
      error={!refreshValid ? t('admin:channelControlNumberInvalid') : undefined}>
      {refreshable ? <>
        <Switch label={t('admin:channelRefreshEnabled')} checked={policy.refresh_mode === 'managed'}
          description={t(policy.refresh_mode === 'external' ? 'admin:channelRefreshExternalHint' : 'admin:channelRefreshManagedHint')}
          onChange={setRenewal} />
        {managed && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Label htmlFor="channel-refresh-margin">{t('admin:channelRefreshMargin')}</Label>
            <Input id="channel-refresh-margin" className="w-28 max-md:h-11" inputMode="numeric" value={numbers.refresh_margin_secs}
              aria-invalid={!refreshValid} aria-describedby="channel-refresh-range" onChange={e => changeNumber('refresh_margin_secs', e.target.value, 120, 3600)} />
            <span id="channel-refresh-range" className="text-xs text-muted-foreground">{t('admin:channelControlNumberRange', { min: 120, max: 3600 })}</span>
          </div>
        )}
      </> : <p className="text-xs leading-5 text-muted-foreground">{t('admin:channelRefreshTokenOnlyHint')}</p>}
    </OptionalSection>
  )
}
