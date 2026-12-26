import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { ArrowUpRight, ChevronRight, RefreshCw, TriangleAlert } from 'lucide-react'
import { lazy, memo, Suspense, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Tooltip } from '@/components/ui/tooltip'
import type { ChannelBalance, ChannelKeyRow, ChannelProbe } from '@/features/channels/types'
import type { ChannelHourlyBucket, ChannelRow as ChannelStatRow } from '@/features/stats/types'
import { BAD_BP, WARN_BP } from '@/features/stats/types'
import { apiFetch } from '@/lib/api'
import { formatBp, formatCount, formatMoneyAggregate, formatUpstreamBalance } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { dateTimeFormat, numberFormat } from '@/lib/intl-cache'

// 时间线抽屉带着 recharts：点开才加载，渠道列表的首包不背它
const ChannelTimelineDrawer = lazy(() => import('@/features/channels/ChannelTimelineDrawer').then((m) => ({ default: m.ChannelTimelineDrawer })))

/// channel_keys.status：1 active / 2 cooling / 3 rate_limited / 4 quota_exhausted / 5 banned / 6 invalid
const KEY_STATE: Record<number, string> = {
  2: 'cooling',
  3: 'rateLimited',
  4: 'quotaExhausted',
  5: 'banned',
  6: 'invalid',
}

/// 渠道行的"实际能不能打"：key 状态机汇总 + 近 24h 错误率。
type KeyStateView =
  | { kind: 'disabled' }
  | { kind: 'noKeys' }
  | { kind: 'allActive'; total: number }
  | { kind: 'partial'; active: number; total: number; counts: [string, number][]; titles: Map<string, string>; soonest?: dayjs.Dayjs }

function keyStateOf(keys: ChannelKeyRow[], enabled: boolean): KeyStateView {
  if (!enabled) return { kind: 'disabled' }
  if (keys.length === 0) return { kind: 'noKeys' }
  const active = keys.filter((k) => k.status === 1).length
  if (active === keys.length) return { kind: 'allActive', total: keys.length }
  const counts = new Map<string, number>()
  const titles = new Map<string, string>()
  for (const k of keys) {
    const state = KEY_STATE[k.status]
    if (!state) continue
    counts.set(state, (counts.get(state) ?? 0) + 1)
    if (!titles.has(state)) titles.set(state, k.last_error ?? '')
  }
  const soonest = keys
    .filter((k) => k.cooldown_until !== null && (k.status === 2 || k.status === 3))
    .map((k) => dayjs(k.cooldown_until))
    .sort((a, b) => a.valueOf() - b.valueOf())[0]
  return { kind: 'partial', active, total: keys.length, counts: [...counts.entries()], titles, soonest }
}

export function channelRowHealth(keys: ChannelKeyRow[], enabled: boolean, orphan: boolean, stat?: ChannelStatRow): 'normal' | 'warning' | 'destructive' | 'disabled' {
  if (!enabled) return 'disabled'
  if (orphan || !keys.some(key => key.status === 1) || (stat && stat.requests > 0 && stat.error_rate_bp >= BAD_BP)) return 'destructive'
  return keys.some(key => key.status !== 1) ? 'warning' : 'normal'
}

function StateDot({
  tone,
  title,
  onClick,
  children,
}: {
  tone: 'success' | 'warning' | 'destructive' | 'muted'
  title?: string
  onClick?: () => void
  children: ReactNode
}) {
  const cls = cn(
    'inline-flex min-h-6 items-center rounded text-xs font-medium tabular-nums',
    'before:mr-1.5 before:size-1.5 before:shrink-0 before:rounded-full before:bg-current',
    tone === 'warning' ? 'text-warning-ink' : tone === 'destructive' ? 'text-destructive-ink' : 'text-muted-foreground',
    tone === 'success' && 'before:bg-success',
    onClick && 'underline decoration-dotted underline-offset-4 transition-colors hover:decoration-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
  )
  if (onClick) {
    return (
      <button type="button" data-slot="key-state-summary" className={cls} title={title} onClick={onClick}>
        {children}
      </button>
    )
  }
  return (
    <span data-slot="key-state-summary" className={cls} title={title}>
      {children}
    </span>
  )
}

