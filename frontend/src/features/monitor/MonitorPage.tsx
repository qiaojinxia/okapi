import { useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { Activity, Cpu, Gauge, HardDrive, MemoryStick, Network, RotateCw, ScrollText, TrendingUp } from 'lucide-react'
import { lazy, memo, Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { PageHeader } from '@/components/ui/page'
import { SearchInput } from '@/components/ui/search-input'
import { Segmented } from '@/components/ui/segmented'
import { Stat } from '@/components/ui/stat'
import { OptionalSection } from '@/components/ui/optional-section'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { Tabs } from '@/components/ui/tabs'
import { TimeChart, type ChartPoint } from '@/components/ui/time-chart'
import { apiFetch } from '@/lib/api'
import { chartColor } from '@/lib/chart'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { byteScale, formatBytes, formatCount, formatMs, formatPercent, formatRate, formatUptime, ratio, usageTone } from './format'
import { getRouteApi } from '@tanstack/react-router'
import type { MonitorSearch, MonitorTab, TrendGroup } from '@/routes/admin.monitor'
import type { LogEntry, LogsResp, Overview, Probe, Sample, TableSize } from './types'

// 指标页引入 Recharts 图表集，按页签懒加载，避免打开默认「概览」时下载整套图表依赖。
const MetricsTab = lazy(() => import('./MetricsTab').then((mod) => ({ default: mod.MetricsTab })))

const routeApi = getRouteApi('/admin/monitor')
const REFRESH = [0, 10, 30] as const

/// 运维监控：服务器压力、中间件占用、24 小时趋势、告警日志。只看不改——会改数据的
/// 运维动作在「运维操作」页。服务器数字是控制台所在机器的（单机部署即整台机器），
/// 趋势由 worker 每分钟采一次。
export function MonitorPage() {
  const { t } = useTranslation()
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const tab: MonitorTab = search.tab ?? 'overview'
  const go = (next: MonitorSearch, action?: 'replace' | 'inspect') => {
    void navigate({ search: next, replace: action === 'replace', resetScroll: false }).then(() => {
      if (action !== 'inspect') return
      const target = next.tab === 'metrics' ? '[data-slot=metric-views] [aria-pressed=true]' : '#monitor-tabs [aria-selected=true]'
      const entry = document.querySelector<HTMLElement>(target)
      entry?.focus({ preventScroll: true })
      entry?.scrollIntoView({ block: window.matchMedia('(width < 40rem)').matches ? 'start' : 'nearest', inline: 'nearest' })
    })
  }
  const setTab = (next: MonitorTab) => go(next === 'overview' ? {} : { tab: next })
  const [refresh, setRefresh] = useState<(typeof REFRESH)[number]>(10)
  const interval = refresh === 0 ? false : refresh * 1000

  const items = [
    { id: 'overview', label: t('monitor:tabOverview'), icon: Gauge },
    { id: 'metrics', label: t('monitor:tabMetrics'), icon: Activity },
    { id: 'trends', label: t('monitor:tabTrends'), icon: TrendingUp },
    { id: 'logs', label: t('monitor:tabLogs'), icon: ScrollText },
  ]
  return (
    <div className="@container/monitor flex min-w-0 flex-col gap-2 md:gap-2.5 max-md:[&_summary]:min-h-11 max-md:[&_summary]:items-center max-md:[&_summary]:py-1">
      <PageHeader
        title={t('monitor:title')}
        className="flex-row flex-wrap items-center justify-between gap-2"
        action={
          <div className="inline-flex min-w-0 max-w-full items-center gap-2">
            <span className="hidden text-xs text-muted-foreground sm:inline">{t('monitor:autoRefresh')}</span>
            <Segmented
              size="sm"
              ariaLabel={t('monitor:autoRefresh')}
              value={refresh}
              onChange={setRefresh}
              options={REFRESH.map(s => ({ value: s, label: s === 0 ? t('monitor:refreshOff') : t('monitor:refreshEvery', { s }) }))}
            />
          </div>
        }
      />
      <Tabs id="monitor-tabs" variant="underline" ariaLabel={t('monitor:title')} items={items} active={tab} onChange={(id) => setTab(id as MonitorTab)}
        className="[&_[role=tab]]:scroll-mt-20 max-sm:[&_[role=tab]]:px-2 max-sm:[&_[role=tab]]:text-[13px] max-sm:[&_[role=tab]_svg]:hidden" />
      {tab === 'overview' && <OverviewTab interval={interval} onLogs={() => go({ tab: 'logs' }, 'inspect')} />}
      {tab === 'metrics' && (
        <Suspense fallback={<LoadingState />}>
          <MetricsTab interval={interval} search={search} go={go} />
        </Suspense>
      )}
      {tab === 'trends' && <TrendsTab interval={interval} search={search} onChange={patch => go({ ...search, ...patch }, 'replace')} />}
      {tab === 'logs' && <LogsTab interval={interval} />}
    </div>
  )
}

function OverviewTab({ interval, onLogs }: { interval: number | false; onLogs: () => void }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const q = useQuery({
    queryKey: qk.monitorOverview,
    queryFn: () => apiFetch<Overview>('/admin/monitor/overview'),
    refetchInterval: interval,
  })
  if (q.isPending) return <LoadingState />
  if (q.isError) return <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
  const d = q.data
  const { host, rates } = d
  const memUsed = host.memory ? host.memory.total_bytes - host.memory.available_bytes : null
  const memPct = ratio(memUsed, host.memory?.total_bytes)
  const diskUsed = host.disk ? host.disk.total_bytes - host.disk.free_bytes : null
  const diskPct = ratio(diskUsed, host.disk?.total_bytes)
  const loadPct = host.load && host.cpus ? (host.load[0] / host.cpus) * 100 : null
  const na = t('monitor:unsupported')
  const failed = (['postgres', 'redis', 'clickhouse', 'nats'] as const)
    .filter(key => d[key].configured !== false && !d[key].ok)
    .map(key => ({ postgres: 'PostgreSQL', redis: 'Redis', clickhouse: 'ClickHouse', nats: 'NATS' })[key])
  const chDisk = d.clickhouse.disks?.[0]
  const high = [
    { label: t('monitor:disk'), value: diskPct },
    { label: t('monitor:cpu'), value: rates.cpu_percent },
    { label: t('monitor:memory'), value: memPct },
    { label: `PostgreSQL · ${t('monitor:connections')}`, value: d.postgres.ok ? ratio(d.postgres.connections, d.postgres.max_connections) : null },
    { label: `Redis · ${t('monitor:memory')}`, value: d.redis.ok ? ratio(d.redis.used_memory, d.redis.maxmemory) : null },
    { label: `ClickHouse · ${t('monitor:disk')}`, value: d.clickhouse.ok && chDisk?.total_bytes && chDisk.free_bytes != null ? ratio(chDisk.total_bytes - chDisk.free_bytes, chDisk.total_bytes) : null },
    { label: `NATS · ${t('monitor:jsStorage')}`, value: d.nats.ok ? ratio(d.nats.jetstream?.storage_bytes, d.nats.jetstream?.max_storage) : null },
  ].filter(item => ['warn', 'bad'].includes(usageTone(item.value))).sort((a, b) => Number(b.value) - Number(a.value))
  const jetStreamWarning = d.nats.configured !== false && d.nats.ok && d.nats.jetstream?.error ? t('monitor:jetStreamFailed') : undefined
  const critical = failed.length > 0 || high.some(item => usageTone(item.value) === 'bad')

  return (
    <div className="flex min-w-0 flex-col gap-3" data-slot="monitor-overview">
      {(failed.length > 0 || high.length > 0 || jetStreamWarning) && <div data-slot="monitor-attention" className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-3 py-2 text-sm',
        critical ? 'border-destructive-soft-border bg-destructive-soft text-destructive-ink' : 'border-warning-soft-border bg-warning-soft text-warning-ink',
      )}>
        <strong className="font-semibold">{t('monitor:healthCheck')}</strong>
        {failed.length > 0 && <span>{failed.join(' · ')} · {t('monitor:unreachable')}</span>}
        {jetStreamWarning && <span>{jetStreamWarning}</span>}
        {high.map(item => <span key={item.label}>{item.label} · {t(`monitor:tone_${usageTone(item.value)}`)}</span>)}
        <Button size="sm" variant="ghost" className="ml-auto text-inherit max-md:h-11" onClick={onLogs}>{t('monitor:warningLogs')}</Button>
      </div>}
      <section aria-labelledby="monitor-host" className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="monitor-host" className="text-sm font-semibold">{t('monitor:hostTitle')}</h2>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>{t('monitor:hostMeta', { node: d.node, time: dayjs(d.collected_at).format('HH:mm:ss') })}</span>
            {host.uptime_secs != null && <span>{t('monitor:upFor', { v: formatUptime(host.uptime_secs, t) })}</span>}
            {q.isFetching && <RotateCw className="size-3 animate-spin" aria-hidden />}
          </div>
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-2 @min-[49rem]/monitor:grid-cols-4 @min-[49rem]/monitor:gap-3 [&>div]:min-w-0 [&>div]:[overflow-wrap:anywhere]">
          <Stat compact icon={Cpu} layout="stacked" label={t('monitor:cpu')} tone={usageTone(rates.cpu_percent)} value={rates.cpu_percent == null ? na : formatPercent(rates.cpu_percent, locale)}
            sub={<UsageSub text={host.cpus ? t('monitor:cores', { n: host.cpus }) : ''} percent={rates.cpu_percent} />} />
          <Stat compact icon={MemoryStick} layout="stacked" label={t('monitor:memory')} tone={usageTone(memPct)} value={memPct == null ? na : formatPercent(memPct, locale)}
            sub={<UsageSub text={host.memory ? `${formatBytes(memUsed, locale)} / ${formatBytes(host.memory.total_bytes, locale)}` : ''} percent={memPct} />} />
          <Stat compact icon={HardDrive} layout="stacked" label={t('monitor:disk')} tone={usageTone(diskPct)} value={diskPct == null ? na : formatPercent(diskPct, locale)}
            sub={<UsageSub text={host.disk ? t('monitor:freeOf', { free: formatBytes(host.disk.free_bytes, locale), total: formatBytes(host.disk.total_bytes, locale) }) : ''} percent={diskPct} />} />
          <Stat compact icon={Network} layout="stacked" label={t('monitor:network')} value={rates.net_rx_bps == null ? na : `↓ ${formatRate(rates.net_rx_bps, locale)}`}
            sub={rates.net_tx_bps == null ? undefined : `↑ ${formatRate(rates.net_tx_bps, locale)}`} />
        </div>
        <div className="min-w-0 border-t border-border">
          <OptionalSection id="host-details" title={t('monitor:hostDetails')} summary={t('monitor:loadNotes')}>
            <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
              <Kv label={t('monitor:load')} value={host.load ? `${host.load.map((l) => l.toFixed(2)).join(' / ')}${loadPct == null ? '' : ` · ${t('monitor:perCore', { v: formatPercent(loadPct, locale, 0) })}`}` : na} />
              <Kv label={t('monitor:swap')} value={host.memory?.swap_total_bytes ? t('monitor:usedOf', { used: formatBytes(host.memory.swap_total_bytes - host.memory.swap_free_bytes, locale), total: formatBytes(host.memory.swap_total_bytes, locale) }) : '—'} />
              <Kv label={t('monitor:processRss')} value={host.process ? `${formatBytes(host.process.rss_bytes, locale)} · ${t('monitor:threads', { n: host.process.threads })}${host.process.open_fds == null ? '' : ` · ${t('monitor:fds', { n: host.process.open_fds })}`}` : na} />
            </dl>
          </OptionalSection>
        </div>
      </section>

      <section aria-labelledby="monitor-mid" className="flex min-w-0 flex-col gap-2">
        <h2 id="monitor-mid" className="text-sm font-semibold">{t('monitor:middlewareTitle')}</h2>
        <div className="grid items-start gap-3 @min-[46rem]/monitor:grid-cols-2">
          <ProbeCard name="PostgreSQL" probe={d.postgres} version={d.postgres.version} uptime={d.postgres.uptime_secs}
            meter={{ label: t('monitor:connections'), used: d.postgres.connections, total: d.postgres.max_connections, text: `${d.postgres.connections ?? '—'} / ${d.postgres.max_connections ?? '—'}` }}
            rows={[
              [t('monitor:pgActive'), `${formatCount(d.postgres.active, locale)} · ${t('monitor:pgIdleTx', { n: d.postgres.idle_in_transaction ?? '—' })}`],
              [t('monitor:pool'), d.postgres.pool ? t('monitor:poolValue', d.postgres.pool) : '—'],
              [t('monitor:dbSize'), formatBytes(d.postgres.database_bytes, locale)],
              [t('monitor:cacheHit'), d.postgres.cache_hit_ratio == null ? '—' : formatPercent(d.postgres.cache_hit_ratio * 100, locale, 2)],
              [t('monitor:longestQuery'), d.postgres.longest_query_secs == null ? '—' : t('monitor:seconds', { n: d.postgres.longest_query_secs.toFixed(1) })],
              [t('monitor:deadlocks'), formatCount(d.postgres.deadlocks, locale)],
            ]}
            tables={d.postgres.tables} />
          <ProbeCard name="Redis" probe={d.redis} version={d.redis.version} uptime={d.redis.uptime_secs}
            meter={d.redis.maxmemory ? { label: t('monitor:memory'), used: d.redis.used_memory, total: d.redis.maxmemory, text: t('monitor:usedOf', { used: formatBytes(d.redis.used_memory, locale), total: formatBytes(d.redis.maxmemory, locale) }) } : undefined}
            rows={[
              [t('monitor:memory'), d.redis.maxmemory ? `${formatBytes(d.redis.used_memory, locale)}` : t('monitor:redisNoLimit', { used: formatBytes(d.redis.used_memory, locale) })],
              [t('monitor:redisRss'), `${formatBytes(d.redis.used_memory_rss, locale)} · ${t('monitor:fragmentation', { n: d.redis.fragmentation_ratio ?? '—' })}`],
              [t('monitor:clients'), formatCount(d.redis.clients, locale)],
              [t('monitor:opsPerSec'), formatCount(d.redis.ops_per_sec, locale)],
              [t('monitor:keys'), formatCount(d.redis.keys, locale)],
              [t('monitor:hitRatio'), d.redis.hit_ratio == null ? '—' : formatPercent(d.redis.hit_ratio * 100, locale)],
              [t('monitor:evicted'), formatCount(d.redis.evicted_keys, locale)],
              [t('monitor:persistence'), d.redis.rdb_last_bgsave_status ?? '—'],
            ]} />
          <ProbeCard name="ClickHouse" probe={d.clickhouse} version={d.clickhouse.version} uptime={d.clickhouse.uptime_secs}
            meter={(() => {
              const disk = d.clickhouse.disks?.[0]
              if (!disk?.total_bytes || disk.free_bytes == null) return undefined
              return { label: t('monitor:disk'), used: disk.total_bytes - disk.free_bytes, total: disk.total_bytes, text: t('monitor:freeOf', { free: formatBytes(disk.free_bytes, locale), total: formatBytes(disk.total_bytes, locale) }) }
            })()}
            rows={[
              [t('monitor:memory'), formatBytes(d.clickhouse.memory_resident, locale)],
              [t('monitor:dbSize'), `${formatBytes(d.clickhouse.database_bytes, locale)} · ${t('monitor:parts', { n: d.clickhouse.parts ?? '—' })}`],
              [t('monitor:runningQueries'), formatCount(d.clickhouse.queries, locale)],
              [t('monitor:connections'), `TCP ${formatCount(d.clickhouse.tcp_connections, locale)} · HTTP ${formatCount(d.clickhouse.http_connections, locale)}`],
              [t('monitor:merges'), formatCount(d.clickhouse.background_merges, locale)],
            ]}
            tables={d.clickhouse.tables} />
          <ProbeCard name="NATS" probe={d.nats} version={d.nats.version} warning={jetStreamWarning}
            meter={d.nats.jetstream?.max_storage ? { label: t('monitor:jsStorage'), used: d.nats.jetstream.storage_bytes, total: d.nats.jetstream.max_storage, text: formatBytes(d.nats.jetstream.storage_bytes, locale) } : undefined}
            rows={[
              [t('monitor:natsState'), d.nats.state ?? '—'],
              [t('monitor:jsStorage'), d.nats.jetstream?.error ? d.nats.jetstream.error : `${formatBytes(d.nats.jetstream?.storage_bytes, locale)} · ${t('monitor:jsMemory', { v: formatBytes(d.nats.jetstream?.memory_bytes, locale) })}`],
              [t('monitor:jsStreams'), `${formatCount(d.nats.jetstream?.streams, locale)} · ${t('monitor:jsConsumers', { n: d.nats.jetstream?.consumers ?? '—' })}`],
              [t('monitor:natsTraffic'), `↓ ${formatBytes(d.nats.in_bytes, locale)} · ↑ ${formatBytes(d.nats.out_bytes, locale)}`],
              [t('monitor:reconnects'), formatCount(d.nats.reconnects, locale)],
            ]}
            tables={d.nats.streams?.map((s) => ({ name: s.name, bytes: s.bytes, rows: s.messages }))} />
        </div>
      </section>
    </div>
  )
}

