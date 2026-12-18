import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { BarChart3, ScrollText } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Bar,
  BarChart,
  CartesianGrid,
  type DotItemDotProps,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Drawer } from '@/components/ui/drawer'
import { Segmented } from '@/components/ui/segmented'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { ProviderChip, ProviderMark } from '@/features/channels/ProviderChip'
import type { TimelinePoint, TimelineResp } from '@/lib/cube'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatCount } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { channelTtft, formatChannelErrorRate, timelineZone } from './ChannelHealthCell'

const RANGES = [6, 24, 168] as const
type Range = (typeof RANGES)[number]

interface TimelineRow {
  bucket: number
  ok: number
  errors: number
  p50: number | null
  p95: number | null
}

// 按 UTC 时间戳合并，夏令时回拨时同名的两个本地小时仍是独立的桶。
function fillTimeline(points: TimelinePoint[], hours: Range): TimelineRow[] {
  const stepMs = hours > 24 ? 3_600_000 : 300_000
  const start = Math.floor(Date.now() / stepMs) * stepMs - hours * 3_600_000
  const rows = Array.from({ length: hours * 3_600_000 / stepMs + 1 }, (_, i): TimelineRow => ({
    bucket: start + i * stepMs, ok: 0, errors: 0, p50: null, p95: null,
  }))
  for (const point of points) {
    const ms = Date.parse(`${point.bucket.replace(' ', 'T')}Z`)
    const row = rows[Math.floor((ms - start) / stepMs)]
    if (!row || !point.requests) continue
    row.ok += point.requests - point.errors
    row.errors += point.errors
    const { p50, p95 } = channelTtft(point)
    if (p50 != null && (row.p50 == null || p50 > row.p50)) row.p50 = p50
    if (p95 != null && (row.p95 == null || p95 > row.p95)) row.p95 = p95
  }
  return rows
}

function isolatedDot({ cx, cy, index, points, stroke }: DotItemDotProps) {
  if (cx == null || cy == null || points[index - 1]?.y != null || points[index + 1]?.y != null) return null
  return <circle cx={cx} cy={cy} r={3} fill={stroke} />
}

function bucketTitle(ms: number) {
  return `${dayjs(ms).format('MM-DD HH:mm')} ${timelineZone(ms)}`
}

const actionClass = cn(buttonVariants({ variant: 'outline', size: 'sm' }),
  'h-auto min-h-11 min-w-0 gap-1 px-1.5 py-1 text-center whitespace-normal sm:px-2 md:min-h-8')