export function KeyStateSummary({
  keys,
  status,
  onInspectKeys,
}: {
  keys: ChannelKeyRow[]
  status: number
  onInspectKeys?: () => void
}) {
  const { t } = useTranslation()
  if (status === 3) return <StateDot tone="destructive">{t('admin:channelAutoDisabledFilter')}</StateDot>
  const state = keyStateOf(keys, status === 1)
  switch (state.kind) {
    case 'disabled':
      return <StateDot tone="muted">{t('common:disabled')}</StateDot>
    case 'noKeys':
      return <StateDot tone="destructive" onClick={onInspectKeys}>{t('admin:keyStateNoKeys')}</StateDot>
    case 'allActive':
      return (
        <StateDot tone="success" title={t('admin:keyStateAllActive', { n: state.total })}>
          {t('admin:keyStateActive', { active: state.total, total: state.total })}
        </StateDot>
      )
    case 'partial':
      return (
        <StateDot tone={state.active === 0 ? 'destructive' : 'warning'} onClick={onInspectKeys}>
          {state.active === 0
            ? t('admin:channelNoKeyFilter')
            : t('admin:keyStateActive', { active: state.active, total: state.total })}
        </StateDot>
      )
  }
}

/// 部分 key 不可用时的诊断条：各态计数、最近一把的恢复时间与首个错误原因；整条可直接点击去处置。
export function KeyStateDetail({
  keys,
  enabled,
  onInspect,
}: {
  keys: ChannelKeyRow[]
  enabled: boolean
  onInspect?: () => void
}) {
  const { t } = useTranslation()
  const state = keyStateOf(keys, enabled)
  if (state.kind !== 'partial') return null
  const critical = state.active === 0
  const firstError = [...state.titles.values()].map((s) => s.trim()).find(Boolean)
  const content = (
    <>
      <span className="sr-only">{t('admin:channelStatusKeys')}</span>
      {state.counts.map(([name, n]) => (
        <Badge
          key={name}
          variant={critical ? 'destructive' : 'warning'}
          className="min-h-[18px] rounded-[5px] px-1.5 py-0 text-[11px]"
          title={state.titles.get(name) ?? ''}
        >
          {t(`admin:keyState_${name}`, { n })}
        </Badge>
      ))}
      {state.soonest && state.soonest.isAfter(dayjs()) && (
        <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          {t('admin:keyStateRecovers', { min: Math.max(1, Math.ceil(state.soonest.diff(dayjs(), 'minute', true))) })}
        </span>
      )}
      {firstError && (
        <span className="max-w-[26rem] truncate font-mono text-[11px] text-muted-foreground" title={firstError}>
          · {firstError}
        </span>
      )}
      {onInspect && (
        <ChevronRight aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground/85 transition-[translate,color] motion-safe:group-hover/alert:translate-x-0.5 group-hover/alert:text-primary-ink group-focus-visible/alert:text-primary-ink" />
      )}
    </>
  )
  const cls = cn(
    'group/alert inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-2.5 py-1 text-left text-xs ring-1 ring-inset transition-[color,background-color,border-color]',
    critical
      ? 'bg-destructive-subtle ring-destructive-subtle-border hover:bg-destructive-soft'
      : 'bg-warning-subtle ring-warning-subtle-border hover:bg-warning-soft',
    onInspect && 'cursor-pointer outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
  )
  if (onInspect) {
    return (
      <button type="button" data-slot="key-state-detail" className={cls} onClick={onInspect}>
        {content}
      </button>
    )
  }
  return (
    <div data-slot="key-state-detail" className={cls}>
      {content}
    </div>
  )
}

const stampOf = (when: dayjs.Dayjs) => (when.isSame(dayjs(), 'day') ? when.format('HH:mm') : when.format('MM-DD HH:mm'))