/// 占用条 + 状态文字：颜色按状态，旁边恒有「正常 / 偏高 / 告急」——状态不只靠颜色表达。
function UsageSub({ text, percent }: { text: string; percent: number | null | undefined }) {
  const { t } = useTranslation()
  const tone = usageTone(percent)
  const clamped = Math.max(0, Math.min(100, percent ?? 0))
  return (
    <span className="flex w-full flex-col gap-1.5">
      {text && <span>{text}</span>}
      {percent != null && (
        <span className="flex items-center gap-2">
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped)} aria-label={t('monitor:usage')}>
            <span className={cn('block h-full rounded-full', toneBg(tone))} style={{ width: `${clamped}%` }} />
          </span>
          <span className={cn('shrink-0 text-[11px]', tone === 'bad' ? 'text-destructive-ink' : tone === 'warn' ? 'text-warning-ink' : 'text-muted-foreground')}>{t(`monitor:tone_${tone}`)}</span>
        </span>
      )}
    </span>
  )
}

function toneBg(tone: ReturnType<typeof usageTone>): string {
  return tone === 'bad' ? 'bg-destructive' : tone === 'warn' ? 'bg-warning' : 'bg-success'
}

function Kv({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 py-1 sm:justify-start">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 font-medium tabular-nums [overflow-wrap:anywhere]">{value}</dd>
    </div>
  )
}