/// 单渠道健康时间线（5 分钟桶，mv_channel_5min）。
///
/// 渠道行的"近 24h 错误率 25%"只回答**有多糟**；这里回答**从几点开始糟、现在还在
/// 糟吗**——决定"等它自愈"还是"现在就切"的是后者。上图请求量按成功/失败堆叠
/// （失败段一眼可见），下图 TTFT p50/p95（变慢往往先于变坏）。
export function ChannelTimelineDrawer({
  channel,
  open,
  onClose,
}: {
  channel: { id: number; displayName: string; provider: string }
  open: boolean
  onClose: () => void
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const [hours, setHours] = useState<Range>(24)
  const q = useQuery({
    queryKey: qk.channelTimeline(channel.id, hours),
    queryFn: () => apiFetch<TimelineResp>(`/admin/stats/channels/${channel.id}/timeline?hours=${hours}`),
    enabled: open,
    retry: false,
  })

  const durations: Record<Range, string> = {
    6: t('admin:timelineRange6h'),
    24: t('admin:timelineRange24h'),
    168: t('admin:timelineRange7d'),
  }
  const rangeLabel = (range: Range) => t('admin:timelineRange', { duration: durations[range] })
  const hourly = hours > 24
  const rows = fillTimeline(q.data?.data ?? [], hours)
  const first = rows[0].bucket
  const last = rows[rows.length - 1].bucket
  const startZone = timelineZone(first)
  const endZone = timelineZone(last)
  const zone = startZone === endZone ? endZone : `${startZone} → ${endZone}`
  const tickFormat = dayjs(first).isSame(last, 'day') ? 'HH:mm' : 'MM-DD HH:mm'
  const tickLabel = (ms: number) => startZone === endZone ? dayjs(ms).format(tickFormat) : bucketTitle(ms)
  const hasTtft = rows.some(row => row.p50 != null || row.p95 != null)
  const total = q.data
  const hasErrors = (total?.errors ?? 0) > 0
  const variant = !total?.requests ? 'muted' : hasErrors ? 'destructive' : 'success'

  return (
    <Drawer
      open={open}
      onClose={onClose}
      size="lg"
      icon={<ProviderMark provider={channel.provider} />}
      title={t('admin:timelineTitle', { name: channel.displayName })}
      description={t('admin:timelineDesc', { range: rangeLabel(hours), step: t(hourly ? 'admin:timelineStepHourly' : 'admin:timelineStep5m'), zone })}
      footer={
        <div className="grid w-full grid-cols-[minmax(0,1fr)_minmax(0,0.65fr)_auto] gap-1.5 sm:flex sm:items-center sm:gap-2">
          <Link to="/admin/logs" search={{ channel_id: channel.id, hours, errors_only: hasErrors || undefined }} className={actionClass}>
            <ScrollText aria-hidden className="size-3.5 max-sm:hidden" />
            {t(hasErrors ? 'admin:timelineViewFailureLogs' : 'admin:timelineViewLogs', { duration: durations[hours] })}
          </Link>
          <Link to="/admin/stats" search={{ channel_id: channel.id, days: hourly ? 7 : 1 }} className={actionClass}>
            <BarChart3 aria-hidden className="size-3.5 max-sm:hidden" />{t('admin:timelineViewAnalytics')}
          </Link>
          <Button variant="ghost" size="sm" className="max-md:min-h-11 max-sm:min-w-11 max-sm:px-1.5 sm:ms-auto" onClick={onClose}>
            {t('common:close')}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented
            options={RANGES.map((r) => ({ value: r, label: rangeLabel(r) }))}
            ariaLabel={t('admin:timelineRangeLabel')}
            value={hours}
            onChange={setHours}
            size="sm"
          />
          {total && (
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <ProviderChip provider={channel.provider} compact />
              <span className="tabular-nums">{t('admin:health24hRequests', { n: formatCount(total.requests, locale) })}</span>
              <Badge variant={variant} dot>
                {t('admin:timelineErrorRate', { v: total.requests > 0 ? formatChannelErrorRate(total.error_rate_bp, total.errors, locale) : '—' })}
              </Badge>
            </div>
          )}
        </div>

        {q.isError ? (
          <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
        ) : q.isLoading ? (
          <LoadingState />
        ) : (total?.requests ?? 0) === 0 ? (
          <EmptyState hint={t('admin:timelineEmpty')} />
        ) : (
          <>
            <section aria-label={t('admin:timelineRequests')} className="rounded-xl border border-border/85 bg-muted/20 p-4 shadow-xs">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-foreground">{t('admin:timelineRequests')}</p>
                <dl className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
                  <div className="flex items-center gap-1.5 rounded-md border border-border/70 bg-card px-2 py-1 shadow-xs">
                    <dt className="text-muted-foreground">{t('admin:timelineTotal')}</dt>
                    <dd className="font-semibold">{formatCount(total?.requests ?? 0, locale)}</dd>
                  </div>
                  <div className="flex items-center gap-1.5 rounded-md bg-success-soft px-2 py-1 text-success-ink ring-1 ring-inset ring-success-soft-border">
                    <dt>{t('admin:timelineOk')}</dt>
                    <dd className="font-semibold">{formatCount((total?.requests ?? 0) - (total?.errors ?? 0), locale)}</dd>
                  </div>
                  <div className={`flex items-center gap-1.5 rounded-md px-2 py-1 ring-1 ring-inset ${(total?.errors ?? 0) > 0 ? 'bg-destructive-soft text-destructive-ink ring-destructive-soft-border' : 'bg-muted/75 text-muted-foreground ring-border/60'}`}>
                    <dt>{t('logs:failed')}</dt>
                    <dd className="font-semibold">{formatCount(total?.errors ?? 0, locale)}</dd>
                  </div>
                </dl>
              </div>
              <div className="h-48" data-slot="channel-requests-chart">
                <ResponsiveContainer width="100%" height="100%">
                  {/* 24h 有 289 个时间桶，固定两侧各 1px 的间距会吃掉几乎整根柱。
                      保留时间粒度，取消桶间空隙并加同色描边，让低流量也清晰可见。 */}
                  <BarChart data={rows} barCategoryGap={0} barGap={0} margin={{ top: 8, right: 4, left: -16, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                    <XAxis dataKey="bucket" type="category" tickFormatter={tickLabel} fontSize={10} minTickGap={24} tick={{ fill: 'var(--color-muted-foreground)' }} axisLine={{ stroke: 'var(--color-border)' }} tickLine={false} />
                    <YAxis fontSize={10} allowDecimals={false} domain={[0, (max: number) => Math.max(2, Math.ceil(max * 1.15))]} tick={{ fill: 'var(--color-muted-foreground)' }} axisLine={false} tickLine={false} />
                    <Tooltip
                      cursor={{ fill: 'var(--color-primary)', fillOpacity: 0.08 }}
                      content={({ active, payload, label: bucket }) => {
                        if (!active || !payload?.length || bucket == null) return null
                        const ok = Number(payload.find((p) => p.dataKey === 'ok')?.value ?? 0)
                        const errs = Number(payload.find((p) => p.dataKey === 'errors')?.value ?? 0)
                        const total = ok + errs
                        return (
                          <div className="note-body min-w-40 px-3 py-2 text-xs tabular-nums">
                            <p className="mb-1.5 border-b border-border/60 pb-1 font-mono text-[11px] font-medium text-muted-foreground">
                              {bucketTitle(Number(bucket))}
                            </p>
                            <div className="space-y-1">
                              <div className="flex items-center justify-between gap-4">
                                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                  <span className="h-2 w-2 rounded-full bg-success" />
                                  {t('admin:timelineOk')}
                                  <span className="sr-only"> : </span>
                                </span>
                                <span className={ok > 0 ? 'font-semibold text-success-ink' : 'font-medium text-muted-foreground'}>{formatCount(ok, locale)}</span>
                              </div>
                              <div className="flex items-center justify-between gap-4">
                                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                  <span className="h-2 w-2 rounded-full bg-destructive" />
                                  {t('logs:failed')}
                                  <span className="sr-only"> : </span>
                                </span>
                                <span className={errs > 0 ? 'font-semibold text-destructive-ink' : 'font-medium text-foreground'}>
                                  {formatCount(errs, locale)}
                                </span>
                              </div>
                              {total > 0 && errs > 0 && (
                                <div className="flex items-center justify-between gap-4 border-t border-border/50 pt-1 text-[11px]">
                                  <span className="text-muted-foreground">{t('admin:errorRate')}</span>
                                  <span className="font-medium text-destructive-ink">{formatChannelErrorRate(Math.round(errs / total * 10_000), errs, locale)}</span>
                                </div>
                              )}
                            </div>
                          </div>
                        )
                      }}
                    />
                    <Legend itemSorter={null} />
                    <Bar dataKey="ok" name={t('admin:timelineOk')} stackId="r" fill="var(--color-success)" stroke="var(--color-success)" strokeWidth={0.75} isAnimationActive={false} />
                    <Bar dataKey="errors" name={t('logs:failed')} stackId="r" fill="var(--color-destructive)" stroke="var(--color-destructive)" strokeWidth={0.75} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>
            <section aria-label={t('admin:timelineTtft')} className="rounded-xl border border-border/85 bg-muted/20 p-4 shadow-xs">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
                <p className="font-semibold text-foreground">{t('admin:timelineTtft')}</p>
                {hourly && hasTtft && <p className="text-muted-foreground">{t('admin:timelineHourlyMax')}</p>}
              </div>
              {!hasTtft ? <p className="text-sm text-muted-foreground">{t('admin:timelineTtftEmpty')}</p> : (
                <div className="h-44">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={rows} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                      <XAxis dataKey="bucket" type="category" tickFormatter={tickLabel} fontSize={10} minTickGap={24} tick={{ fill: 'var(--color-muted-foreground)' }} axisLine={{ stroke: 'var(--color-border)' }} tickLine={false} />
                      <YAxis fontSize={10} unit=" ms" tick={{ fill: 'var(--color-muted-foreground)' }} axisLine={false} tickLine={false} />
                      <Tooltip
                        filterNull={false}
                        cursor={{ stroke: 'var(--color-border)', strokeDasharray: '3 3' }}
                        content={({ active, payload, label: bucket }) => {
                          if (!active || !payload?.length || bucket == null) return null
                          return (
                            <div className="note-body min-w-36 px-3 py-2 text-xs tabular-nums">
                              <p className="mb-1.5 border-b border-border/60 pb-1 font-mono text-[11px] font-medium text-muted-foreground">
                                {bucketTitle(Number(bucket))}
                              </p>
                              <div className="space-y-1">
                                {payload.map((entry) => (
                                  <div key={String(entry.dataKey)} className="flex items-center justify-between gap-4">
                                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: entry.color }} />
                                      {entry.name}
                                    </span>
                                    <span className="font-medium text-foreground">
                                      {entry.value == null ? '—' : `${formatCount(Number(entry.value), locale)} ms`}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )
                        }}
                      />
                      <Legend itemSorter={null} />
                      <Line type="monotone" dataKey="p50" name="p50" stroke="var(--color-chart-1)" strokeWidth={1.75} dot={isolatedDot} connectNulls={false} isAnimationActive={false} />
                      <Line type="monotone" dataKey="p95" name="p95" stroke="var(--color-chart-2)" strokeWidth={1.75} dot={isolatedDot} connectNulls={false} isAnimationActive={false} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </Drawer>
  )
}