export function LastProbe({ probe }: { probe: ChannelProbe | null }) {
  const { t } = useTranslation()
  if (!probe) return <span data-slot="last-probe" className="text-xs text-muted-foreground">{t('admin:probeNever')}</span>
  const when = dayjs(probe.at)
  const result = probe.ok ? `${probe.latency_ms} ms`
    : probe.http_status !== undefined ? `HTTP ${probe.http_status}` : probe.error_code ?? t('logs:failed')
  const hint = t('admin:probeAt', { at: when.format('YYYY-MM-DD HH:mm') })
  return (
    <Tooltip content={`${hint} · ${result}`} className="min-w-0 max-w-full" openOnClick>
      <span data-slot="last-probe" className="inline-flex min-w-0 items-baseline gap-1 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        {t('admin:probeLast')}{' '}
        <span className={cn('min-w-0 truncate', !probe.ok ? 'font-medium text-destructive-ink' : probe.latency_ms >= 2_000 && 'text-warning-ink')}>{result}</span>
        <time dateTime={probe.at} className="max-sm:sr-only">· {stampOf(when)}</time>
      </span>
    </Tooltip>
  )
}

/// 最近一次上游余额（§11.33）：横向仪表读数（金额 + 余额标签在左，查询时间 + 一键刷新在右）。
export function LastBalance({
  balance,
  onRefresh,
  refreshing = false,
}: {
  balance: ChannelBalance | null | undefined
  onRefresh?: () => void
  refreshing?: boolean
}) {
  const { i18n, t } = useTranslation()
  if (balance === null || balance === undefined) return null
  const when = dayjs(balance.at)
  const hasRatio = balance.total_micro !== null && balance.total_micro > 0 && balance.used_micro !== null
  const usedPct = hasRatio
    ? Math.min(100, Math.max(0, Math.round((balance.used_micro! / balance.total_micro!) * 100)))
    : null
  return (
    <div data-slot="channel-balance" className="flex min-w-0 flex-col gap-1" title={t('admin:balanceProbe', { probe: balance.probe })}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
        <span className="text-xs leading-4 font-medium text-muted-foreground">
          {t('admin:channelBalanceLabel')}
        </span>
        {onRefresh ? (
          <Tooltip content={t('admin:channelClickBalanceRefresh')}>
            <button
              type="button"
              disabled={refreshing}
              onClick={onRefresh}
              className="-mr-1.5 inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] whitespace-nowrap text-muted-foreground tabular-nums outline-none transition-[color,background-color,border-color] hover:bg-accent/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait disabled:opacity-65"
            >
              <span>{t('admin:channelBalanceAt', { at: stampOf(when) })}</span>
              <RefreshCw aria-hidden className={cn('h-3 w-3 opacity-70', refreshing && 'animate-spin opacity-100')} />
            </button>
          </Tooltip>
        ) : (
          <span className="text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
            {t('admin:channelBalanceAt', { at: stampOf(when) })}
          </span>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-3">
        <span className={cn('min-w-0 text-base leading-5 font-semibold tracking-[-0.015em] tabular-nums [overflow-wrap:anywhere]', balance.balance_micro <= 0 ? 'text-destructive-ink' : 'text-foreground')}>
          {formatUpstreamBalance(balance.balance_micro, balance.currency, i18n.language, true)}
        </span>
        {usedPct !== null && (
          <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted ring-1 ring-inset ring-border/75">
            <div
              className={cn(
                'h-full w-full origin-left rounded-full transition-transform duration-300',
                usedPct >= 90 ? 'bg-destructive' : usedPct >= 70 ? 'bg-warning' : 'bg-success',
              )}
              style={{ transform: `scaleX(${Math.min(1, Math.max(0, usedPct / 100))})` }}
            />
          </div>
        )}
      </div>
    </div>
  )
}

export function useChannelHealth24h(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: qk.statsChannels(1, 100),
    queryFn: () =>
      apiFetch<{ data: ChannelStatRow[]; hourly_start?: number; total_items?: number }>('/admin/stats/channels?days=1&limit=100', {
        headers: { 'X-Okapi-Prefer-Cached': '1' },
      }),
    retry: false,
    staleTime: 60_000,
  })
}

export function timelineZone(ms: number) {
  const parts = dateTimeFormat('en-US', { timeZoneName: 'shortOffset' }).formatToParts(ms)
  return parts.find(part => part.type === 'timeZoneName')!.value.replace('GMT', 'UTC')
}

