import { useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { Activity, AlertTriangle, Check, Code2, Copy, DatabaseZap, RotateCw, ShieldCheck, Timer } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { useCopy } from '@/components/ui/copy-button'
import { Stat } from '@/components/ui/stat'
import { Segmented } from '@/components/ui/segmented'
import { Drawer } from '@/components/ui/drawer'
import { OptionalSection } from '@/components/ui/optional-section'
import type { MetricView, MonitorSearch } from '@/routes/admin.monitor'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { apiFetch, apiFetchRaw } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { errorRateTone, formatCount, formatMs, formatPercent } from './format'
import {
  MetricsOverviewCharts,
  NodesLoadChart,
  ProvidersTtftChart,
  RoutesVisualSection,
  type RouteSortKey,
} from './MetricsCharts'
import type { MetricsResp } from './types'

async function fetchRawPrometheus(): Promise<string> {
  const resp = await apiFetchRaw('/admin/monitor/metrics/raw')
  return resp.text()
}

const RAW_LINE_HEIGHT = 20
const RAW_OVERSCAN = 20

/// 虚拟按行滚动查看原始 Prometheus 指标（500 KB–数 MB 文本首开 <2 ms，消除同步换行排版阻塞）。
function RawPrometheusViewer({ text }: { text: string }) {
  const lines = useMemo(() => text.split('\n'), [text])
  const [scrollTop, setScrollTop] = useState(0)
  const viewportHeight = 560
  const totalHeight = lines.length * RAW_LINE_HEIGHT
  const start = Math.max(0, Math.floor(scrollTop / RAW_LINE_HEIGHT) - RAW_OVERSCAN)
  const visibleCount = Math.ceil(viewportHeight / RAW_LINE_HEIGHT) + RAW_OVERSCAN * 2
  const end = Math.min(lines.length, start + visibleCount)
  const slice = lines.slice(start, end).join('\n')

  return (
    <div
      className="h-[min(70dvh,560px)] overflow-auto rounded-lg bg-muted/60 font-mono text-xs"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div className="relative min-w-max p-3" style={{ height: totalHeight + 24 }}>
        <pre
          className="whitespace-pre"
          style={{
            lineHeight: `${RAW_LINE_HEIGHT}px`,
            transform: `translateY(${start * RAW_LINE_HEIGHT}px)`,
          }}
        >
          {slice}
        </pre>
      </div>
    </div>
  )
}

interface MetricsTabProps {
  interval: number | false
  search: MonitorSearch
  go: (next: MonitorSearch, action?: 'replace' | 'inspect') => void
}

export function MetricsTab({ interval, search, go }: MetricsTabProps) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const [showRaw, setShowRaw] = useState(false)
  const [expanded, setExpanded] = useState({ routes: false, upstream: false })
  const { view = 'pulse', mode: routeMetric = 'latency', role: routeRole = 'all', sort: routeSort = 'total' } = search
  const onView = (next: MetricView) => go({ ...search, view: next === 'pulse' ? undefined : next })
  const inspect = (next: MonitorSearch) => go(next, 'inspect')
  const compare = (sort: RouteSortKey) => inspect({ tab: 'metrics', view: 'routes', role: 'gateway',
    mode: sort === 'errors' || sort === 'total' ? 'status' : undefined, sort: sort === 'total' ? undefined : sort })
  const { copied, copy } = useCopy()

  const q = useQuery({
    queryKey: qk.monitorMetrics,
    queryFn: () => apiFetch<MetricsResp>('/admin/monitor/metrics'),
    refetchInterval: interval,
  })
  const rawQ = useQuery({
    queryKey: [...qk.monitorMetrics, 'raw'] as const,
    queryFn: fetchRawPrometheus,
    enabled: showRaw,
    refetchInterval: showRaw ? interval : false,
  })

  const filteredRoutes = useMemo(() => {
    const rawRoutes = q.data?.routes ?? []
    const byRole = routeRole === 'all' ? rawRoutes : rawRoutes.filter((r) => r.role === routeRole)
    if (routeSort === 'total') return byRole
    return [...byRole].sort((a, b) => {
      if (routeSort === 'errors') return b.s5xx - a.s5xx || b.s4xx - a.s4xx || b.total - a.total
      return (b.latency_ms[routeSort] ?? -1) - (a.latency_ms[routeSort] ?? -1) || b.total - a.total
    })
  }, [q.data?.routes, routeRole, routeSort])

  const maxRouteP95 = useMemo(
    () => Math.max(1, ...filteredRoutes.map((r) => r.latency_ms.p95 ?? 0)),
    [filteredRoutes],
  )
  const maxQualityCount = useMemo(
    () => Math.max(1, ...(q.data?.pool_quality_events ?? []).map((ev) => ev.count)),
    [q.data?.pool_quality_events],
  )
  const maxWorkerCount = useMemo(
    () => Math.max(1, ...(q.data?.worker_jobs ?? []).map((j) => j.total)),
    [q.data?.worker_jobs],
  )

  if (q.isPending) return <LoadingState />
  if (q.isError) return <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />

  const d = q.data
  const s = d.summary
  const time = dayjs(d.collected_at).format('HH:mm:ss')
  const settleTone = s.settle_shedding ? 'bad' : s.settle_backlog > 100 ? 'warn' : 'default'
  const errorTone = errorRateTone(s.gateway_5xx_rate)
  const subviews = (['pulse', 'upstream', 'routes', 'jobs', 'nodes'] as const).map(value => ({ value, label: t(`monitor:${value}`) }))
  const busy = settleTone !== 'default'
  const errorHigh = errorTone === 'bad' || errorTone === 'warn'
  const failoverSummary = t('monitor:metricsFailoverSub', {
    failovers: formatCount(s.upstream_failovers, locale), rate: d.source === 'local' ? '—' : formatCount(s.failovers_per_min, locale), quality: formatCount(s.pool_quality_events_total, locale),
  })
  return (
    <div className="flex min-w-0 flex-col gap-2.5" data-slot="runtime-metrics">
      <div className="flex min-w-0 items-center justify-between gap-1.5">
        <p className={cn('flex min-w-0 items-center gap-1.5 text-xs tabular-nums', d.source === 'local' ? 'text-warning-ink' : 'text-muted-foreground')}>
          {d.source === 'shared' ? t('monitor:metricsSourceShared', { count: d.node_count, time }) : t('monitor:metricsSourceLocal', { time })}
          {q.isFetching && <RotateCw className="size-3 shrink-0 animate-spin" aria-hidden />}
        </p>
        <Button size="sm" variant="ghost" className="shrink-0 text-xs text-muted-foreground max-md:min-h-11 max-sm:px-2" aria-haspopup="dialog"
          aria-label={t('monitor:metricsViewRaw')} onClick={() => setShowRaw(true)}>
          <Code2 className="size-4" aria-hidden /><span className="sm:hidden">Prometheus</span><span className="hidden sm:inline">{t('monitor:metricsViewRaw')}</span>
        </Button>
      </div>
      <Drawer open={showRaw} size="lg" title={t('monitor:metricsViewRaw')} description={t('monitor:metricsRawHint', { path: d.prometheus_path })}
        onClose={() => setShowRaw(false)} footer={<>
          <Button variant="ghost" onClick={() => setShowRaw(false)}>{t('monitor:metricsHideRaw')}</Button>
          <Button disabled={!rawQ.data || rawQ.isError} onClick={() => { if (rawQ.data) void copy(rawQ.data) }}>
            {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
            {copied ? t('monitor:metricsCopied') : t('monitor:metricsCopyRaw')}
          </Button>
        </>}>
        {rawQ.isPending ? <LoadingState /> : rawQ.isError ? <ErrorState message={describeError(rawQ.error)} onRetry={() => void rawQ.refetch()} /> : (
          <RawPrometheusViewer text={rawQ.data} />
        )}
      </Drawer>
      <section data-slot="metrics-core" aria-label={t('monitor:pulse')}
        className="grid min-w-0 grid-cols-2 gap-2 @min-[49rem]/monitor:grid-cols-4 @min-[49rem]/monitor:gap-3 [&>button]:min-w-0 [&>button]:[overflow-wrap:anywhere] [&>button]:max-sm:p-2.5">
        <Stat compact icon={Activity} layout="stacked" label={<>{t('monitor:metricsGatewayRps')}<span className="sr-only"> · {t('monitor:viewTraffic')}</span></>}
          onClick={() => inspect({ tab: 'trends', group: 'traffic' })}
          value={d.source === 'local' ? '—' : `${formatCount(s.gateway_rps, locale)} req/s`}
          sub={d.source === 'local' ? t('monitor:recentRatesMissing') : t('monitor:metricsConsoleRps', { rps: formatCount(s.console_rps, locale) })} />
        <Stat compact icon={s.gateway_5xx_rate == null ? Activity : errorHigh ? AlertTriangle : ShieldCheck} layout="stacked"
          label={<>{t('monitor:metricsError5xx')}<span className={errorHigh ? 'ml-2 font-medium text-primary-ink max-lg:sr-only' : 'sr-only'}>{t(errorHigh ? 'monitor:inspectErrors' : 'monitor:routeBreakdown')}</span></>}
          className={cn(errorTone === 'bad' && 'border-destructive-soft-border bg-destructive-soft/50', errorTone === 'warn' && 'border-warning-soft-border bg-warning-soft/50')}
          onClick={() => compare('errors')} tone={errorTone} value={formatPercent(s.gateway_5xx_rate, locale, 2)}
          sub={t('monitor:metricsError5xxSub', { errors: formatCount(s.gateway_5xx_total, locale), total: formatCount(s.gateway_requests_total, locale) })} />
        <Stat compact icon={Timer} layout="stacked" label={<>{t('monitor:gatewayP95')}<span className="sr-only"> · {t('monitor:viewSlow')}</span></>}
          onClick={() => compare('p95')} value={formatMs(s.recent_gw_p95_ms, locale)} sub={t('monitor:recentTtft', { ttft: formatMs(s.recent_ttft_p95_ms, locale) })} />
        <Stat compact icon={DatabaseZap} layout="stacked" label={<>{t('monitor:metricsSettlement')}<span className="sr-only"> · {t('monitor:viewNodes')}</span></>}
          className={cn(busy && (s.settle_shedding ? 'border-destructive-soft-border bg-destructive-soft/50' : 'border-warning-soft-border bg-warning-soft/50'))}
          onClick={() => inspect({ ...search, view: 'nodes' })} tone={settleTone}
          value={<span className="inline-flex flex-wrap items-center gap-1.5">{formatCount(s.settle_backlog, locale)}
            {busy && <Badge variant={s.settle_shedding ? 'destructive' : 'warning'}>{t(s.settle_shedding ? 'monitor:metricsShedding' : 'monitor:tone_warn')}</Badge>}
          </span>} sub={t('monitor:metricsSettleSub', { inFlight: formatCount(s.settle_in_flight, locale), p95: formatMs(s.settle_batch_duration_ms.p95, locale) })} />
      </section>
      <div data-slot="metric-navigation" className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <Segmented size="sm" dataSlot="metric-views" className="[&_button]:scroll-mt-20" ariaLabel={t('monitor:diagnosis')} options={subviews} value={view} onChange={onView} />
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
          {busy && view !== 'jobs' && <Button size="sm" variant="outline" className="text-warning-ink max-md:h-11" onClick={() => inspect({ ...search, view: 'jobs' })}>{t('monitor:inspectJobs')}</Button>}
          {view === 'pulse' && <span>{t('monitor:metricsInFlight')} <b className="text-foreground">{formatCount(s.gateway_in_flight + s.console_in_flight, locale)}</b> · {t('monitor:metricsInFlightSub', { gw: formatCount(s.gateway_in_flight, locale), console: formatCount(s.console_in_flight, locale) })}</span>}
        </div>
      </div>
      {view === 'pulse' && <>
        <MetricsOverviewCharts summary={s} routes={d.routes} locale={locale}
          ranking={search.rank ?? (errorHigh ? 'errors' : 'total')} onRank={rank => go({ ...search, rank }, 'replace')}
          onCompare={compare} onTrends={() => inspect({ tab: 'trends', group: 'traffic' })} />
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <span>{failoverSummary}</span>
          {!busy && <Button variant="ghost" size="sm" className="text-primary-ink max-md:h-11" onClick={() => inspect({ ...search, view: 'jobs' })}>{t('monitor:inspectJobs')}</Button>}
        </div>
      </>}
      {view === 'upstream' && <Card className="min-w-0 motion-safe:animate-panel-enter">
        <CardHeader>
          <CardTitle className="text-base">{t('monitor:metricsProvidersTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          {d.providers.length === 0 ? (
            <EmptyState title={t('monitor:metricsNoProviders')} />
          ) : (
            <>
              <ProvidersTtftChart providers={d.providers} locale={locale} />
              <OptionalSection id="provider-metrics" title={t('monitor:details', { n: d.providers.length })} summary={t('monitor:metricsOutcomes')}
                defaultOpen={expanded.upstream} onOpenChange={upstream => setExpanded(prev => ({ ...prev, upstream }))}>
              <Table dense className="tabular-nums" aria-label={t('monitor:metricsProvidersTitle')}>
                <THead>
                  <Tr>
                    <Th>{t('monitor:metricsProvider')}</Th>
                    <Th numeric>{t('monitor:metricsRequests')}</Th>
                    <Th numeric>{t('monitor:metricsSuccessRate')}</Th>
                    <Th numeric>TTFT P50</Th>
                    <Th numeric>TTFT P95</Th>
                    <Th numeric>TTFT P99</Th>
                    <Th>{t('monitor:metricsOutcomes')}</Th>
                  </Tr>
                </THead>
                <TBody>
                  {d.providers.map((p) => (
                    <Tr key={p.provider}>
                      <Td className="font-mono text-xs font-medium">{p.provider}</Td>
                      <Td numeric>{formatCount(p.total, locale)}</Td>
                      <Td numeric>
                        {p.success_ratio == null ? (
                          '—'
                        ) : (
                          <div className="inline-flex items-center justify-end gap-2">
                            <span className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-muted sm:inline-block">
                              <span
                                className={cn(
                                  'block h-full rounded-full',
                                  p.success_ratio >= 98
                                    ? 'bg-success'
                                    : p.success_ratio >= 90
                                      ? 'bg-warning'
                                      : 'bg-destructive',
                                )}
                                style={{ width: `${Math.min(100, Math.max(0, p.success_ratio))}%` }}
                              />
                            </span>
                            <Badge variant={p.success_ratio >= 98 ? 'success' : p.success_ratio >= 90 ? 'warning' : 'destructive'}>
                              {formatPercent(p.success_ratio, locale)}
                            </Badge>
                          </div>
                        )}
                      </Td>
                      <Td numeric>{formatMs(p.ttft_ms.p50, locale)}</Td>
                      <Td numeric>{formatMs(p.ttft_ms.p95, locale)}</Td>
                      <Td numeric>{formatMs(p.ttft_ms.p99, locale)}</Td>
                      <Td className="text-xs text-muted-foreground">
                        {Object.entries(p.outcomes)
                          .map(([k, v]) => `${k}:${formatCount(v, locale)}`)
                          .join(' · ')}
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
              </OptionalSection>
            </>
          )}
        </CardContent>
      </Card>}

      {view === 'routes' && <Card className="min-w-0 scroll-mt-16 motion-safe:animate-panel-enter">
        <CardHeader className="px-3 pt-3 pb-1 sm:px-4">
          <CardTitle className="text-[15px]">{t('monitor:metricsRoutesTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="p-3 sm:px-4">
          {d.routes.length === 0 ? (
            <EmptyState title={t('monitor:metricsNoRoutes')} />
          ) : (
            <>
              <RoutesVisualSection
                routes={filteredRoutes}
                metric={routeMetric}
                onMetricChange={mode => go({ ...search, mode: mode === 'latency' ? undefined : mode }, 'replace')}
                roleFilter={routeRole}
                onRoleFilterChange={role => go({ ...search, role: role === 'all' ? undefined : role }, 'replace')}
                sortBy={routeSort}
                onSortByChange={sort => go({ ...search, sort: sort === 'total' ? undefined : sort }, 'replace')}
                locale={locale}
              />
              {filteredRoutes.length === 0 ? (
                <EmptyState title={t('monitor:metricsNoRoutes')} />
              ) : (
                <OptionalSection id="route-metrics" title={t('monitor:details', { n: filteredRoutes.length })} summary=""
                  defaultOpen={expanded.routes} onOpenChange={routes => setExpanded(prev => ({ ...prev, routes }))}>
                <Table dense className="tabular-nums" aria-label={t('monitor:metricsRoutesTitle')}>
                  <THead>
                    <Tr>
                      <Th>{t('monitor:metricsRole')}</Th>
                      <Th>{t('monitor:metricsRoute')}</Th>
                      <Th numeric>{t('monitor:metricsRequests')}</Th>
                      <Th numeric>2xx / 4xx / 5xx</Th>
                      <Th numeric>{t('monitor:metricsAvg')}</Th>
                      <Th numeric>P50</Th>
                      <Th numeric>P95</Th>
                      <Th numeric>P99</Th>
                    </Tr>
                  </THead>
                  <TBody>
                    {filteredRoutes.map((r) => {
                      const statusTotal = r.s2xx + r.s4xx + r.s5xx
                      const p95Pct = r.latency_ms.p95 != null ? Math.min(100, (r.latency_ms.p95 / maxRouteP95) * 100) : 0
                      return (
                        <Tr key={`${r.role}:${r.route}`}>
                          <Td>
                            <Badge variant={r.role === 'gateway' ? 'default' : 'muted'}>{r.role}</Badge>
                          </Td>
                          <Td className="max-w-64 truncate font-mono text-xs" title={r.route}>
                            {r.route}
                          </Td>
                          <Td numeric>{formatCount(r.total, locale)}</Td>
                          <Td numeric className="text-xs">
                            <div className="flex flex-col items-end gap-1">
                              <div>
                                <span className="text-success-ink">{formatCount(r.s2xx, locale)}</span>
                                {' / '}
                                <span className="text-warning-ink">{formatCount(r.s4xx, locale)}</span>
                                {' / '}
                                <span className={r.s5xx > 0 ? 'font-medium text-destructive-ink' : 'text-muted-foreground'}>
                                  {formatCount(r.s5xx, locale)}
                                </span>
                              </div>
                              {statusTotal > 0 && (
                                <span className="flex h-1 w-20 overflow-hidden rounded-full bg-muted">
                                  {r.s2xx > 0 && <span className="h-full bg-success" style={{ width: `${(r.s2xx / statusTotal) * 100}%` }} />}
                                  {r.s4xx > 0 && <span className="h-full bg-warning" style={{ width: `${(r.s4xx / statusTotal) * 100}%` }} />}
                                  {r.s5xx > 0 && <span className="h-full bg-destructive" style={{ width: `${(r.s5xx / statusTotal) * 100}%` }} />}
                                </span>
                              )}
                            </div>
                          </Td>
                          <Td numeric>{formatMs(r.latency_ms.avg, locale)}</Td>
                          <Td numeric>{formatMs(r.latency_ms.p50, locale)}</Td>
                          <Td numeric>
                            <div className="flex flex-col items-end gap-1">
                              <span>{formatMs(r.latency_ms.p95, locale)}</span>
                              {r.latency_ms.p95 != null && (
                                <span className="block h-1 w-14 overflow-hidden rounded-full bg-muted">
                                  <span
                                    className="block h-full rounded-full bg-chart-3"
                                    style={{ width: `${Math.max(4, p95Pct)}%` }}
                                  />
                                </span>
                              )}
                            </div>
                          </Td>
                          <Td numeric>{formatMs(r.latency_ms.p99, locale)}</Td>
                        </Tr>
                      )
                    })}
                  </TBody>
                </Table>
                </OptionalSection>
              )}
            </>
          )}
        </CardContent>
      </Card>}

      {view === 'jobs' && <div className="grid min-w-0 gap-3 motion-safe:animate-panel-enter @min-[52rem]/monitor:grid-cols-2">
        <div className="col-span-full flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-border bg-card px-4 py-2 text-xs text-muted-foreground tabular-nums">
          <span>{failoverSummary}</span>
          <Button size="sm" variant="ghost" className="text-primary-ink max-md:h-11" onClick={() => inspect({ tab: 'trends', group: 'delivery' })}>{t('monitor:viewDelivery')}</Button>
          <span>{t('monitor:metricsRoutingInv', { local: formatCount(s.routing_invalidations_local, locale), broadcast: formatCount(s.routing_invalidations_broadcast, locale) })}</span>
          <span>{t('monitor:metricsSettleBatches', { ok: formatCount(s.settle_batches_ok, locale), fallback: formatCount(s.settle_batches_fallback, locale), size: formatCount(s.settle_batch_size.avg, locale) })}</span>
        </div>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="text-base">{t('monitor:metricsPoolQualityTitle')}</CardTitle>
          </CardHeader>
          <CardContent>
            {d.pool_quality_events.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('monitor:metricsNoPoolQuality')}</p>
            ) : (
              <Table dense className="tabular-nums" aria-label={t('monitor:metricsPoolQualityTitle')}>
                <THead>
                  <Tr>
                    <Th>{t('monitor:metricsPool')}</Th>
                    <Th>{t('monitor:metricsAction')}</Th>
                    <Th numeric>{t('monitor:metricsCount')}</Th>
                  </Tr>
                </THead>
                <TBody>
                  {d.pool_quality_events.map((ev) => (
                    <Tr key={`${ev.pool}:${ev.action}`}>
                      <Td className="font-mono text-xs">{ev.pool}</Td>
                      <Td>
                        <Badge variant={ev.action.includes('eject') ? 'destructive' : 'warning'}>{ev.action}</Badge>
                      </Td>
                      <Td numeric>
                        <div className="inline-flex items-center justify-end gap-2">
                          <span className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-muted sm:inline-block">
                            <span
                              className={cn(
                                'block h-full rounded-full',
                                ev.action.includes('eject') ? 'bg-destructive' : 'bg-warning',
                              )}
                              style={{ width: `${Math.max(8, (ev.count / maxQualityCount) * 100)}%` }}
                            />
                          </span>
                          <span>{formatCount(ev.count, locale)}</span>
                        </div>
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="text-base">{t('monitor:metricsWorkerTitle')}</CardTitle>
          </CardHeader>
          <CardContent>
            {d.worker_jobs.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('monitor:metricsNoWorker')}</p>
            ) : (
              <Table dense className="tabular-nums" aria-label={t('monitor:metricsWorkerTitle')}>
                <THead>
                  <Tr>
                    <Th>{t('monitor:metricsJob')}</Th>
                    <Th numeric>{t('monitor:metricsCount')}</Th>
                    <Th>{t('monitor:metricsOutcomes')}</Th>
                  </Tr>
                </THead>
                <TBody>
                  {d.worker_jobs.map((j) => (
                    <Tr key={j.job}>
                      <Td className="font-mono text-xs">{j.job}</Td>
                      <Td numeric>
                        <div className="inline-flex items-center justify-end gap-2">
                          <span className="hidden h-1.5 w-14 overflow-hidden rounded-full bg-muted sm:inline-block">
                            <span
                              className="block h-full rounded-full bg-chart-1"
                              style={{ width: `${Math.max(8, (j.total / maxWorkerCount) * 100)}%` }}
                            />
                          </span>
                          <span>{formatCount(j.total, locale)}</span>
                        </div>
                      </Td>
                      <Td className="text-xs text-muted-foreground">
                        {Object.entries(j.outcomes)
                          .map(([k, v]) => `${k}:${formatCount(v, locale)}`)
                          .join(' · ')}
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>}

      {view === 'nodes' && <Card className="min-w-0 motion-safe:animate-panel-enter">
        <CardHeader>
          <CardTitle className="text-base">{t('monitor:metricsNodesTitle')}</CardTitle>
          <p className="text-xs text-muted-foreground">{t('monitor:metricsInFlight')} {formatCount(s.gateway_in_flight + s.console_in_flight, locale)} · {t('monitor:metricsInFlightSub', { gw: formatCount(s.gateway_in_flight, locale), console: formatCount(s.console_in_flight, locale) })}</p>
        </CardHeader>
        <CardContent>
          {d.nodes.length === 0 ? <EmptyState title={t('monitor:noNodes')} /> : <>
          <NodesLoadChart nodes={d.nodes} locale={locale} />
          <Table dense className="tabular-nums" aria-label={t('monitor:metricsNodesTitle')}>
            <THead>
              <Tr>
                <Th>{t('monitor:metricsNode')}</Th>
                <Th>{t('monitor:metricsRole')}</Th>
                <Th numeric>RPS</Th>
                <Th numeric>{t('monitor:metricsInFlight')}</Th>
                <Th numeric>{t('monitor:metricsPgPool')}</Th>
                <Th numeric>{t('monitor:metricsPricebook')}</Th>
                <Th numeric>{t('monitor:metricsSettlement')}</Th>
                <Th numeric>{t('monitor:metricsCaches')}</Th>
              </Tr>
            </THead>
            <TBody>
              {d.nodes.map((n) => {
                const pgPct =
                  n.runtime.pg_pool_size > 0
                    ? Math.min(100, (n.runtime.pg_pool_active / n.runtime.pg_pool_size) * 100)
                    : 0
                return (
                  <Tr key={`${n.node}:${n.role}`}>
                    <Td className="font-mono text-xs">{n.node}</Td>
                    <Td>
                      <Badge variant="muted">{n.role}</Badge>
                    </Td>
                    <Td numeric>{d.source === 'local' ? '—' : formatCount(n.gateway_rps + n.console_rps, locale)}</Td>
                    <Td numeric>{formatCount(n.in_flight, locale)}</Td>
                    <Td numeric className="text-xs">
                      <div className="flex flex-col items-end gap-1">
                        <span>
                          {n.runtime.pg_pool_active} / {n.runtime.pg_pool_size}
                        </span>
                        {n.runtime.pg_pool_size > 0 && (
                          <span className="block h-1 w-14 overflow-hidden rounded-full bg-muted">
                            <span
                              className={cn(
                                'block h-full rounded-full',
                                pgPct >= 85 ? 'bg-destructive' : pgPct >= 65 ? 'bg-warning' : 'bg-success',
                              )}
                              style={{ width: `${Math.max(4, pgPct)}%` }}
                            />
                          </span>
                        )}
                      </div>
                    </Td>
                    <Td numeric>#{n.runtime.pricebook_epoch}</Td>
                    <Td numeric>
                      {n.runtime.settle_backlog}
                      {n.runtime.settle_shedding && (
                        <Badge variant="destructive" className="ml-1.5">
                          {t('monitor:metricsShedding')}
                        </Badge>
                      )}
                    </Td>
                    <Td numeric className="text-xs text-muted-foreground">
                      {n.runtime.caches.models} / {n.runtime.caches.candidates} / {n.runtime.caches.pool_policies}
                    </Td>
                  </Tr>
                )
              })}
            </TBody>
          </Table>
          </>}
        </CardContent>
      </Card>}
    </div>
  )
}
