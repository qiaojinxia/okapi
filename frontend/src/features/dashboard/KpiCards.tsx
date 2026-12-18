import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { Skeleton } from '@/components/ui/skeleton'
import { Sparkline } from '@/components/ui/sparkline'
import type { DateRange } from '@/components/ui/date-range'
import { ErrorState } from '@/components/ui/state'
import type { AnalyticsSearch } from '@/features/analytics/route-state'
import { describeError } from '@/lib/i18n'
import { formatBp, formatCount, formatMoneyAggregate } from '@/lib/money'
import { cn } from '@/lib/utils'
import { useDashboardChart, useDashboardOverview, useDashboardPreviousOverview } from './data'
import { dashboardPeriodLabel, dashboardSearch } from './period'
import { sparkValues } from './sparkline-data'

/// 右上角的对照：`good` / `bad` 是语义（错误率涨是坏事），不是箭头方向；`neutral` 用于今天的昨日参照。
interface Aside { text: string; tone: 'good' | 'bad' | 'neutral' }
const ASIDE_TONE = {
  good: 'bg-success-soft text-success-ink ring-success-soft-border',
  bad: 'bg-destructive-soft text-destructive-ink ring-destructive-soft-border',
  neutral: 'bg-muted/75 text-muted-foreground ring-border/60',
} as const

/// 一张指标卡：标签 + 对照、主数字 + 副行、右侧迷你趋势。整张卡是进入同窗分析的链接。
/// 时段已在页头，卡片上不重复显示；读屏和链接名仍带上，脱离页头也知道是哪段时间。
function Kpi({ loading, label, hint, period, value, valueClassName, aside, sub, spark, search }: {
  loading: boolean
  label: string
  hint: string
  period: string
  value: string
  valueClassName?: string
  aside?: Aside | null
  sub: string
  spark: number[]
  search: AnalyticsSearch
}) {
  const { t } = useTranslation()
  const card = 'flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-card px-2.5 py-2.5 shadow-card @md:gap-1.5 @md:px-3.5'
  if (loading) return <div aria-hidden className={card}>
    <Skeleton className="h-5 w-16 max-w-full" />
    <div className="flex flex-col gap-0.5">
      <Skeleton className="h-[1.15em] w-28 max-w-full text-lg @md:text-[22px]" />
      <Skeleton className="h-4 w-24 max-w-full" />
    </div>
  </div>
  return <Link to="/admin/stats" search={search} aria-label={t('admin:dashboardOpenMetric', { label: t('admin:dashboardMetricLabel', { period, label }), value })}
    className={cn(card, 'kpi-enter group outline-none transition-[border-color,box-shadow] duration-150 hover:border-primary/40 hover:shadow-card-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70')}>
    <span className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 text-[13px] text-muted-foreground">
      <span title={hint} className="min-w-0">{label}</span>
      {aside && <span className={cn('shrink-0 rounded-md px-1.5 py-0.5 text-[11px] leading-4 font-medium tabular-nums ring-1 ring-inset', ASIDE_TONE[aside.tone])}>{aside.text}</span>}
    </span>
    <span className="flex items-end justify-between gap-2">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span title={value} className={cn('text-lg leading-[1.15] font-bold tracking-tight tabular-nums [overflow-wrap:anywhere] @md:text-[22px]', valueClassName)}>{value}</span>
        <span className="text-xs text-muted-foreground">{sub}</span>
      </span>
      <Sparkline values={spark} area={false} className="hidden h-[26px] w-[60px] shrink-0 @md:block @5xl:w-[72px]" />
    </span>
  </Link>
}

/// 与上一周期相比的变化，上期为 0 时没有可比的基数。
function change(current: number, previous: number | undefined, locale: string): { text: string; sign: -1 | 0 | 1 } | null {
  if (previous === undefined || previous <= 0) return null
  const value = (current - previous) / previous
  const pct = Math.abs(value * 100)
  const shown = pct >= 100 ? Math.round(pct).toLocaleString(locale) : pct.toLocaleString(locale, { maximumFractionDigits: pct < 10 ? 1 : 0 })
  const sign = value > 0.0005 ? 1 : value < -0.0005 ? -1 : 0
  return { text: `${sign > 0 ? '▲' : sign < 0 ? '▼' : '·'} ${shown}%`, sign }
}