export function formatChannelErrorRate(bp: number, errors: number, locale: string) {
  return bp === 0 && errors > 0 ? `<${formatBp(1, locale)}` : formatBp(bp, locale)
}

const DEFAULT_SLOT_SECS = 1_800

function slotStateOf(slot: ChannelHourlyBucket): 'idle' | 'ok' | 'warn' | 'bad' {
  if (slot.requests <= 0) return 'idle'
  if (slot.errors <= 0) return 'ok'
  const errBp = Math.round((slot.errors / slot.requests) * 10_000)
  return errBp >= BAD_BP ? 'bad' : 'warn'
}

const SLOT_BAR_GEOM = {
  idle: { y: 6, height: 4, className: 'fill-transparent stroke-muted-foreground/45' },
  ok: { y: 5, height: 6, className: 'fill-success' },
  warn: { y: 2.5, height: 11, className: 'fill-destructive' },
  bad: { y: 0, height: 16, className: 'fill-destructive' },
} as const

/// 仅在 Tooltip 真正挂载显示时才格式化时间与时区，避免渠道列表首屏为 50 行构建上百次 Intl 格式化器。
function HealthSlotHoverCard({ slot, stepSecs }: { slot: ChannelHourlyBucket; stepSecs: number }) {
  const { t, i18n } = useTranslation()
  const start = dayjs.unix(slot.ts)
  const end = dayjs.unix(slot.ts + stepSecs)
  const startZone = timelineZone(start.valueOf())
  const endZone = timelineZone(end.valueOf())
  const until = end.format(start.isSame(end, 'day') ? 'HH:mm' : 'MM-DD HH:mm')
  const range = `${start.format('MM-DD HH:mm')}${startZone !== endZone ? ` ${startZone}` : ''} – ${until} ${endZone}`
  const state = slotStateOf(slot)
  const okCount = Math.max(0, slot.requests - slot.errors)
  const errorBp = slot.requests > 0 ? Math.round((slot.errors / slot.requests) * 10_000) : 0
  const statusTextClass = state === 'idle' ? 'text-muted-foreground' : state === 'ok' ? 'text-success-ink' : 'text-destructive-ink'
  return (
    <div className="w-[252px] max-w-full space-y-1.5 text-left whitespace-normal">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-border/60 pb-1.5">
        <span className="font-mono text-[11px] font-medium text-foreground tabular-nums">{range}</span>
        <span className={cn('inline-flex items-center gap-1 text-[11px] font-semibold tabular-nums', statusTextClass)}>
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
          {state === 'idle'
            ? t('admin:health24hNoTraffic')
            : state === 'ok'
              ? t('admin:health24hAllSuccess')
              : `${t('admin:health24hErrorRate')} ${formatChannelErrorRate(errorBp, slot.errors, i18n.language)}`}
        </span>
      </div>
      {slot.requests > 0 && (
        <div className="flex items-center justify-between gap-3 text-[11.5px] tabular-nums">
          <span className="text-muted-foreground">
            {t('admin:channelUsageRequests', { n: formatCount(slot.requests, i18n.language) })}
          </span>
          <span className="font-medium text-muted-foreground">
            <span className={cn(okCount > 0 && 'text-success-ink')}>{t('admin:health24hSlotOk', { ok: formatCount(okCount, i18n.language) })}</span>
            {' · '}
            <span className={cn(slot.errors > 0 && 'text-destructive-ink')}>{t('admin:health24hSlotFailed', { err: formatCount(slot.errors, i18n.language) })}</span>
          </span>
        </div>
      )}
      <div className="border-t border-border/55 pt-1 text-[10.5px] text-muted-foreground">
        {t('admin:timelineOpen')}
      </div>
    </div>
  )
}

