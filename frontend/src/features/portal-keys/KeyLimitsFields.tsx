import { useTranslation } from 'react-i18next'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { TagInput } from '@/components/ui/tag-input'
import { Button } from '@/components/ui/button'
import { useCatalog } from '@/features/public-pricing/use-catalog'
import { describeError } from '@/lib/i18n'
import { formatMoney } from '@/lib/money'

export interface KeyLimitsDraft { expires: string; quota: string; models: string[] }
export const emptyKeyLimits = (): KeyLimitsDraft => ({ expires: '', quota: '', models: [] })

export function keyQuotaText(micro: number | null | undefined): string {
  if (micro == null) return ''
  const fraction = String(micro % 1_000_000).padStart(6, '0').replace(/0+$/, '')
  return String(Math.trunc(micro / 1_000_000)) + (fraction ? `.${fraction}` : '')
}

// Exact decimal parsing: do not round an invalid financial limit to zero/unlimited.
export function keyQuotaMicro(text: string): number | null | undefined {
  if (text.trim() === '') return null
  const parts = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim())
  if (!parts) return undefined
  const micro = Number(parts[1] + (parts[2] ?? '').padEnd(6, '0'))
  return Number.isSafeInteger(micro) && micro > 0 ? micro : undefined
}

export function keyLimitsError(draft: KeyLimitsDraft): string | null {
  if (keyQuotaMicro(draft.quota) === undefined) return 'portal:keyQuotaInvalid'
  if (draft.expires && (!Number.isFinite(Date.parse(draft.expires)) || Date.parse(draft.expires) <= Date.now())) return 'portal:keyExpiresInvalid'
  return null
}

export function KeyQuotaField({ value, onChange, supported, used }: {
  value: string; onChange: (quota: string) => void; supported: boolean; used?: number
}) {
  const { t, i18n } = useTranslation()
  const cap = keyQuotaMicro(value)
  return <div className="min-w-0 space-y-2">
    <Field label={t('portal:keyQuota')} htmlFor="key-quota" hint={t(supported ? 'portal:keyQuotaHint' : 'portal:keyLimitsUpgrade')}>
      <Input id="key-quota" className="max-md:h-11" inputMode="decimal" disabled={!supported} value={value} placeholder={t('portal:keyUnlimited')} onChange={e => onChange(e.target.value)} />
    </Field>
    {supported && used !== undefined && <div role="status" className="space-y-1 rounded-lg bg-muted/50 px-3 py-2 text-xs leading-5 tabular-nums">
      <p>{t('portal:keyQuotaUsed', { amount: formatMoney(used, i18n.language) })}</p>
      {cap === null ? <p>{t('portal:keyQuotaRemoved')}</p> : cap !== undefined && <>
        <p className="font-medium text-primary-ink">{t('portal:keyQuotaPreview', { amount: formatMoney(Math.max(0, cap - used), i18n.language) })}</p>
        {cap <= used && <p className="font-medium text-warning-ink">{t('portal:keyQuotaExhausted')}</p>}
      </>}
    </div>}
  </div>
}

export function KeyLimitsFields({ value, onChange, group, quotaSupported, used, groupPicker }: {
  value: KeyLimitsDraft; onChange: (value: KeyLimitsDraft) => void; group: string; quotaSupported: boolean; used?: number; groupPicker?: React.ReactNode
}) {
  const { t } = useTranslation()
  const catalog = useCatalog()
  const suggestions = (catalog.data?.models ?? []).filter((m) => group ? m.groups.includes(group) : m.groups.length > 0).map((m) => ({ value: m.model, label: m.display_name ?? undefined }))
  return <>
    {used === undefined && groupPicker}
    <div className="grid items-start gap-4 sm:grid-cols-2">
      <KeyQuotaField value={value.quota} onChange={quota => onChange({ ...value, quota })} supported={quotaSupported} used={used} />
      <Field label={t('portal:keyExpires')} htmlFor="key-expires" hint={t('portal:keyExpiresHint', { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}>
        <Input id="key-expires" type="datetime-local" step={1} value={value.expires} onChange={(e) => onChange({ ...value, expires: e.target.value })} />
        {value.expires && <Button variant="ghost" size="sm" className="self-start" onClick={() => onChange({ ...value, expires: '' })}>{t('portal:keyNoExpiry')}</Button>}
      </Field>
    </div>
    {used !== undefined && groupPicker}
    <Field label={t('portal:keyModels')} htmlFor="key-models" hint={t('portal:keyModelsHint')}>
      <TagInput id="key-models" value={value.models} onChange={(models) => onChange({ ...value, models })} suggestions={suggestions} placeholder={t('portal:keyModelsPlaceholder')} />
      {catalog.isError && <p className="text-xs text-destructive-ink">{describeError(catalog.error)} <button type="button" className="underline" onClick={() => void catalog.refetch()}>{t('common:retry')}</button></p>}
    </Field>
  </>
}
