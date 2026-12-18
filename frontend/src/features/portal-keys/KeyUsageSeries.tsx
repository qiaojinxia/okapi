import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Segmented } from '@/components/ui/segmented'
import { Skeleton } from '@/components/ui/skeleton'
import { ErrorState } from '@/components/ui/state'
import { TimeChart } from '@/components/ui/time-chart'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatAverageMoney, formatCount, formatMoneyAggregate } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

const METRICS = [
  { key: 'tokens', color: 'var(--color-chart-4)' },
  { key: 'requests', color: 'var(--color-chart-1)' },
  { key: 'amount_micro', color: 'var(--color-chart-2)' },
] as const

type Metric = typeof METRICS[number]['key']
type Range = 7 | 30
interface SeriesDay {
  day: string
  requests: number
  tokens: number
  amount_micro: number
}
interface KeySeries {
  window: { start_date: string; end_date: string; timezone: string }
  data: SeriesDay[]
}

function isSeries(value: unknown): value is KeySeries {
  const series = value as KeySeries | null
  return !!series && Array.isArray(series.data) && series.data.length > 0 && typeof series.window?.timezone === 'string'
    && series.data.every(row => /^\d{4}-\d{2}-\d{2}$/.test(row.day) && METRICS.every(({ key }) => Number.isFinite(row[key])))
}

export function useKeyUsageSeries(keyId: number) {
  const [days, setDays] = useState<Range>(7)
  const query = useQuery({
    queryKey: qk.keyUsageSeries(keyId, days),
    queryFn: () => apiFetch<unknown>(`/api/me/logs/series?scope=user&api_key_id=${keyId}&days=${days}`),
    staleTime: 30_000,
    retry: false,
  })
  const series = query.isSuccess && isSeries(query.data) ? query.data : null
  const window = series && series.window.start_date === series.data[0].day && series.window.end_date === series.data.at(-1)?.day && series.window.timezone
    ? series.window : undefined
  return { days, setDays, query, series, window }
}

export function KeyUsageSeries({ name, trend }: { name: string; trend: ReturnType<typeof useKeyUsageSeries> }) {
  const { t, i18n } = useTranslation()
  const { days, setDays, query, series } = trend
  const [metric, setMetric] = useState<Metric>('tokens')
  const total = (key: Metric) => series?.data.reduce((sum, row) => sum + row[key], 0) ?? 0
  const show = (n: number, key: Metric) => key === 'amount_micro' ? formatMoneyAggregate(n, i18n.language, true) : formatCount(Math.round(n), i18n.language)
  const labels = { tokens: t('portal:keySeriesTokens'), requests: t('portal:keySeriesRequests'), amount_micro: t('portal:keySeriesAmount') }
  const units = { tokens: labels.tokens, requests: t('portal:keySeriesRequestsUnit'), amount_micro: 'USD' }
  const active = METRICS.find(m => m.key === metric)!
  const empty = series?.data.every(row => row.requests === 0 && row.tokens === 0 && row.amount_micro === 0)
  const peak = series?.data.reduce<SeriesDay | null>((best, row) => row[metric] > (best?.[metric] ?? 0) ? row : best, null)
  const scale = metric === 'amount_micro' ? 1_000_000 : 1

  return (
    <section data-slot="key-usage-series" aria-label={t('portal:keySeriesTitle')} className="min-w-0 space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('portal:keySeriesTitle')}</h3>
        <Segmented<Range> size="sm" ariaLabel={t('portal:keySeriesRange')} value={days} onChange={setDays}
          options={([7, 30] as const).map(value => ({ value, label: t('portal:keySeriesDays', { n: value }) }))} />
      </div>
      {query.isPending && <span role="status" className="sr-only">{t('common:loading')}</span>}
      <div className="space-y-2.5" aria-busy={query.isFetching}>
        <div role="group" aria-label={t('portal:keySeriesMetric')} className="grid grid-cols-3 gap-1 border-b border-border">
          {METRICS.map(({ key, color }) => (
            <button key={key} type="button" aria-pressed={key === metric} onClick={() => setMetric(key)}
              className={cn(
                'min-w-0 border-b-2 px-1.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-3',
                key === metric ? 'border-primary text-primary-ink' : 'border-transparent text-muted-foreground hover:bg-muted/50',
              )}>
              <span className="flex items-center gap-1 text-xs font-medium">
                <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ background: color }} />{labels[key]}
              </span>
              <span className="mt-1 block text-sm leading-5 font-semibold text-foreground tabular-nums [overflow-wrap:anywhere] sm:text-base" data-slot="key-series-total">
                {series ? show(total(key), key) : query.isPending ? <Skeleton className="inline-block h-5 w-16 max-w-full align-middle" /> : '—'}
              </span>
            </button>
          ))}
        </div>
        {query.isPending ? <Skeleton className="h-44 w-full lg:h-56" /> : !series ? (
          <ErrorState message={query.isError ? `${t('portal:keySeriesError')} ${describeError(query.error)}` : t('portal:keySeriesError')} onRetry={() => void query.refetch()} />
        ) : empty ? (
          <p role="status" className="py-1 text-sm text-muted-foreground">{t('portal:keySeriesEmpty', { n: days })}</p>
        ) : (
          <>
            <TimeChart compact line controls={false} label={t('portal:keySeriesChart', { name })} unit={units[metric]}
              format={n => show(n * scale, metric)} series={[{ key: 'v', label: labels[metric], color: active.color }]}
              data={series.data.map(row => ({ bucket: row.day, v: row[metric] / scale }))} />
            <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
              <div className="flex gap-1.5"><dt>{t('portal:keySeriesAvg')}</dt><dd className="font-medium tabular-nums text-foreground">{metric === 'amount_micro' ? formatAverageMoney(total(metric), series.data.length, i18n.language) : show(total(metric) / series.data.length, metric)}</dd></div>
              {peak && <div className="flex gap-1.5"><dt>{t('portal:keySeriesPeak')}</dt><dd className="font-medium tabular-nums text-foreground">{show(peak[metric], metric)} · {peak.day.slice(5)}</dd></div>}
            </dl>
            <p className="text-xs text-muted-foreground">{t('portal:keySeriesNote', { timezone: series.window.timezone })}</p>
          </>
        )}
      </div>
    </section>
  )
}