function ProbeCard({ name, probe, warning, version, uptime, meter, rows, tables }: {
  name: string
  probe: Probe
  warning?: string
  version?: string
  uptime?: number
  meter?: { label: string; used: number | null | undefined; total: number | null | undefined; text: string }
  rows: [string, React.ReactNode][]
  tables?: TableSize[]
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const status = probe.configured === false
    ? <Badge variant="muted" dot>{t('monitor:notConfigured')}</Badge>
    : !probe.ok ? <Badge variant="destructive" dot>{t('monitor:unreachable')}</Badge>
      : warning ? <Badge variant="warning" dot>{warning}</Badge> : <Badge variant="success" dot>{t('monitor:healthy')}</Badge>
  const pct = meter ? ratio(meter.used, meter.total) : null
  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-1">
        <CardTitle className="flex flex-wrap items-center gap-2 text-sm">{name}{status}</CardTitle>
        {probe.ok && <span className="text-xs text-muted-foreground">{[version && `v${version}`, uptime != null && t('monitor:upFor', { v: formatUptime(uptime, t) })].filter(Boolean).join(' · ')}</span>}
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-2 px-4 pt-2 pb-3">
        {probe.configured === false ? <p className="text-xs leading-5 text-muted-foreground">{t('monitor:notConfiguredHint')}</p>
          : !probe.ok ? <p className="text-sm text-destructive-ink [overflow-wrap:anywhere]">{t('monitor:probeFailed', { error: probe.error ?? '—' })}</p>
            : <>
              {meter && pct != null ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <span className="text-muted-foreground">{meter.label}</span>
                    <span className="font-medium tabular-nums">{meter.text} · {formatPercent(pct, locale)} · {t(`monitor:tone_${usageTone(pct)}`)}</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(pct))} aria-label={meter.label}>
                    <div className={cn('h-full rounded-full', toneBg(usageTone(pct)))} style={{ width: `${Math.min(100, pct)}%` }} />
                  </div>
                </div>
              ) : <dl className="text-xs"><Kv label={rows[0][0]} value={rows[0][1]} /></dl>}
              <OptionalSection id={`probe-${name}`} title={t('monitor:probeDetails', { name })} summary="">
              <dl className="grid gap-x-4 text-xs sm:grid-cols-2">
                {rows.slice(pct == null ? 1 : 0).map(([label, value]) => <Kv key={label} label={label} value={value} />)}
              </dl>
              {tables && tables.length > 0 && (
                <Table dense aria-label={t('monitor:largestTables', { name })} className="tabular-nums">
                  <THead><Tr><Th>{t('monitor:tableName')}</Th><Th numeric>{t('monitor:tableRows')}</Th><Th numeric>{t('monitor:tableSize')}</Th></Tr></THead>
                  <TBody>{tables.slice(0, 6).map((row) => <Tr key={row.name}><Td className="max-w-48 truncate font-mono text-xs" title={row.name}>{row.name}</Td><Td numeric>{formatCount(row.rows, locale)}</Td><Td numeric>{formatBytes(row.bytes, locale)}</Td></Tr>)}</TBody>
                </Table>
              )}
              </OptionalSection>
            </>}
      </CardContent>
    </Card>
  )
}