/// The main values and drill-down links always use the page's selected calendar.
/// Today compares against yesterday's full day as a neutral reference, never an incomplete-day delta;
/// longer windows compare against the previous window of the same length.
export function KpiCards({ days, range }: { days: number; range?: DateRange | null }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const q = useDashboardOverview(days, range)
  const prev = useDashboardPreviousOverview(days, q.data?.calendar)
  const chart = useDashboardChart(days, range)

  if (q.error) {
    return <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
  }
  if (q.rangeUnavailable) {
    return <ErrorState message={t('admin:dashboardRangeUnavailable')} onRetry={() => void q.refetch()} />
  }

  const loading = q.loading
  const cur = q.data?.window
  const yday = q.data?.yesterday
  const before = prev.isSuccess ? prev.data.window : undefined
  const calendar = q.data?.calendar
  const chartWindow = chart.data?.window
  const trend = chart.isSuccess && (!calendar || !chartWindow || (
    (!chartWindow.start_date || chartWindow.start_date === calendar.start_date) &&
    (!chartWindow.end_date || chartWindow.end_date === calendar.end_date) && chartWindow.timezone === calendar.timezone
  )) ? chart.data : undefined
  const search = dashboardSearch(days, range)
  const isToday = days === 1 && !range
  const period = dashboardPeriodLabel(days, range, t)
  /// 今天：昨日全天的数字（中性）；更长窗口：较上一等长周期的涨跌，上期没有基数时不给。
  const volumeAside = (now: number | undefined, last: number | undefined, yesterday: string): Aside | null => {
    if (isToday) return { text: t('admin:dashboardYesterdayShort', { value: yesterday }), tone: 'neutral' }
    const delta = now === undefined ? null : change(now, last, locale)
    return delta ? { text: delta.text, tone: delta.sign > 0 ? 'good' : delta.sign < 0 ? 'bad' : 'neutral' } : null
  }
  const compared = (aside: Aside | null | undefined, basis: string) => !isToday && aside ? t('admin:dashboardVsPrevious', { days }) : basis
  const tokensAside = volumeAside(cur?.tokens, before?.tokens, formatCount(yday?.tokens ?? 0, locale))
  const requestsAside = volumeAside(cur?.requests, before?.requests, formatCount(yday?.requests ?? 0, locale))
  const revenueAside = volumeAside(cur?.amount_micro, before?.amount_micro, formatMoneyAggregate(yday?.amount_micro ?? 0, locale))

  const hasRequests = (cur?.requests ?? 0) > 0
  const errorBp = cur?.error_rate_bp ?? 0
  // 错误率本身是比例，和上期直接比数值（百分点），不算「涨了百分之几」；涨是坏事
  const pointsChange = hasRequests && before && before.requests > 0 ? (errorBp - before.error_rate_bp) / 100 : null
  const errorAside: Aside | null = isToday
    ? { text: t('admin:dashboardYesterdayShort', { value: (yday?.requests ?? 0) > 0 ? formatBp(yday?.error_rate_bp ?? 0, locale) : '—' }), tone: 'neutral' }
    : pointsChange === null ? null
      : Math.abs(pointsChange) < 0.005 ? { text: '· 0pp', tone: 'neutral' }
        : { text: `${pointsChange > 0 ? '▲' : '▼'} ${Math.abs(pointsChange).toLocaleString(locale, { maximumFractionDigits: 2 })}pp`, tone: pointsChange > 0 ? 'bad' : 'good' }
  const errorSub = !isToday && before && before.requests > 0
    ? t('admin:dashboardPeriodValue', { days, value: formatBp(before.error_rate_bp, locale) })
    : t('admin:dashboardErrorBasis')

  return (
    <div aria-busy={loading} className="grid min-w-0 grid-cols-2 gap-2.5 @min-[54rem]:grid-cols-4">
      <Kpi
        period={period}
        loading={loading}
        label={t('admin:kpiTokens')}
        hint={t('admin:dashboardTokenBasis')}
        search={{ ...search, measure: 'tokens' }}
        value={formatCount(cur?.tokens ?? 0, locale)}
        aside={tokensAside}
        sub={compared(tokensAside, t('admin:dashboardTokenBasis'))}
        spark={sparkValues(trend, 'tokens')}
      />
      <Kpi
        period={period}
        loading={loading}
        label={t('admin:kpiRequests')}
        hint={t('admin:dashboardRequestBasis')}
        search={{ ...search, measure: 'requests' }}
        value={formatCount(cur?.requests ?? 0, locale)}
        aside={requestsAside}
        sub={t('admin:dashboardFailedCalls', { n: formatCount(cur?.errors ?? 0, locale) })}
        spark={sparkValues(trend, 'requests')}
      />
      <Kpi
        period={period}
        loading={loading}
        label={t('admin:kpiRevenue')}
        hint={t('admin:dashboardRevenueBasis')}
        search={{ ...search, measure: 'amount' }}
        value={formatMoneyAggregate(cur?.amount_micro ?? 0, locale)}
        aside={revenueAside}
        sub={compared(revenueAside, t('admin:dashboardRevenueBasis'))}
        spark={sparkValues(trend, 'amount')}
      />
      <Kpi
        period={period}
        loading={loading}
        label={t('admin:kpiErrorRate')}
        hint={t('admin:dashboardErrorBasis')}
        search={{ ...search, measure: 'error_rate' }}
        value={hasRequests ? formatBp(errorBp, locale) : '—'}
        // 阈值与渠道健康卡一致：1% 起提醒，5% 起告警
        valueClassName={hasRequests && errorBp >= 500 ? 'text-destructive-ink' : hasRequests && errorBp >= 100 ? 'text-warning-ink' : undefined}
        aside={errorAside}
        sub={errorSub}
        spark={sparkValues(trend, 'error_rate')}
      />
      {prev.isError && <ErrorState className="col-span-full" message={`${t('admin:dashboardVsPrevious', { days })} · ${describeError(prev.error)}`} onRetry={() => void prev.refetch()} />}
    </div>
  )
}