const HealthBars = memo(function HealthBars({ hourly: slots, variant }: { hourly: ChannelHourlyBucket[]; variant: 'compact' | 'expanded' }) {
  const { t, i18n } = useTranslation()
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const stepSecs = slots.length >= 2 && slots[1].ts > slots[0].ts ? slots[1].ts - slots[0].ts : DEFAULT_SLOT_SECS
  const activeSlot = slots[Math.min(hoveredIdx ?? slots.length - 1, slots.length - 1)]
  const minutes = formatCount(stepSecs / 60, i18n.language)
  const slotWidth = 10
  const barWidth = variant === 'compact' ? 6.5 : 6
  const barOffset = (slotWidth - barWidth) / 2

  return (
    <span className={cn('flex w-full min-w-0 flex-col gap-0.5', variant === 'compact' && 'col-start-1')} title="">
      <Tooltip content={<HealthSlotHoverCard slot={activeSlot} stepSecs={stepSecs} />} className="block w-full">
        <svg
          data-slot="health-24h-bars"
          role="img"
          aria-label={t('admin:health24hBarsLabel', { minutes })}
          viewBox={`0 0 ${slots.length * slotWidth} 16`}
          preserveAspectRatio="none"
          onMouseLeave={() => setHoveredIdx(null)}
          className="block h-4 w-full overflow-visible [&:hover_[data-slot=health-24h-bar]:not(:hover)]:opacity-65"
        >
          {slots.map((slot, idx) => {
            const state = slotStateOf(slot)
            const geom = SLOT_BAR_GEOM[state]
            return (
              <rect
                key={slot.ts}
                data-slot="health-24h-bar"
                data-state={state}
                x={idx * slotWidth + barOffset}
                y={geom.y}
                width={barWidth}
                height={geom.height}
                rx={1}
                strokeWidth={state === 'idle' ? 1 : 0}
                vectorEffect={state === 'idle' ? 'non-scaling-stroke' : undefined}
                pointerEvents="all"
                onMouseEnter={() => setHoveredIdx(idx)}
                className={cn(
                  'transition-opacity duration-100',
                  geom.className,
                )}
              />
            )
          })}
        </svg>
      </Tooltip>
      <span className={cn('flex items-center justify-between text-[11px] leading-4 text-muted-foreground tabular-nums', variant === 'compact' && 'md:sr-only')} aria-hidden>
        <span>{t('admin:health24hAgo')}</span>
        <span>{t('admin:health24hStep', { minutes })}</span>
        <span>{t('admin:health24hNow')}</span>
      </span>
    </span>
  )
})

export function channelTtft(row: { requests: number; ttft_samples?: number; ttft_p50_ms: number | null; ttft_p95_ms: number | null }) {
  const sample = (value: number | null) => row.requests > 0 && value != null && (row.ttft_samples ?? value) > 0 ? value : null
  return { p50: sample(row.ttft_p50_ms), p95: sample(row.ttft_p95_ms) }
}