const HOURS = [1, 6, 24] as const

function TrendsTab({ interval, search, onChange }: {
  interval: number | false
  search: MonitorSearch
  onChange: (patch: Pick<MonitorSearch, 'group' | 'hours'>) => void
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const hours = search.hours ?? 6
  const q = useQuery({
    queryKey: qk.monitorHistory(hours),
    queryFn: () => apiFetch<{ data: Sample[] }>(`/admin/monitor/history?hours=${hours}`),
    // 一分钟一个点：刷新再快也没有新数据
    refetchInterval: interval === false ? false : 60_000,
  })
  const header = (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <Segmented size="sm" ariaLabel={t('monitor:window')} value={hours} onChange={value => onChange({ hours: value === 6 ? undefined : value })} options={HOURS.map(h => ({ value: h, label: t('monitor:hours', { n: h }) }))} />
      <p className="max-w-prose text-xs leading-5 text-muted-foreground">{t('monitor:trendHint')}</p>
    </div>
  )
  if (q.isPending) return <>{header}<LoadingState /></>
  if (q.isError) return <>{header}<ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} /></>
  const samples = q.data.data
  if (samples.length === 0) return <>{header}<EmptyState title={t('monitor:noSamples')} hint={t('monitor:noSamplesHint')} /></>
  const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n))
  // 单遍零 dayjs() 格式化时间桶，并只构造当前激活组的 2 张图（避免 24h 窗口白跑 11,520 次 dayjs() 再丢弃 6/8 图）
  const buckets = samples.map((s) => {
    const d = new Date(s.t * 1000)
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  })
  const hasTraffic = samples.some(s => s.gw_rps != null || s.gw_5xx_rate != null || s.gw_p95_ms != null || s.ttft_p95_ms != null)
  const hasDelivery = samples.some(s => s.failovers_pm != null || s.settle_backlog != null)
  const group = search.group ?? (hasTraffic ? 'traffic' : 'resource')
  const available: TrendGroup[] = []
  if (hasTraffic || group === 'traffic') available.push('traffic')
  available.push('resource', 'middleware')
  if (hasDelivery || group === 'delivery') available.push('delivery')
  const shown = (() => {
    if (group === 'traffic') {
      return [
        {
          title: t('monitor:chartGatewayTraffic'),
          unit: 'req/s',
          format: (v: number) => `${formatCount(v, locale)} req/s`,
          secondaryAxis: { unit: '%', format: (v: number) => formatPercent(v, locale, 2) },
          series: [
            { key: 'rps', label: t('monitor:seriesGwRps'), color: chartColor(0) },
            { key: 'err5xx', label: t('monitor:seriesGw5xx'), color: chartColor(3), axis: 'right' as const },
          ],
          data: samples.map((s, i) => ({ bucket: buckets[i]!, rps: s.gw_rps ?? null, err5xx: s.gw_5xx_rate ?? null })),
        },
        {
          title: t('monitor:chartGatewayLatency'),
          unit: 'ms',
          format: (v: number) => formatMs(v, locale),
          series: [
            { key: 'gwP95', label: t('monitor:seriesGwP95'), color: chartColor(0) },
            { key: 'ttftP95', label: t('monitor:seriesTtftP95'), color: chartColor(1) },
          ],
          data: samples.map((s, i) => ({ bucket: buckets[i]!, gwP95: s.gw_p95_ms ?? null, ttftP95: s.ttft_p95_ms ?? null })),
        },
      ]
    }
    if (group === 'delivery') {
      return [
        {
          title: t('monitor:chartSchedulingEvents'),
          unit: '/min',
          format: (v: number) => `${formatCount(v, locale)} /min`,
          series: [
            { key: 'failovers', label: t('monitor:seriesFailoversPm'), color: chartColor(2) },
          ],
          data: samples.map((s, i) => ({ bucket: buckets[i]!, failovers: s.failovers_pm ?? null })),
        },
        {
          title: t('monitor:chartSettleBacklog'),
          unit: t('monitor:unitItems'),
          format: (v: number) => formatCount(v, locale),
          series: [{ key: 'backlog', label: t('monitor:seriesSettleBacklog'), color: chartColor(0) }],
          data: samples.map((s, i) => ({ bucket: buckets[i]!, backlog: s.settle_backlog ?? null })),
        },
      ]
    }
    if (group === 'middleware') {
      const mem = byteScale(samples.flatMap((s) => [s.redis_mem, s.ch_mem]))
      return [
        {
          title: t('monitor:chartConnections'), unit: t('monitor:unitConnections'), format: (v: number) => formatCount(v, locale),
          series: [
            { key: 'pg', label: t('monitor:pgConnections'), color: chartColor(0) },
            { key: 'redis', label: t('monitor:redisClients'), color: chartColor(1) },
          ],
          data: samples.map((s, i) => ({ bucket: buckets[i]!, pg: s.pg_conns, redis: s.redis_clients })),
        },
        {
          title: t('monitor:chartMemory'), unit: mem.unit, format: (v: number) => formatBytes(v * mem.base, locale),
          series: [
            { key: 'redis', label: 'Redis', color: chartColor(0) },
            { key: 'ch', label: 'ClickHouse', color: chartColor(1) },
          ],
          data: samples.map((s, i) => ({ bucket: buckets[i]!, redis: mem.scale(s.redis_mem), ch: mem.scale(s.ch_mem) })),
        },
      ]
    }
    const net = byteScale(samples.flatMap((s) => [s.net_rx, s.net_tx]))
    return [
      {
        title: t('monitor:chartUsage'), unit: '%', percent: true, format: (v: number) => formatPercent(v, locale),
        series: [
          { key: 'cpu', label: t('monitor:cpu'), color: chartColor(0) },
          { key: 'mem', label: t('monitor:memory'), color: chartColor(1) },
          { key: 'disk', label: t('monitor:disk'), color: chartColor(2) },
        ],
        data: samples.map((s, i) => ({ bucket: buckets[i]!, cpu: s.cpu, mem: ratio(s.mem_used, s.mem_total), disk: ratio(s.disk_used, s.disk_total) })),
      },
      {
        title: t('monitor:chartNetwork'), unit: `${net.unit}/s`, format: (v: number) => formatRate(v * net.base, locale),
        series: [
          { key: 'rx', label: t('monitor:netIn'), color: chartColor(0) },
          { key: 'tx', label: t('monitor:netOut'), color: chartColor(1) },
        ],
        data: samples.map((s, i) => ({ bucket: buckets[i]!, rx: net.scale(s.net_rx), tx: net.scale(s.net_tx) })),
      },
    ]
  })()
  const latest = samples[samples.length - 1]
  return (
    <div data-slot="monitor-trends" className="flex min-w-0 flex-col gap-3">
      {header}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <Segmented dataSlot="trend-subjects" size="sm" ariaLabel={t('monitor:trendGroup')} value={group} onChange={value => onChange({ group: value })}
          options={available.map(value => ({ value, label: t(value === 'middleware' ? 'monitor:middlewareTitle' : `monitor:${value}`) }))} />
        <span className="text-xs text-muted-foreground tabular-nums">{t('monitor:lastSample', { time: dayjs.unix(latest.t).format('MM-DD HH:mm') })}</span>
      </div>
      <div className="grid min-w-0 items-start gap-3 @min-[52rem]/monitor:grid-cols-2">
        {shown.map(c => {
          const data: ChartPoint[] = c.data
          const last = data[data.length - 1]
          const secondaryAxis = 'secondaryAxis' in c ? c.secondaryAxis : undefined
          const readings = c.series.map(series => {
            const format = 'axis' in series && series.axis === 'right' && secondaryAxis ? secondaryAxis.format : c.format
            const n = last[series.key]
            let peak: { value: number; bucket: string } | undefined
            for (const sample of data) {
              const value = sample[series.key]
              if (typeof value === 'number' && (!peak || value > peak.value)) peak = { value, bucket: sample.bucket }
            }
            return { series, latest: typeof n === 'number' ? format(n) : '—', peak, format }
          })
          if (!readings.some(r => r.peak)) return <Card key={c.title} className="p-4">
            <CardTitle>{c.title}</CardTitle><p className="py-8 text-center text-sm text-muted-foreground">{t('monitor:noSeries')}</p>
          </Card>
          return <Card key={c.title} className="min-w-0 motion-safe:animate-panel-enter">
            <CardContent className="flex min-w-0 flex-col p-3 sm:p-4 @min-[52rem]/monitor:min-h-[clamp(21rem,calc(100dvh-21rem),30rem)]">
              <TimeChart syncId={`monitor-${group}-${hours}`} compact line fill paginateTable data={data} series={c.series} unit={c.unit} label={c.title} format={c.format}
                secondaryAxis={secondaryAxis} percent={'percent' in c && c.percent} percentAxis="full"
                header={controls => <div className="flex flex-wrap items-center justify-between gap-1">
                  <CardTitle className="text-[15px]">{c.title} <span className="text-xs font-normal text-muted-foreground">{c.unit}</span></CardTitle>{controls}
                </div>}
                legendDetail={Object.fromEntries(readings.map(({ series, latest }) => [series.key, latest]))} />
              <div data-slot="trend-peaks" className="mt-3 grid gap-y-1.5 border-t border-border/70 pt-2.5 text-xs text-muted-foreground tabular-nums">
                {readings.map(({ series, peak, format }) => peak && <div key={series.key} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full" style={{ background: series.color }} />{series.label} · {t('monitor:samplePeak')}</span>
                  <b className="ml-auto font-semibold text-foreground">{format(peak.value)}</b>
                  <time className="shrink-0" title={peak.bucket}>{peak.bucket.slice(5)}</time>
                </div>)}
              </div>
            </CardContent>
          </Card>
        })}
      </div>
    </div>
  )
}

