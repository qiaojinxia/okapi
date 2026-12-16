import { ArrowUpRight, ChevronDown } from 'lucide-react'
import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { errorRateTone, formatCount, formatMs, formatPercent } from './format'
import type {
  ClusterMetricsSummary,
  HttpRouteMetricsRow,
  NodeMetricsSummary,
  ProviderMetricsRow,
} from './types'

export type RouteChartMetric = 'latency' | 'status'
export type RouteRoleFilter = 'all' | 'gateway' | 'console'
export type RouteSortKey = 'total' | 'p95' | 'p99' | 'errors'

function truncateAxisLabel(raw: string, maxLen = 28): string {
  if (raw.length <= maxLen) return raw
  const start = Math.floor((maxLen - 1) / 2)
  return `${raw.slice(0, start)}…${raw.slice(start - maxLen + 1)}`
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
      <span>{label}</span>
    </span>
  )
}

export function MetricsOverviewCharts({
  summary,
  routes,
  locale,
  ranking,
  onRank,
  onCompare,
  onTrends,
}: {
  summary: ClusterMetricsSummary
  routes: HttpRouteMetricsRow[]
  locale: string
  ranking: Exclude<RouteSortKey, 'p99'>
  onRank: (sort: Exclude<RouteSortKey, 'p99'>) => void
  onCompare: (sort: RouteSortKey) => void
  onTrends: () => void
}) {
  const { t } = useTranslation()

  const quantileData = useMemo(
    () => [
      {
        label: t('monitor:metricsAvg'),
        gateway: summary.gateway_latency_ms.avg,
        ttft: summary.upstream_ttft_ms.avg,
      },
      {
        label: 'P50',
        gateway: summary.gateway_latency_ms.p50,
        ttft: summary.upstream_ttft_ms.p50,
      },
      {
        label: 'P95',
        gateway: summary.gateway_latency_ms.p95,
        ttft: summary.upstream_ttft_ms.p95,
      },
      {
        label: 'P99',
        gateway: summary.gateway_latency_ms.p99,
        ttft: summary.upstream_ttft_ms.p99,
      },
    ],
    [summary.gateway_latency_ms, summary.upstream_ttft_ms, t],
  )
  const hasLatencySamples =
    summary.gateway_latency_ms.count > 0 || summary.upstream_ttft_ms.count > 0

  const totals = useMemo(() => {
    let s2xx = 0
    let s4xx = 0
    let s5xx = 0
    let gw = 0
    let cs = 0
    for (const r of routes) {
      s2xx += r.s2xx
      s4xx += r.s4xx
      s5xx += r.s5xx
      if (r.role === 'gateway') gw += r.total
      else cs += r.total
    }
    const statusSum = s2xx + s4xx + s5xx
    const roleSum = gw + cs
    return { s2xx, s4xx, s5xx, statusSum, gw, cs, roleSum }
  }, [routes])

  const [expanded, setExpanded] = useState(false)
  const summaryId = useId()
  const gateway = routes.filter(r => r.role === 'gateway')
  const [prioritizeErrors] = useState(() => {
    const tone = errorRateTone(summary.gateway_5xx_rate)
    return tone === 'bad' || tone === 'warn'
  })
  const ranked = gateway.flatMap(r => {
    const value = ranking === 'errors' ? r.s5xx : ranking === 'p95' ? r.latency_ms.p95 : r.total
    return value == null || (ranking === 'errors' && !value) ? [] : [{ ...r, value }]
  }).sort((a, b) => b.value - a.value || (ranking === 'errors' ? b.s4xx - a.s4xx : 0) || b.total - a.total).slice(0, 3)
  const leading = ranked[0]?.value ?? 0
  const authTotal = summary.auth_cache_hits + summary.auth_cache_misses
  const authPct =
    summary.auth_cache_hit_ratio ?? (authTotal > 0 ? (summary.auth_cache_hits / authTotal) * 100 : null)

  return (
    <div className="grid min-w-0 gap-3 motion-safe:animate-panel-enter @min-[49rem]/monitor:grid-cols-2" data-slot="metrics-overview-charts">
      <Card className="flex min-w-0 flex-col">
        <CardHeader className="gap-1 px-4 pt-3 pb-1">
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <CardTitle className="text-[15px]">{t('monitor:metricsLatencyQuantilesTitle')}</CardTitle>
            <Button size="sm" variant="ghost" className="-mr-2 gap-1 px-2 text-primary-ink max-md:min-h-11" onClick={onTrends}>
              {t('monitor:tabTrends')}<ArrowUpRight aria-hidden className="size-3.5" />
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums">
            <span className="inline-flex items-baseline gap-1"><LegendDot color="var(--color-chart-1)" label={t('monitor:metricsGatewayLatency')} /> P95 <b className="font-semibold">{formatMs(summary.gateway_latency_ms.p95, locale)}</b></span>
            <span className="inline-flex items-baseline gap-1"><LegendDot color="var(--color-chart-2)" label={t('monitor:metricsUpstreamTtft')} /> P95 <b className="font-semibold">{formatMs(summary.upstream_ttft_ms.p95, locale)}</b></span>
          </div>
        </CardHeader>
        <CardContent className="px-3 pt-1 pb-3">
          {!hasLatencySamples ? (
            <p className="py-10 text-center text-xs text-muted-foreground">
              {t('monitor:metricsNoLatencySamples')}
            </p>
          ) : (
            <div className="h-40 w-full min-w-0 @min-[59rem]/monitor:h-[11.5rem]" data-slot="metrics-latency-chart">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <BarChart data={quantileData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barGap={4}>
                  <CartesianGrid vertical={false} stroke="var(--color-border)" strokeOpacity={0.45} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    width={56}
                    tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                    tickFormatter={(v) => `${Math.round(Number(v))}ms`}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: 'var(--color-muted)', fillOpacity: 0.35 }}
                    content={({ active, payload, label }) => {
                      if (!active || !payload?.length) return null
                      return (
                        <div className="note-body min-w-44 px-3 py-2 text-xs tabular-nums">
                          <p className="mb-1.5 border-b border-border/60 pb-1 font-medium text-foreground">
                            {String(label)}
                          </p>
                          <div className="space-y-1">
                            {payload.map((entry) => (
                              <div key={String(entry.dataKey)} className="flex items-center justify-between gap-4">
                                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                  <span
                                    className="h-2 w-2 rounded-full"
                                    style={{ backgroundColor: entry.color }}
                                  />
                                  <span>{entry.name}</span>
                                </span>
                                <span className="font-medium text-foreground">
                                  {formatMs(Number(entry.value), locale)}
                                </span>
                              </div>
                            ))}
                          </div>
                          <div className="mt-1.5 flex items-center justify-between gap-3 border-t border-border/50 pt-1 text-[10.5px] text-muted-foreground">
                            <span>{t('monitor:metricsSamples', { n: formatCount(summary.gateway_latency_ms.count, locale) })}</span>
                            <span>TTFT {formatCount(summary.upstream_ttft_ms.count, locale)}</span>
                          </div>
                        </div>
                      )
                    }}
                  />
                  <Bar
                    dataKey="gateway"
                    name={t('monitor:metricsGatewayLatency')}
                    fill="var(--color-chart-1)"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={28}
                    isAnimationActive={false}
                  />
                  <Bar
                    dataKey="ttft"
                    name={t('monitor:metricsUpstreamTtft')}
                    fill="var(--color-chart-2)"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={28}
                    isAnimationActive={false}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className={cn('flex min-w-0 flex-col', prioritizeErrors && '@max-[49rem]/monitor:order-first')} data-slot="gateway-rank">
        <CardHeader className="gap-1 px-4 pt-3 pb-1">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <CardTitle className="text-[15px]">{t('monitor:routeSummary')}</CardTitle>
            <Segmented size="sm" ariaLabel={t('monitor:routeSummary')} value={ranking} onChange={onRank} options={[
              { value: 'errors', label: t('monitor:routeErrors') }, { value: 'p95', label: 'P95' }, { value: 'total', label: t('monitor:metricsRequests') },
            ]} />
          </div>
          <p className="text-xs leading-4 text-muted-foreground">{t('monitor:topScope')}</p>
        </CardHeader>
        <CardContent className="flex min-w-0 flex-1 flex-col justify-between gap-1 px-4 pt-1 pb-2 text-xs tabular-nums">
          {ranked.length === 0 ? <p className="my-auto py-5 text-center text-muted-foreground">{t(!gateway.length ? 'monitor:noGatewayRoutes' : ranking === 'errors' ? 'monitor:noGatewayErrors' : 'monitor:metricsNoLatencySamples')}</p> : (
            <ol className="flex flex-1 flex-col justify-evenly gap-2 py-1">
              {ranked.map(row => <li key={row.route} className="min-w-0 space-y-1.5">
                <div className="flex items-baseline gap-3">
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-medium" title={row.route}>{row.route}</span>
                  {ranking !== 'total' && <span className="shrink-0 text-muted-foreground">{t('monitor:routeCount', { count: formatCount(row.total, locale) })}</span>}
                  <strong className="min-w-9 shrink-0 text-right text-sm font-semibold">{ranking === 'p95' ? formatMs(row.value, locale) : formatCount(row.value, locale)}</strong>
                </div>
                <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className={cn('h-full rounded-full motion-safe:transition-[width,background-color] motion-safe:duration-200', ranking === 'errors' ? 'bg-destructive/75' : ranking === 'p95' ? 'bg-chart-2' : 'bg-chart-1')} style={{ width: `${leading ? row.value / leading * 100 : 0}%` }} />
                </div>
              </li>)}
            </ol>
          )}
          {gateway.length > 0 && <Button size="sm" variant="ghost" className="-mr-2 self-end gap-1 px-2 text-primary-ink max-md:h-11" onClick={() => onCompare(ranking)}>
            {t('monitor:routeBreakdown')}<ArrowUpRight aria-hidden className="size-3.5" />
          </Button>}
        </CardContent>
      </Card>
      <Card className="col-span-full min-w-0" aria-label={t('monitor:metricsStatusMixTitle')} role="region">
        <button type="button" aria-expanded={expanded} aria-controls={summaryId} onClick={() => setExpanded(!expanded)}
          className="flex min-h-12 w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-xl px-3 py-2 text-xs outline-none hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring @min-[49rem]/monitor:hidden">
          <span className="font-medium">{t('monitor:metricsStatusMixTitle')}</span>
          <span className={cn('ml-auto text-muted-foreground tabular-nums', authPct != null && authPct < 85 && 'text-warning-ink')}>{t('monitor:cacheValue', { value: authPct == null ? '—' : formatPercent(authPct, locale) })}</span>
          <ChevronDown aria-hidden className={cn('size-4 text-muted-foreground motion-safe:transition-transform', expanded && 'rotate-180')} />
        </button>
        <CardContent id={summaryId} className={cn('grid min-w-0 gap-3 px-3 py-2.5 tabular-nums @min-[49rem]/monitor:grid-cols-[1.5fr_1fr_2fr] @min-[49rem]/monitor:items-start', !expanded && '@max-[49rem]/monitor:hidden')}>
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">{t('monitor:allRoles')}</span>
              <span className="text-muted-foreground">{totals.statusSum ? formatCount(totals.statusSum, locale) : '—'}</span>
            </div>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
              {totals.statusSum > 0 && (
                <>
                  {totals.s2xx > 0 && (
                    <div
                      className="h-full bg-success transition-[width] duration-300"
                      style={{ width: `${(totals.s2xx / totals.statusSum) * 100}%` }}
                    />
                  )}
                  {totals.s4xx > 0 && (
                    <div
                      className="h-full bg-warning transition-[width] duration-300"
                      style={{ width: `${(totals.s4xx / totals.statusSum) * 100}%` }}
                    />
                  )}
                  {totals.s5xx > 0 && (
                    <div
                      className="h-full bg-destructive transition-[width] duration-300"
                      style={{ width: `${(totals.s5xx / totals.statusSum) * 100}%` }}
                    />
                  )}
                </>
              )}
            </div>
            <div className="grid grid-cols-3 gap-1 text-[11px] leading-4 text-muted-foreground">
              {([
                ['2xx', totals.s2xx, 'bg-success'], ['4xx', totals.s4xx, 'bg-warning'], ['5xx', totals.s5xx, 'bg-destructive'],
              ] as const).map(([key, amount, tone]) => <div key={key} className="min-w-0">
                <div className="flex items-center gap-1"><span aria-hidden className={cn('size-1.5 rounded-full', tone)} />{key}</div>
                <span className={cn('font-medium text-foreground', key === '5xx' && amount > 0 && 'text-destructive-ink')}>{totals.statusSum ? formatCount(amount, locale) : '—'}</span>
                {totals.statusSum > 0 && <span className="ml-1 inline-block">{formatPercent(amount / totals.statusSum * 100, locale, key === '5xx' ? 2 : 1)}</span>}
              </div>)}
            </div>
          </div>

          {/* Gateway vs Console 角色分布 */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
              <span className="font-medium text-foreground">{t('monitor:metricsRoleSplit')}</span>
              <span className="text-muted-foreground">
                {totals.roleSum > 0 ? t('monitor:metricsInFlightSub', { gw: formatCount(totals.gw, locale), console: formatCount(totals.cs, locale) }) : '—'}
              </span>
            </div>
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
              {totals.roleSum > 0 && (
                <>
                  <div
                    className="h-full bg-chart-1"
                    style={{ width: `${(totals.gw / totals.roleSum) * 100}%` }}
                  />
                  <div
                    className="h-full bg-chart-4"
                    style={{ width: `${(totals.cs / totals.roleSum) * 100}%` }}
                  />
                </>
              )}
            </div>
          </div>

          {/* 鉴权缓存与结算微批耗时 */}
          <div className="grid min-w-0 grid-cols-2 gap-3 @min-[49rem]/monitor:border-l @min-[49rem]/monitor:border-border @min-[49rem]/monitor:pl-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs text-muted-foreground">
                <span>{t('monitor:metricsAuthCache')}</span>
                <span className="font-mono font-medium text-foreground">
                  {authPct == null ? '—' : formatPercent(authPct, locale)}
                </span>
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">{t('monitor:metricsAuthCacheSub', {
                hits: formatCount(summary.auth_cache_hits, locale), misses: formatCount(summary.auth_cache_misses, locale),
              })}</p>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                {authPct != null && (
                  <div
                    className={cn(
                      'h-full rounded-full',
                      authPct >= 85 ? 'bg-success' : authPct >= 60 ? 'bg-warning' : 'bg-destructive',
                    )}
                    style={{ width: `${Math.min(100, Math.max(0, authPct))}%` }}
                  />
                )}
              </div>
            </div>
            <div className="min-w-0 border-l border-border pl-3">
              <div className="text-xs text-muted-foreground">{t('monitor:metricsSettleLatency')}</div>
              <div className="mt-1.5 text-xs font-medium text-foreground">
                {formatMs(summary.settle_batch_duration_ms.p50, locale)} /{' '}
                {formatMs(summary.settle_batch_duration_ms.p95, locale)} /{' '}
                {formatMs(summary.settle_batch_duration_ms.p99, locale)}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

/// 上游 Provider TTFT 分位横向分组柱状图（P50 / P95 / P99）。
export function ProvidersTtftChart({
  providers,
  locale,
}: {
  providers: ProviderMetricsRow[]
  locale: string
}) {
  const { t } = useTranslation()
  const chartRows = useMemo(
    () =>
      providers.slice(0, 12).map((p) => ({
        name: p.provider,
        p50: p.ttft_ms.p50,
        p95: p.ttft_ms.p95,
        p99: p.ttft_ms.p99,
        avg: p.ttft_ms.avg,
        total: p.total,
        success_ratio: p.success_ratio,
        errors: p.errors,
      })),
    [providers],
  )
  const hasLatencySamples = chartRows.some(row => row.p50 != null || row.p95 != null || row.p99 != null)
  const height = Math.max(132, chartRows.length * 40 + 28)
  if (!hasLatencySamples) return <p className="py-4 text-sm text-muted-foreground">{t('monitor:metricsNoLatencySamples')}</p>

  return (
    <div
      className="mb-4 rounded-xl border border-border/70 bg-muted/20 p-3"
      data-slot="metrics-providers-chart"
      aria-label={t('monitor:metricsProviderTtftChart')}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {t('monitor:metricsProviderTtftChart')}
        </span>
        <div className="flex flex-wrap items-center gap-3">
          <LegendDot color="var(--color-chart-1)" label="P50" />
          <LegendDot color="var(--color-chart-3)" label="P95" />
          <LegendDot color="var(--color-destructive)" label="P99" />
        </div>
      </div>
      <div className="w-full min-w-0" style={{ height }}>
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <BarChart
            data={chartRows}
            layout="vertical"
            margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
            barGap={2}
          >
            <CartesianGrid horizontal={false} stroke="var(--color-border)" strokeOpacity={0.45} />
            <XAxis
              type="number"
              tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
              tickFormatter={(v) => `${Math.round(Number(v))}ms`}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              type="category"
              dataKey="name"
              width={92}
              tick={{ fontSize: 11, fill: 'var(--color-foreground)' }}
              tickFormatter={(v) => truncateAxisLabel(String(v), 14)}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              cursor={{ fill: 'var(--color-muted)', fillOpacity: 0.35 }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null
                const row = payload[0]?.payload as (typeof chartRows)[number] | undefined
                if (!row) return null
                return (
                  <div className="note-body min-w-48 px-3 py-2 text-xs tabular-nums">
                    <div className="mb-1.5 flex items-center justify-between gap-3 border-b border-border/60 pb-1">
                      <span className="font-mono font-medium text-foreground">{row.name}</span>
                      {row.success_ratio != null && (
                        <Badge
                          variant={
                            row.success_ratio >= 98
                              ? 'success'
                              : row.success_ratio >= 90
                                ? 'warning'
                                : 'destructive'
                          }
                        >
                          {formatPercent(row.success_ratio, locale)}
                        </Badge>
                      )}
                    </div>
                    <div className="space-y-1">
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">{t('monitor:metricsRequests')}</span>
                        <span className="font-medium text-foreground">{formatCount(row.total, locale)}</span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">TTFT {t('monitor:metricsAvg')}</span>
                        <span className="font-medium text-foreground">{formatMs(row.avg, locale)}</span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">P50 / P95 / P99</span>
                        <span className="font-mono font-medium text-foreground">
                          {formatMs(row.p50, locale)} / {formatMs(row.p95, locale)} / {formatMs(row.p99, locale)}
                        </span>
                      </div>
                    </div>
                  </div>
                )
              }}
            />
            <Bar dataKey="p50" name="P50" fill="var(--color-chart-1)" radius={[0, 3, 3, 0]} barSize={8} isAnimationActive={false} />
            <Bar dataKey="p95" name="P95" fill="var(--color-chart-3)" radius={[0, 3, 3, 0]} barSize={8} isAnimationActive={false} />
            <Bar dataKey="p99" name="P99" fill="var(--color-destructive)" radius={[0, 3, 3, 0]} barSize={8} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

/// HTTP 路由延迟与状态（Top 30）交互式图表区：支持延迟分位（P50/P95/P99）与状态码堆叠（2xx/4xx/5xx）双视图、
/// 角色筛选、多维度排序及 Top 12 / 全部 Top 30 展开。
export function RoutesVisualSection({
  routes,
  metric,
  onMetricChange,
  roleFilter,
  onRoleFilterChange,
  sortBy,
  onSortByChange,
  locale,
}: {
  routes: HttpRouteMetricsRow[]
  metric: RouteChartMetric
  onMetricChange: (m: RouteChartMetric) => void
  roleFilter: RouteRoleFilter
  onRoleFilterChange: (r: RouteRoleFilter) => void
  sortBy: RouteSortKey
  onSortByChange: (s: RouteSortKey) => void
  locale: string
}) {
  const { t } = useTranslation()
  const [showAll, setShowAll] = useState(false)

  const top = 6
  const displayCount = showAll ? routes.length : Math.min(routes.length, top)
  const chartData = useMemo(
    () =>
      routes.slice(0, displayCount).map((r) => ({
        key: `${r.role}:${r.route}`,
        role: r.role,
        route: r.route,
        axisLabel: truncateAxisLabel(r.route, 16),
        total: r.total,
        s2xx: r.s2xx,
        s4xx: r.s4xx,
        s5xx: r.s5xx,
        avg: r.latency_ms.avg,
        p50: r.latency_ms.p50,
        p95: r.latency_ms.p95,
        p99: r.latency_ms.p99,
      })),
    [routes, displayCount],
  )

  const height = Math.max(152, chartData.length * (metric === 'latency' ? 38 : 30) + 28)

  return (
    <div className="mb-4 flex flex-col gap-3">
      {/* 筛选、视图与排序工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            ariaLabel={t('monitor:metricsRoutesTitle')}
            value={metric}
            onChange={(v) => onMetricChange(v as RouteChartMetric)}
            options={[
              { value: 'latency', label: t('monitor:metricsChartModeLatency') },
              { value: 'status', label: t('monitor:metricsChartModeStatus') },
            ]}
          />
          <Segmented
            ariaLabel={t('monitor:metricsRole')}
            value={roleFilter}
            onChange={(v) => onRoleFilterChange(v as RouteRoleFilter)}
            options={[
              { value: 'all', label: t('monitor:metricsFilterAll') },
              { value: 'gateway', label: 'gateway' },
              { value: 'console', label: 'console' },
            ]}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            size="sm"
            className="w-44 max-w-full"
            aria-label={t('monitor:metricsSortLabel')}
            value={sortBy}
            onChange={(v) => onSortByChange(v as RouteSortKey)}
            options={[
              { value: 'total', label: t('monitor:metricsSortTotal') },
              { value: 'p95', label: t('monitor:metricsSortP95') },
              { value: 'p99', label: t('monitor:metricsSortP99') },
              { value: 'errors', label: t('monitor:metricsSortErrors') },
            ]}
          />
          {routes.length > top && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll
                ? t('monitor:metricsShowTopN', { n: top })
                : t('monitor:metricsShowAllRoutes', { n: routes.length })}
            </Button>
          )}
        </div>
      </div>

      {metric === 'status' && sortBy === 'errors' && chartData.length > 0 ? (
        <div data-slot="metrics-routes-status-chart" className="space-y-2 rounded-lg bg-muted/25 p-3 text-xs tabular-nums">
          <div className="flex flex-wrap justify-between gap-1 font-medium">
            <span>{t('monitor:routeErrorChart')}</span>
            <span className="text-muted-foreground">2xx / 4xx / 5xx</span>
          </div>
          <ol className="space-y-3">
            {chartData.map(r => <li key={r.key} className="grid min-w-0 gap-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{roleFilter === 'all' && <span className="mr-2 text-muted-foreground">{r.role}</span>}{r.route}</span>
                <span className="ml-auto text-muted-foreground">{formatCount(r.s2xx, locale)} / {formatCount(r.s4xx, locale)} / <b className={cn('font-semibold', r.s5xx > 0 && 'text-destructive-ink')}>{formatCount(r.s5xx, locale)}</b></span>
              </div>
              <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-destructive/75" style={{ width: `${r.s5xx / Math.max(1, chartData[0].s5xx) * 100}%` }} /></div>
            </li>)}
          </ol>
        </div>
      ) : metric === 'latency' && chartData.length > 0 && !chartData.some(r => r.p50 != null || r.p95 != null || r.p99 != null) ? (
        <p className="py-4 text-center text-sm text-muted-foreground">{t('monitor:metricsNoLatencySamples')}</p>
      ) : chartData.length > 0 && (
        <div
          className="rounded-xl border border-border/70 bg-muted/20 p-3"
          data-slot={metric === 'latency' ? 'metrics-routes-latency-chart' : 'metrics-routes-status-chart'}
          aria-label={
            metric === 'latency'
              ? t('monitor:metricsRouteLatencyChart')
              : t('monitor:metricsRouteStatusChart')
          }
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              {metric === 'latency'
                ? t('monitor:metricsRouteLatencyChart')
                : t('monitor:metricsRouteStatusChart')}
            </span>
            <div className="flex flex-wrap items-center gap-3">
              {metric === 'latency' ? (
                <>
                  <LegendDot color="var(--color-chart-1)" label="P50" />
                  <LegendDot color="var(--color-chart-3)" label="P95" />
                  <LegendDot color="var(--color-destructive)" label="P99" />
                </>
              ) : (
                <>
                  <LegendDot color="var(--color-success)" label="2xx" />
                  <LegendDot color="var(--color-warning)" label="4xx" />
                  <LegendDot color="var(--color-destructive)" label="5xx" />
                </>
              )}
            </div>
          </div>

          <div className="w-full min-w-0" style={{ height }}>
            <ResponsiveContainer width="100%" height="100%" minWidth={0}>
              <BarChart
                data={chartData}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
                barGap={2}
              >
                <CartesianGrid horizontal={false} stroke="var(--color-border)" strokeOpacity={0.45} />
                <XAxis
                  type="number"
                  tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                  tickFormatter={(v) =>
                    metric === 'latency' ? `${Math.round(Number(v))}ms` : formatCount(Number(v), locale)
                  }
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  type="category"
                  dataKey="axisLabel"
                  width={112}
                  tick={{ fontSize: 11, fill: 'var(--color-foreground)' }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  cursor={{ fill: 'var(--color-muted)', fillOpacity: 0.35 }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null
                    const row = payload[0]?.payload as (typeof chartData)[number] | undefined
                    if (!row) return null
                    const errCount = row.s4xx + row.s5xx
                    const errRate = row.total > 0 ? (errCount / row.total) * 100 : 0
                    return (
                      <div className="note-body max-w-[min(24rem,85vw)] px-3 py-2 text-xs tabular-nums">
                        <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-border/60 pb-1">
                          <span className="break-all font-mono font-medium text-foreground">{row.route}</span>
                          <Badge variant={row.role === 'gateway' ? 'default' : 'muted'} className="shrink-0">
                            {row.role}
                          </Badge>
                        </div>
                        <div className="space-y-1">
                          <div className="flex justify-between gap-4">
                            <span className="text-muted-foreground">{t('monitor:metricsRequests')}</span>
                            <span className="font-medium text-foreground">{formatCount(row.total, locale)}</span>
                          </div>
                          <div className="flex justify-between gap-4">
                            <span className="text-muted-foreground">2xx / 4xx / 5xx</span>
                            <span className="font-mono">
                              <span className="text-success-ink">{formatCount(row.s2xx, locale)}</span>
                              {' / '}
                              <span className="text-warning-ink">{formatCount(row.s4xx, locale)}</span>
                              {' / '}
                              <span className={row.s5xx > 0 ? 'font-semibold text-destructive-ink' : 'text-muted-foreground'}>
                                {formatCount(row.s5xx, locale)}
                              </span>
                            </span>
                          </div>
                          {errCount > 0 && (
                            <div className="flex justify-between gap-4">
                              <span className="text-muted-foreground">{t('monitor:metricsErrorRatio')}</span>
                              <span className={row.s5xx > 0 ? 'font-medium text-destructive-ink' : 'text-warning-ink'}>
                                {formatPercent(errRate, locale, 2)}
                              </span>
                            </div>
                          )}
                          <div className="flex justify-between gap-4 border-t border-border/50 pt-1">
                            <span className="text-muted-foreground">
                              {t('monitor:metricsAvg')} / P50 / P95 / P99
                            </span>
                            <span className="font-mono font-medium text-foreground">
                              {formatMs(row.avg, locale)} / {formatMs(row.p50, locale)} / {formatMs(row.p95, locale)} /{' '}
                              {formatMs(row.p99, locale)}
                            </span>
                          </div>
                        </div>
                      </div>
                    )
                  }}
                />
                {metric === 'latency' ? (
                  <>
                    <Bar dataKey="p50" name="P50" fill="var(--color-chart-1)" radius={[0, 3, 3, 0]} barSize={7} isAnimationActive={false} />
                    <Bar dataKey="p95" name="P95" fill="var(--color-chart-3)" radius={[0, 3, 3, 0]} barSize={7} isAnimationActive={false} />
                    <Bar dataKey="p99" name="P99" fill="var(--color-destructive)" radius={[0, 3, 3, 0]} barSize={7} isAnimationActive={false} />
                  </>
                ) : (
                  <>
                    <Bar dataKey="s2xx" name="2xx" stackId="status" fill="var(--color-success)" barSize={14} isAnimationActive={false} />
                    <Bar dataKey="s4xx" name="4xx" stackId="status" fill="var(--color-warning)" barSize={14} isAnimationActive={false} />
                    <Bar dataKey="s5xx" name="5xx" stackId="status" fill="var(--color-destructive)" radius={[0, 3, 3, 0]} barSize={14} isAnimationActive={false} />
                  </>
                )}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  )
}

/// 多节点 RPS 与在途并发对比柱状图（节点数 >= 2 时显示）。
export function NodesLoadChart({
  nodes,
  locale,
}: {
  nodes: NodeMetricsSummary[]
  locale: string
}) {
  const { t } = useTranslation()
  if (nodes.length < 2) return null

  const data = nodes.map((n) => ({
    name: `${n.node} (${n.role})`,
    short: truncateAxisLabel(n.node, 16),
    rps: Number((n.gateway_rps + n.console_rps).toFixed(2)),
    inFlight: n.in_flight,
  }))

  return (
    <div
      className="mb-4 rounded-xl border border-border/70 bg-muted/20 p-3"
      data-slot="metrics-nodes-chart"
      aria-label={t('monitor:metricsNodesLoadChart')}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {t('monitor:metricsNodesLoadChart')}
        </span>
        <div className="flex flex-wrap items-center gap-3">
          <LegendDot color="var(--color-chart-1)" label="RPS" />
          <LegendDot color="var(--color-chart-3)" label={t('monitor:metricsInFlight')} />
        </div>
      </div>
      <div className="h-44 w-full min-w-0">
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <BarChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }} barGap={4}>
            <CartesianGrid vertical={false} stroke="var(--color-border)" strokeOpacity={0.45} />
            <XAxis
              dataKey="short"
              tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              width={44}
              tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              cursor={{ fill: 'var(--color-muted)', fillOpacity: 0.35 }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null
                const row = payload[0]?.payload as (typeof data)[number] | undefined
                if (!row) return null
                return (
                  <div className="note-body min-w-40 px-3 py-2 text-xs tabular-nums">
                    <p className="mb-1 border-b border-border/60 pb-1 font-mono font-medium text-foreground">
                      {row.name}
                    </p>
                    <div className="space-y-1">
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">RPS</span>
                        <span className="font-medium text-foreground">{formatCount(row.rps, locale)}</span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">{t('monitor:metricsInFlight')}</span>
                        <span className="font-medium text-foreground">{formatCount(row.inFlight, locale)}</span>
                      </div>
                    </div>
                  </div>
                )
              }}
            />
            <Bar dataKey="rps" name="RPS" fill="var(--color-chart-1)" radius={[4, 4, 0, 0]} maxBarSize={26} isAnimationActive={false} />
            <Bar dataKey="inFlight" name={t('monitor:metricsInFlight')} fill="var(--color-chart-3)" radius={[4, 4, 0, 0]} maxBarSize={26} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}
