import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Card, CardContent } from '@/components/ui/card'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { AnalysisControls, dimensionLabel } from '@/features/analytics/AnalysisControls'
import { FreshnessNotice } from '@/components/freshness-notice'
import { cubeParams } from '@/lib/cube'
import { formatTrendValue, TrendPlot } from '@/features/analytics/TrendView'
import { metricValue } from '@/features/analytics/trend-data'
import type { TrendResp } from '@/lib/cube'
import { advancedSearch } from '@/lib/cube'
import { QUALITY_COMPARISONS, QUALITY_METRICS } from './search'
import type { QualitySearch } from './search'
import { apiFetch } from '@/lib/api'
import { qk } from '@/lib/query-keys'
import { describeError } from '@/lib/i18n'

export function QualityTrend({ search, onChange, onToday }: { search: QualitySearch; onChange: (next: QualitySearch) => void; onToday?: (today: string) => void }) {
  const { t, i18n } = useTranslation()
  const metric = search.measure ?? 'error_rate'
  const params = cubeParams(search, { stack: search.stack, metric })
  const query = useQuery({ queryKey: qk.statsTrend(params), queryFn: () => apiFetch<TrendResp>(`/admin/stats/trend?${params}`), retry: false, staleTime: 0 })
  const serverToday = query.data?.window?.today
  useEffect(() => {
    if (serverToday) onToday?.(serverToday)
  }, [serverToday, onToday])
  const current = query.isSuccess ? metricValue(query.data.total, metric) : null
  const previous = query.isSuccess ? metricValue(query.data.previous, metric) : null
  return <Card className="min-w-0 rounded-xl"><CardContent className="space-y-3 px-4 py-3">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums" data-slot="quality-total">
        <h2 className="text-sm font-medium text-muted-foreground">{t(`charts:metric_${metric}`)}</h2>
        <strong className="text-xl font-semibold tracking-tight">{current == null ? '—' : formatTrendValue(current, metric, i18n.language)}</strong>
        {previous != null && current != null && <span className="text-xs text-muted-foreground">{t('analytics:previousPeriod', { value: formatTrendValue(previous, metric, i18n.language) })}</span>}
      </div>
      <Segmented ariaLabel={t('charts:metric')} value={metric} onChange={measure => onChange({ ...search, measure })}
        options={QUALITY_METRICS.map(value => ({ value, label: t(`charts:metric_${value}`) }))} />
    </div>
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      <label className="flex min-w-0 max-w-xs items-center gap-2 text-sm">
        <span className="shrink-0 text-muted-foreground">{t('analysis:compare')}</span>
        <Select
          size="sm"
          aria-label={t('analysis:compare')}
          value={search.stack ?? ''}
          onChange={(v) => onChange({ ...search, stack: (v as QualitySearch['stack']) || undefined })}
          options={['', ...QUALITY_COMPARISONS].map((value) => ({
            value,
            label: value ? dimensionLabel(t, value) : t('analytics:stackNone'),
          }))}
        />
      </label>
      <AnalysisControls className="flex-1 basis-64" value={search} onApply={(next) => onChange({ ...search, ...advancedSearch({ ...next }) })} today={query.data?.window?.today} />
    </div>
    <FreshnessNotice value={query.isError ? undefined : query.data?.window?.freshness} />
    {query.isPending ? <LoadingState /> : query.isError ? <ErrorState message={describeError(query.error)} onRetry={() => void query.refetch()} /> : query.data?.data.length ? <TrendPlot key={params} resp={query.data} metric={metric} paginateTable /> : <EmptyState hint={t('admin:trendEmptyHint')} />}
  </CardContent></Card>
}