function LogsTab({ interval }: { interval: number | false }) {
  const { t } = useTranslation()
  const [level, setLevel] = useState<'all' | 'error'>('all')
  const [search, setSearch] = useState('')
  // 停手 300ms 再查：每次按键都去 Redis 读一遍全量日志没有意义
  const [term, setTerm] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setTerm(search.trim()), 300)
    return () => clearTimeout(timer)
  }, [search])
  const q = useQuery({
    queryKey: qk.monitorLogs(level, term),
    queryFn: () => apiFetch<LogsResp>(`/admin/monitor/logs?limit=500${level === 'error' ? '&level=error' : ''}${term ? `&q=${encodeURIComponent(term)}` : ''}`),
    refetchInterval: interval,
  })
  const hasFilter = level !== 'all' || search.trim() !== ''
  const clearLogsFilter = () => {
    setLevel('all')
    setSearch('')
    setTerm('')
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented size="sm" ariaLabel={t('monitor:logLevel')} value={level} onChange={setLevel}
          options={[{ value: 'all', label: t('monitor:levelAll') }, { value: 'error', label: t('monitor:levelError') }]} />
        <SearchInput className="w-full sm:w-72" value={search} onChange={setSearch} placeholder={t('monitor:logSearch')} aria-label={t('monitor:logSearch')} />
        {hasFilter && (
          <Button size="sm" variant="ghost" onClick={clearLogsFilter}>{t('common:clearFilters')}</Button>
        )}
        {q.isSuccess && <span className={cn('text-xs tabular-nums sm:ml-auto', q.data.errors ? 'font-medium text-destructive-ink' : 'text-muted-foreground')}>{t('monitor:logSummary', { total: q.data.total, errors: q.data.errors })}</span>}
      </div>
      {q.isSuccess && q.data.source === 'local' && <p role="status" className="text-xs text-warning-ink">{t('monitor:logLocalOnly')}</p>}
      {q.isPending ? <LoadingState />
        : q.isError ? <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
          : q.data.data.length === 0 ? (
            <EmptyState
              title={t('monitor:noLogs')}
              hint={t('monitor:noLogsHint')}
              action={hasFilter ? <Button size="sm" variant="outline" onClick={clearLogsFilter}>{t('common:clearFilters')}</Button> : undefined}
            />
          ) : (
              <Table dense stickyHeader wrapperClassName="max-h-[70dvh]" aria-label={t('monitor:tabLogs')}>
                <THead><Tr><Th className="w-36">{t('monitor:logTime')}</Th><Th className="w-20">{t('monitor:logLevel')}</Th><Th className="w-40">{t('monitor:logSource')}</Th><Th>{t('monitor:logMessage')}</Th></Tr></THead>
                <TBody>
                  {logRowKeys(q.data.data).map(([key, e]) => <MonitorLogRow key={key} entry={e} />)}
                </TBody>
              </Table>
            )}
    </div>
  )
}