export function Health24h({
  stat,
  channel,
  emptyLabel,
  layout = 'list',
}: {
  emptyLabel: string
  stat: ChannelStatRow | undefined
  channel: { id: number; displayName: string; provider: string }
  layout?: 'list' | 'card'
}) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const idle = !stat || stat.requests === 0
  const errorRate = idle ? 0 : stat.error_rate_bp
  const rateColor = stat && (stat.errors > 0 || errorRate > 0) ? 'text-destructive-ink' : 'text-success-ink'
  const { p50, p95 } = stat ? channelTtft(stat) : { p50: null, p95: null }
  const showLatency = !idle && (p50 != null || p95 != null || stat.failovers > 0)
  const latency = showLatency && (
    <span data-slot="health-ttft" className={cn('flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-4 text-muted-foreground tabular-nums',
      layout === 'list' && '@min-[26rem]/health:col-start-2 @min-[26rem]/health:row-span-2 @min-[26rem]/health:row-start-1 @min-[26rem]/health:max-w-52 @min-[26rem]/health:justify-end')}>
      {(p50 != null || p95 != null) && (
        <span className="[overflow-wrap:anywhere]">
          TTFT {p50 != null && <span className="inline-block">p50 <span className="font-medium text-foreground">{formatCount(p50, i18n.language)} ms</span></span>}
          {p95 != null && <>{p50 != null && ' · '}<span className="inline-block">p95 <span className="font-medium text-foreground">{formatCount(p95, i18n.language)} ms</span></span></>}
        </span>
      )}
      {stat.failovers > 0 && <Badge variant="warning">{t('admin:statFailovers')} {formatCount(stat.failovers, i18n.language)}</Badge>}
    </span>
  )
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        className={cn('group/health -mx-2 -my-1 grid min-h-11 w-[calc(100%+1rem)] min-w-0 grid-cols-1 items-center gap-x-4 gap-y-1 rounded-lg px-2 py-1 text-left outline-none transition-colors hover:bg-accent/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
          layout === 'list' && 'max-w-fit grid-cols-[minmax(0,21rem)]')}
        title={p95 == null ? t('admin:timelineOpen') : t('admin:health24hHint', { p95 })}
        onClick={() => setOpen(true)}
      >
        <span data-slot="health-24h" className="col-start-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-4 text-muted-foreground tabular-nums">
          {!idle && <span className="inline-flex items-center gap-1 font-medium">
            {errorRate >= WARN_BP && <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-destructive-ink" />}
            <span className={rateColor}>{t(errorRate >= BAD_BP ? 'admin:health24hHighError' : 'admin:health24hErrorRate')}</span>{' '}
            <strong className={cn('text-base leading-5 font-semibold', rateColor)}>{formatChannelErrorRate(errorRate, stat.errors, i18n.language)}</strong>
          </span>}{' '}
          <span className={cn('inline-flex items-center gap-1', !idle && 'ml-auto')}>
            {t('admin:channelStatus24h')} ·{' '}
            <span>{idle ? emptyLabel : t('admin:channelUsageRequests', { n: formatCount(stat.requests, i18n.language) })}</span>
            <ChevronRight aria-hidden className="size-3.5 shrink-0 transition-[translate,color] group-hover/health:text-primary-ink motion-safe:group-hover/health:translate-x-0.5" />
          </span>
        </span>
        {!!stat?.hourly?.length && <HealthBars hourly={stat.hourly} variant={layout === 'card' ? 'expanded' : 'compact'} />}
        {latency}
      </button>
      {open && <Suspense fallback={null}><ChannelTimelineDrawer channel={channel} open onClose={() => setOpen(false)} /></Suspense>}
    </>
  )
}

export interface ChannelUsageRow {
  channel_id: number
  requests: number
  /// 含缓存命中（OpenAI 口径），总量 = prompt + completion
  prompt_tokens: number
  cached_tokens: number
  completion_tokens: number
  amount_micro: number
  upstream_cost_micro: number
}

export const USAGE_DAYS = 30

/// 近 30 天每条渠道的 token 与金额（mv_cube_hour），整表一次查询、按 channel_id 分发。
export function useChannelUsage(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: qk.statsChannelUsage(USAGE_DAYS),
    queryFn: () => apiFetch<{ data: ChannelUsageRow[] }>(`/admin/stats/channel-usage?days=${USAGE_DAYS}`),
    retry: false,
    staleTime: 60_000,
  })
}

