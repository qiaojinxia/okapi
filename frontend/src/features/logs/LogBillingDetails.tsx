import { Receipt } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { DetailSection } from './detail-ui'
import { formatRatio, formatUnitPrice } from '@/lib/money'
import { billingLines } from './types'
import type { LogRow } from './types'

export function LogBillingDetails({ row, status }: {
  row: Pick<LogRow, 'usage' | 'usage_details_recorded' | 'pricing_snapshot' | 'endpoint'>; status?: number | null
}) {
  const { t, i18n } = useTranslation(), locale = i18n.language
  const s = row.pricing_snapshot, lines = billingLines(row)
  const characters = (row.usage.input_unit ?? s?.input_unit) === 'characters'
  const audioDuration = row.endpoint?.startsWith('/v1/audio/') === true
  const value = (n: number | null | undefined) => n == null ? '—' : n.toLocaleString(locale)
  return (
      <DetailSection icon={Receipt} title={t('logs:billingDetails')}>
        {status === 30 && <p className="text-xs text-muted-foreground">{t('logs:refundedHint')}</p>}
        {lines.length > 0 && <>
          <div className="overflow-x-auto rounded-lg border border-border/70">
            <table className="w-full text-[13px] leading-5 tabular-nums" aria-label={t('logs:billingLines')}>
              <thead className="bg-muted/60 text-xs text-muted-foreground"><tr>{['segment', 'quantity', characters ? 'characterPriceUnit' : 'snapshotUnit', 'referenceAmount'].map((key, i) => <th key={key} className={`px-3 py-2 font-medium ${i ? 'text-right' : 'text-left'}`}>{t(`logs:${key}`)}</th>)}</tr></thead>
              <tbody className="divide-y divide-border/60">{lines.map((line) => <tr key={line.name}>
                <td className="whitespace-nowrap px-3 py-2.5">{t(`logs:${line.name}`)}</td>
                <td className="px-3 py-2.5 text-right">{value(line.quantity)}</td>
                <td className="px-3 py-2.5 text-right">{formatUnitPrice(line.unitMicro, locale)}</td>
                <td className="px-3 py-2.5 text-right">{formatUnitPrice(line.amountMicro, locale)}</td>
              </tr>)}</tbody>
            </table>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">{t('logs:referenceHint')}</p>
        </>}
        {s ? <>
          {s.mode === 'per_call' && <p>{t('logs:perCallHint', { price: s.per_call_price_usd ?? '—', n: audioDuration ? 1 : s.media_units ?? 1 })}</p>}
          {s.media_units != null && <p>{t(audioDuration ? 'logs:audioDuration' : row.endpoint === '/v1/videos' ? 'logs:billedVideoSeconds' : 'logs:mediaQuantity')} · {s.media_units.toLocaleString(locale)}{audioDuration || row.endpoint === '/v1/videos' ? ' s' : ''}</p>}
          <div className="space-y-2.5 rounded-lg bg-muted/35 p-3">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs tabular-nums sm:grid-cols-3">
              <div className="min-w-0">
                <dt className="text-[11px] text-muted-foreground">{t('logs:mode')}</dt>{' '}
                <dd className="mt-0.5 font-medium text-foreground">{t(`logs:mode_${s.mode}`, { defaultValue: s.mode })}</dd>
              </div>
              {s.epoch != null && (
                <div className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">{t('logs:pricingVersion')}</dt>{' '}
                  <dd className="mt-0.5 font-medium text-foreground">{s.epoch}</dd>
                </div>
              )}
              {s.service_tier && (
                <div className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">{t('logs:serviceTier')}</dt>{' '}
                  <dd className="mt-0.5 font-medium text-primary-ink">
                    {s.service_tier}{s.tier_ratio != null ? ` ×${formatRatio(s.tier_ratio)}` : ''}
                  </dd>
                </div>
              )}
              <div className="min-w-0">
                <dt className="text-[11px] text-muted-foreground">{t('logs:group')}</dt>{' '}
                <dd className="mt-0.5 font-medium text-foreground">{s.group} ×{formatRatio(s.group_ratio)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-[11px] text-muted-foreground">{t('logs:userMultiplier')}</dt>{' '}
                <dd className="mt-0.5 font-medium text-foreground">×{formatRatio(s.user_multiplier)}</dd>
              </div>
              {s.model_ratio != null && (
                <div className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">{t('catalog:modelRatio')}</dt>{' '}
                  <dd className="mt-0.5 font-medium text-foreground">×{formatRatio(s.model_ratio)}</dd>
                </div>
              )}
              {s.completion_ratio != null && (
                <div className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">{t('catalog:completionRatio')}</dt>{' '}
                  <dd className="mt-0.5 font-medium text-foreground">×{formatRatio(s.completion_ratio)}</dd>
                </div>
              )}
              {s.cache_ratio != null && (
                <div className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">{t('logs:cacheRead')}</dt>{' '}
                  <dd className="mt-0.5 font-medium text-foreground">×{formatRatio(s.cache_ratio)}</dd>
                </div>
              )}
              {s.cache_write_ratio != null && (
                <div className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">{t('logs:cacheWrite')}</dt>{' '}
                  <dd className="mt-0.5 font-medium text-foreground">×{formatRatio(s.cache_write_ratio)}</dd>
                </div>
              )}
            </dl>
            {(s.mode !== 'per_call' || (s.rules?.length ?? 0) > 0) && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border/45 pt-2 text-[11.5px] text-muted-foreground tabular-nums">
                {s.mode !== 'per_call' && <span>{t('catalog:pricingBasePreview', { price: s.base_price_per_1m_usd ?? 2 })}</span>}
                {(s.rules ?? []).map((rule, i) => <Badge key={`${rule.code}-${i}`}>{rule.code} ×{formatRatio(rule.multiplier)}</Badge>)}
              </div>
            )}
          </div>
          {!lines.length && s.mode !== 'per_call' && <p className="text-xs text-muted-foreground">{t('logs:breakdownUnavailable')}</p>}
        </> : <p className="text-xs text-muted-foreground">{t('logs:noSnapshot')}</p>}
      </DetailSection>
  )
}