/// 日志行的 key 取内容而不是下标：每 10 秒刷新时新日志插在最前面，按下标做 key 会让 500 行整体错位、全部重挂。
/// 完全相同的几条（同一时刻同一条消息）按从旧到新的出现次序编号，已有的行刷新后 key 不变。
function logRowKeys(entries: LogEntry[]): [string, LogEntry][] {
  const bases = entries.map((e) => `${e.ts}\u0000${e.level}\u0000${e.node}\u0000${e.target}\u0000${e.message}`)
  const seen = new Map<string, number>()
  const keys = bases.map(() => '')
  for (let i = bases.length - 1; i >= 0; i--) {
    const n = seen.get(bases[i]) ?? 0
    seen.set(bases[i], n + 1)
    keys[i] = n === 0 ? bases[i] : `${bases[i]}\u0000${n}`
  }
  return entries.map((e, i) => [keys[i], e])
}

/// 刷新回来的是新对象，按字段比较：内容没变的行不重渲染（也不重新格式化时间）。
const MonitorLogRow = memo(function MonitorLogRow({ entry: e }: { entry: LogEntry }) {
  return (
    <Tr className="[content-visibility:auto] [contain-intrinsic-size:auto_42px]">
      <Td className="whitespace-nowrap align-top text-xs tabular-nums text-muted-foreground" title={e.ts}>{dayjs(e.ts).format('MM-DD HH:mm:ss')}</Td>
      <Td className="align-top"><Badge variant={e.level === 'ERROR' ? 'destructive' : 'warning'}>{e.level}</Badge></Td>
      <Td className="align-top text-xs"><div className="truncate" title={e.node}>{e.node || '—'}</div><div className="text-muted-foreground">{e.role}</div></Td>
      <Td className="align-top"><div className="font-mono text-xs break-all whitespace-pre-wrap">{e.message}</div><div className="mt-0.5 font-mono text-[11px] text-muted-foreground">{e.target}</div></Td>
    </Tr>
  )
}, (a, b) => a.entry.ts === b.entry.ts && a.entry.level === b.entry.level && a.entry.node === b.entry.node
  && a.entry.role === b.entry.role && a.entry.target === b.entry.target && a.entry.message === b.entry.message)