/// 近 30 天用量遥测块：悬停即见完整输入/缓存/输出与上游成本明细，点击直达该渠道的请求日志。
export function ChannelUsage({
  usage,
  channelId,
  partial = false,
}: {
  usage: ChannelUsageRow | undefined
  channelId?: number
  partial?: boolean
}) {
  const { t, i18n } = useTranslation()
  if (!usage || usage.requests === 0) {
    const empty = t(!usage && partial ? 'admin:channelStatsMissing' : 'admin:channelUsageEmpty')
    return (
      <div
        data-slot="channel-usage"
        className="flex flex-row items-baseline justify-between gap-2 md:flex-col md:items-end md:gap-0.5"
        title={empty}
      >
        <span className="text-xs leading-4 font-medium text-muted-foreground">{t('admin:channelColUsage30')}</span>
        <span className="text-sm leading-5 text-muted-foreground">
          {!usage && partial ? empty : <><span aria-hidden>—</span><span className="sr-only">{empty}</span></>}
        </span>
      </div>
    )
  }
  const lang = i18n.language
  const total = usage.prompt_tokens + usage.completion_tokens
  const compact = numberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 })
  const amount = formatMoneyAggregate(usage.amount_micro, lang, false, true)
  const upstreamCost = formatMoneyAggregate(usage.upstream_cost_micro, lang, false, true)
  const cachePct = usage.prompt_tokens > 0 && usage.cached_tokens > 0
    ? `${Math.round((usage.cached_tokens / usage.prompt_tokens) * 100)}%`
    : null
  const detail = t('admin:channelUsageDetail', {
    days: USAGE_DAYS,
    requests: formatCount(usage.requests, lang),
    prompt: formatCount(usage.prompt_tokens, lang),
    cached: formatCount(usage.cached_tokens, lang),
    completion: formatCount(usage.completion_tokens, lang),
    amount,
    cost: upstreamCost,
  })
  const detailCard = (
    <div className="w-60 space-y-2 text-left">
      <div className="flex items-baseline justify-between gap-3 border-b border-border/60 pb-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">{t('admin:channelColUsage30')}</span>
        <span className="text-xs font-medium text-foreground tabular-nums">
          {t('admin:channelUsageRequests', { n: formatCount(usage.requests, lang) })}
        </span>
      </div>
      <div className="space-y-1 tabular-nums">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-muted-foreground">{t('admin:channelUsageBilled')}</span>
          <span className="font-semibold text-foreground">{amount}</span>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-muted-foreground">{t('admin:channelUsageUpstreamCost')}</span>
          <span className="font-medium text-foreground/85">{upstreamCost}</span>
        </div>
      </div>
      <div className="space-y-1 border-t border-border/55 pt-1.5 text-[11.5px] tabular-nums">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-muted-foreground">{t('logs:inputShort')}</span>
          <span className="text-foreground/90">{formatCount(usage.prompt_tokens, lang)}</span>
        </div>
        {usage.cached_tokens > 0 && (
          <div className="flex items-baseline justify-between gap-3 pl-2.5 text-[11px]">
            <span className="text-muted-foreground">{t('logs:cacheRead')}</span>
            <span className="font-medium text-success-ink">
              {formatCount(usage.cached_tokens, lang)}
              {cachePct && <span className="ml-1 text-muted-foreground font-normal">({cachePct})</span>}
            </span>
          </div>
        )}
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-muted-foreground">{t('logs:outputShort')}</span>
          <span className="text-foreground/90">{formatCount(usage.completion_tokens, lang)}</span>
        </div>
      </div>
      <div className="border-t border-border/55 pt-1.5 text-[11px] text-muted-foreground">
        {t('admin:channelClickLogs')}
      </div>
    </div>
  )
  const inner = (
    <>
      <span className="inline-flex items-center gap-1 text-xs leading-4 font-medium whitespace-nowrap text-muted-foreground">
        {channelId !== undefined && (
          <ArrowUpRight
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground transition-[translate,color] motion-safe:group-hover/usage:translate-x-0.5 motion-safe:group-hover/usage:-translate-y-0.5 group-hover/usage:text-primary-ink"
          />
        )}
        <span>{t('admin:channelSpend30')}</span>
      </span>
      <span data-slot="channel-spend" className="min-w-0 text-base leading-5 font-semibold tracking-[-0.015em] text-foreground tabular-nums [overflow-wrap:anywhere]">
        {amount}
      </span>
      <span className="max-w-full text-xs leading-4 text-muted-foreground tabular-nums [overflow-wrap:anywhere] max-md:ml-auto md:text-right">
        {t('admin:channelUsageRequests', { n: formatCount(usage.requests, lang) })} · <span className="whitespace-nowrap">{compact.format(total)} tokens</span>
      </span>
    </>
  )

  if (channelId !== undefined) {
    return (
      <Tooltip content={detailCard} className="block w-full">
        <Link
          to="/admin/logs"
          search={{ channel_id: channelId, hours: USAGE_DAYS * 24 }}
          data-slot="channel-usage"
          className="group/usage -mx-2 -my-1 flex w-[calc(100%+1rem)] min-w-0 flex-col items-end gap-0.5 rounded-lg px-2 py-1 outline-none transition-colors hover:bg-accent/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11 max-md:flex-row max-md:flex-wrap max-md:items-center max-md:gap-x-2"
        >
          {inner}
        </Link>
      </Tooltip>
    )
  }

  return (
    <div
      data-slot="channel-usage"
      className="flex min-w-0 flex-col items-start gap-0.5 md:items-end"
      title={detail}
    >
      {inner}
    </div>
  )
}
