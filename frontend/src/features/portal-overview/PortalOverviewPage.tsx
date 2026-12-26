import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { ArrowUpRight, FileText, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DateFilterBar } from '@/components/date-filter-bar'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { Button, buttonVariants } from '@/components/ui/button'
import { DateRangePicker } from '@/components/ui/date-range'
import { UsageScope } from '@/components/usage-scope'
import { useUsageScope } from '@/hooks/use-usage-scope'
import { KpiStrip } from '@/features/portal-overview/KpiStrip'
import type { KpiCell } from '@/features/portal-overview/KpiStrip'
import { QualityStrip } from '@/features/portal-overview/QualityStrip'
import { UsageOverview } from '@/features/portal-overview/UsageOverview'
import { zoneLabel } from '@/features/portal-overview/SpendTrendView'
import { cacheHit } from '@/features/portal-overview/cache-metrics'
import { calendarDays, usageValue } from '@/features/portal-overview/usage-chart-data'
import type { BreakdownResp, Scope } from '@/features/portal-overview/types'
import { runwayDays } from '@/features/portal-overview/types'
import { GettingStartedCard } from '@/features/portal-guide/GettingStartedCard'
import { GUIDE_STEPS, useGuideDismissed, useGuideProgress } from '@/features/portal-guide/guide-state'
import { CheckinBanner } from '@/features/portal-overview/CheckinBanner'
import { portalLogSearch } from '@/features/logs/search'
import type { Me } from '@/hooks/use-auth'
import { useMe, useStatsAvailable } from '@/hooks/use-auth'
import { apiFetch, pollWhileAvailable, PREFER_CACHED } from '@/lib/api'
import { effectiveDays } from '@/lib/cube'
import { describeError } from '@/lib/i18n'
import { formatBp, formatCount, formatTokensPerSec } from '@/lib/money'
import { delta, formatDuration, formatUsd } from './format'
import { qk } from '@/lib/query-keys'

const routeApi = getRouteApi('/portal/')
const KPI_LINK = 'inline-flex min-h-6 scroll-mt-28 items-center rounded-sm text-primary-ink underline decoration-dotted underline-offset-2 outline-none hover:decoration-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'

/// 门户总览（对齐 new-api 数据看板的用户侧 + Sub2API 的 Token 构成）。
///
/// 一次查询（/api/me/stats/breakdown：day × model × token 四轴）喂全部视图：
/// 四格数字和调用质量常驻，下面并排趋势与模型排行，明细页签复用数据，切签零请求。
/// 这与管理端统计页"每签一查询"不同：管理端各签打不同的 MV，这里只有一张。
/// 整页自然流动：控制行（范围、时段、日期、刷新与明细）就是页头，标题只留给读屏。
export function PortalOverviewPage() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const me = useMe()
  const statsAvailable = useStatsAvailable()
  const queryClient = useQueryClient()
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const { view } = search
  const days = effectiveDays(search)
  const usageScope = useUsageScope(search.scope)
  const { scope } = usageScope
  const range = search.start_date && search.end_date ? { start: search.start_date, end: search.end_date } : null
  const period = range ? `${range.start} — ${range.end}` : days === 1 ? t('charts:today') : t(`common:days_${days}`)
  const [refreshing, setRefreshing] = useState(false)
  // 有入门引导时，签到入口不与下一步操作争夺注意力。
  const guideDismissed = useGuideDismissed()
  const guideProgress = useGuideProgress()
  const onboarding = !guideDismissed && !guideProgress.loading && guideProgress.completed < GUIDE_STEPS.length
  const rangeParams = range ? `&start_date=${range.start}&end_date=${range.end}` : ''

  // 轮询和首次打开都让服务端用 ClickHouse 聚合的短缓存（`X-Okapi-Prefer-Cached`，限流实时计数不进缓存、每次现读）；
  // 只有点「刷新」那一次带 no-cache 回源
  const freshNext = useRef(false)
  const q = useQuery({
    queryKey: qk.myBreakdown(scope, days, rangeParams),
    queryFn: () => {
      const fresh = freshNext.current
      freshNext.current = false
      return apiFetch<BreakdownResp>(`/api/me/stats/breakdown?scope=${scope}&days=${days}${rangeParams}`, fresh ? { fresh } : { headers: PREFER_CACHED })
    },
    // CH 未启用时 501 属预期；限流器计数每分钟翻桶，30s 刷一次够
    retry: false,
    enabled: usageScope.ready && statsAvailable,
    refetchInterval: statsAvailable ? pollWhileAvailable(30_000) : false,
    // 仅保留服务端的「今天」供日期选择器使用。
    placeholderData: keepPreviousData,
  })
  const loading = statsAvailable && (q.isPending || q.isPlaceholderData)
  const current = q.isSuccess && !q.isPlaceholderData ? q.data : undefined
  const total = current?.total
  const win = current?.window
  const logSearch = current && (!range || (range.start === win?.start_date && range.end === win.end_date))
    ? portalLogSearch({ scope, start_date: win?.start_date, end_date: win?.end_date, timezone: win?.timezone })
    : undefined
  // 吞吐量与管理端运营概览同一做法：全量口径不完整（窗口里有失败请求、按次计费的媒体请求等，它们没有可测的输出速度）
  // 但有实测样本时，显示样本值并注明样本数，而不是一律「—」
  const throughputSamples = total?.output_tps_samples ?? 0
  const partialThroughput = (total?.requests ?? 0) > 0 && total?.tokens_per_1k_sec == null
    && throughputSamples > 0 && total?.observed_output_tps_milli != null
  const throughput = partialThroughput ? total?.observed_output_tps_milli : total?.tokens_per_1k_sec
  const recentWalletSpend = range && win?.end_date !== win?.today ? undefined : current?.wallet_window_spend_micro
  const refresh = async () => {
    setRefreshing(true)
    freshNext.current = true
    try {
      await Promise.all([
        ...(statsAvailable ? [q.refetch()] : []),
        me.refetch(),
        queryClient.refetchQueries({ queryKey: qk.myCheckin, exact: true, type: 'active' }),
      ])
    } finally { setRefreshing(false) }
  }

  // 上一段等长窗口：给三张主卡的「较前 N 天」。只在当前窗口回来之后查，口径与当前窗口一致
  const span = current?.days ?? days
  const prevRange = win ? previousWindow(win.start_date, span) : null
  const prev = useQuery({
    queryKey: qk.myBreakdown(scope, span, `prev:${prevRange?.start}`),
    queryFn: () => apiFetch<BreakdownResp>(`/api/me/stats/breakdown?scope=${scope}&start_date=${prevRange!.start}&end_date=${prevRange!.end}`, { headers: PREFER_CACHED }),
    enabled: usageScope.ready && statsAvailable && prevRange !== null,
    retry: false,
    staleTime: 5 * 60_000,
  })
  const previous = prev.isError ? undefined : prev.data?.total

  // 旧链接里的 ?view=trend / models / tokens 曾是页签，现在滚到趋势或模型排行；只在首次数据回来时滚一次
  const scrolled = useRef(false)
  useEffect(() => {
    if (scrolled.current || !current || !view) return
    scrolled.current = true
    document.getElementById(view === 'trend' ? 'portal-trend' : 'portal-models')?.scrollIntoView({ block: 'start' })
  }, [current, view])

  const hit = total ? cacheHit(total) : null
  const failed = current?.scope === scope && current.total?.requests > 0 ? current.total.errors : undefined
  const canFilterFailures = logSearch?.start_date && logSearch.end_date && logSearch.timezone
  // 数字卡里的迷你趋势：逐日的 Token / 请求 / 金额，空日补零，与下方趋势图同一份数据
  const daily = useMemo(() => {
    const w = current?.window
    if (!current || !w) return null
    const byDay = new Map<string, { tokens: number; requests: number; amount: number }>()
    for (const row of current.data) {
      const day = byDay.get(row.day) ?? { tokens: 0, requests: 0, amount: 0 }
      day.tokens += usageValue(row, 'tokens'); day.requests += row.requests; day.amount += row.amount_micro
      byDay.set(row.day, day)
    }
    const days = calendarDays(w.start_date, w.end_date).map((d) => byDay.get(d) ?? { tokens: 0, requests: 0, amount: 0 })
    return { tokens: days.map((d) => d.tokens), requests: days.map((d) => d.requests), amount: days.map((d) => d.amount) }
  }, [current])

  const health = <QualityStrip label={t('charts:performance')} loading={loading} items={[
    {
      label: t('charts:metric_success'),
      value: total?.success_rate_bp == null ? '—' : formatBp(total.success_rate_bp, locale),
      sub: failed === 0 ? t('portal:noFailures')
        : failed != null && failed > 0 && !canFilterFailures ? t('portal:failedCount', { n: formatCount(failed, locale) }) : undefined,
      tone: total?.success_rate_bp == null ? undefined
        : total.success_rate_bp <= 9_500 ? 'bad' : total.success_rate_bp <= 9_900 ? 'warn' : 'good',
    },
    {
      label: t('charts:throughput'),
      value: throughput == null ? '—' : `${formatTokensPerSec(throughput, locale)} Token/s`,
      ...(partialThroughput
        ? {
            sub: t('portal:throughputMeasured', { n: formatCount(throughputSamples, locale), total: formatCount(total?.requests ?? 0, locale) }),
            subTitle: t('charts:throughputSampleHint'),
          }
        : { sub: t('portal:throughputCaption') }),
    },
    {
      label: t('analytics:ttft'),
      value: total?.avg_ttft_ms == null ? '—' : formatDuration(total.avg_ttft_ms, locale),
      ...(q.isError || !statsAvailable
        ? { sub: t('charts:statisticsUnavailable') }
        : total?.avg_ttft_ms == null
          ? { sub: t('charts:ttftNoSamples'), subTitle: t('charts:ttftUnavailable') }
          : { sub: t('portal:ttftSamples', { count: total.ttft_samples ?? 0 }), subTitle: t('charts:ttftHint', { count: total.ttft_samples ?? 0 }) }),
    },
    {
      label: t('charts:metric_latency'),
      value: total?.avg_latency_ms == null ? '—' : formatDuration(total.avg_latency_ms, locale),
      sub: t('portal:latencyCaption'),
    },
  ]} />

  const balance = balanceDisplay(me.data ?? null, recentWalletSpend, span, t)
  const balanceToneValue = balanceTone(me.data ?? null, recentWalletSpend, span)
  // 四个数字按用户先看什么排：用了多少 Token、调了多少次、花了多少、还剩多少
  const cells: (KpiCell & { loading?: boolean })[] = [
    {
      label: t('common:tokens'), slot: 'portal-kpi-tokens', loading,
      value: total ? formatCount(total.tokens, locale) : '—',
      ...changePill(total ? delta(total.tokens, previous?.tokens) : null, span, locale, t),
      sub: hit ? (hit.partial ? t('portal:cacheHitMeasured', { v: formatBp(hit.bp, locale), n: hit.samples, total: total?.requests ?? 0 })
        : t('portal:cacheHit', { v: hit.bp == null ? '—' : formatBp(hit.bp, locale) })) : undefined,
      spark: daily?.tokens,
    },
    {
      label: t('common:requests'), slot: 'portal-kpi-requests', loading,
      value: total ? formatCount(total.requests, locale) : '—',
      ...changePill(total ? delta(total.requests, previous?.requests) : null, span, locale, t),
      sub: total && total.requests > 0 ? t('portal:callsPerDay', { v: perDay(total.requests, span, locale) }) : undefined,
      action: failed != null && failed > 0 && canFilterFailures ? (
        <Link to="/portal/logs" search={{ ...logSearch, errors_only: true }} className={KPI_LINK}>
          {t('portal:viewFailedCalls', { n: formatCount(failed, locale) })}
        </Link>
      ) : undefined,
      spark: daily?.requests,
    },
    {
      label: t('portal:totalSpend'), slot: 'portal-kpi-spend', loading,
      value: total ? formatUsd(total.amount_micro, locale) : '—',
      ...changePill(total ? delta(total.amount_micro, previous?.amount_micro) : null, span, locale, t),
      sub: [
        total && delta(total.amount_micro, previous?.amount_micro) !== null ? t('portal:vsPrevious', { days: span }) : '',
        total && total.discount_micro > 0 ? t('portal:savedLine', { amount: formatUsd(total.discount_micro, locale) }) : '',
      ].filter(Boolean).join(' · '),
      action: current?.total && current.data.length > 0 ? (
        <a href="#portal-models" className={KPI_LINK}>{t('portal:spendByModel')}</a>
      ) : undefined,
      spark: daily?.amount,
    },
    {
      label: t('portal:accountBalance'), slot: 'portal-kpi-balance', loading: me.isPending,
      value: me.data ? formatUsd(me.data.balance_micro, locale) : '—',
      pill: balance.pill, pillTitle: balance.pillTitle, pillTone: balanceToneValue,
      tone: balanceToneValue,
      // 有订阅时再挂一行订阅剩余（§11.28）——请求先扣它；余额耗尽且无订阅时提供直达充值/套餐入口。
      sub: balance.sub,
      action: me.data && me.data.subscription_until_unix > 0 ? (
        <Link to="/portal/plans" className={KPI_LINK}>
          {t('portal:balanceSubLine', { amount: formatUsd(me.data.subscription_remaining_micro, locale) })}
        </Link>
      ) : me.data && me.data.balance_micro <= 0 ? (
        <Link to="/portal/topup" className={KPI_LINK}>{t('portal:balanceTopupCta')}</Link>
      ) : undefined,
    },
  ]

  return (
    <div data-slot="portal-overview" className="flex min-w-0 flex-col gap-3">
      <h1 className="sr-only">{t('portal:dashboard')}</h1>
      {/* 新用户优先看到下一步；已完成接入的账户直接展示数据。 */}
      <GettingStartedCard />
      <section aria-label={t('portal:dashboardFilters')} className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1.5 sm:gap-x-3">
        <UsageScope {...usageScope} onChange={(value) => {
          usageScope.setScope(value)
          void navigate({ search: (prev) => ({ ...prev, scope: value }) })
        }} />
        <div className="ms-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <CheckinBanner quiet={onboarding} />
          <div className="flex max-w-full flex-wrap items-center gap-2">
            <Button variant="outline" loading={refreshing} onClick={() => void refresh()} className="size-11 rounded-lg px-3 text-sm sm:w-auto md:h-9">
              {!refreshing && <RefreshCw aria-hidden className="h-[15px] w-[15px]" />}
              <span className="max-sm:sr-only">{t('common:refresh')}</span>
            </Button>
            <Link to="/portal/logs" search={logSearch} disabled={!logSearch} title={t('portal:usageDetails')} className={buttonVariants({ variant: 'outline', className: 'h-11 gap-1.5 max-sm:px-2 sm:px-3 md:h-9 aria-disabled:pointer-events-none aria-disabled:opacity-50' })}>
              <FileText aria-hidden className="mx-1 size-4 min-[380px]:hidden" /><span className="max-[380px]:sr-only max-sm:text-xs">{t('portal:usageDetails')}</span><ArrowUpRight aria-hidden className="size-4 max-[380px]:hidden sm:size-[13px]" />
            </Link>
          </div>
        </div>
        <DateFilterBar
          className={range ? 'max-sm:w-full' : 'max-sm:w-full max-sm:flex-nowrap max-sm:gap-x-1.5 max-sm:[&_[role=group]_button]:px-2.5 max-sm:[&>span]:shrink-0'}
          ariaLabel={t('charts:period')}
          value={range ? 0 : days}
          onChange={(value) => void navigate({ search: (prev) => ({ ...prev, days: value, start_date: undefined, end_date: undefined }) })}
          options={[1, 7, 30, 90].map((d) => ({ value: d, label: d === 1 ? t('charts:today') : t(`common:days_${d}`) }))}
          custom={
            <DateRangePicker
              className={!range ? 'max-sm:size-11 max-sm:justify-center max-sm:p-0 max-sm:[&>span]:sr-only max-sm:[&>svg:last-child]:hidden' : undefined}
              today={q.data?.window?.today ?? new Date().toISOString().slice(0, 10)}
              value={range}
              onApply={(value) => void navigate({ search: (prev) => ({ ...prev, start_date: value.start, end_date: value.end }) })}
              onClear={() => void navigate({ search: (prev) => ({ ...prev, start_date: undefined, end_date: undefined }) })}
            />
          }
        />
        <div className="flex min-h-5 w-full flex-wrap items-center gap-x-3 gap-y-1 text-[13px] leading-5">
          <span role="status" className="text-muted-foreground empty:sr-only">{loading && t('common:updatingPeriod', { period })}</span>
          {win && <span data-slot="portal-calendar" className="tabular-nums text-muted-foreground">{win.start_date} — {win.end_date}{win.timezone ? ` · ${zoneLabel(win.timezone)}` : ''}</span>}
          <LiveBadge live={current?.live ?? null} scope={scope} />
        </div>
      </section>

      <KpiStrip label={t('portal:dashboardMetrics')} loading={loading} cells={cells} />
      {prev.isError && <ErrorState message={`${t('portal:vsPrevious', { days: span })} · ${describeError(prev.error)}`} onRetry={() => void prev.refetch()} />}

      {health}

      {!statsAvailable ? (
        <EmptyState title={t('charts:statisticsUnavailable')} />
      ) : q.isError ? (
        <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
      ) : loading ? <div className="min-h-80" aria-hidden><LoadingState /></div> : current?.total && (
        <UsageOverview data={current} logSearch={logSearch} metric={search.measure ?? 'amount'}
          onMetricChange={(measure) => void navigate({ search: (prev) => ({ ...prev, measure }), resetScroll: false })} />
      )}
    </div>
  )
}

/// 当前窗口之前、等长的一段（起止都是日历日）。
function previousWindow(start: string, days: number): { start: string; end: string } | null {
  const first = dayjs(start)
  if (!first.isValid() || days < 1) return null
  return { start: first.subtract(days, 'day').format('YYYY-MM-DD'), end: first.subtract(1, 'day').format('YYYY-MM-DD') }
}

function perDay(n: number, days: number, locale: string): string {
  const v = n / Math.max(1, days)
  return v.toLocaleString(locale, { maximumFractionDigits: v >= 10 ? 0 : 1 })
}

/// 数字卡右上角的涨跌小胶囊「▲ 12%」：上涨 / 下跌只用箭头和文字表达，不上色——花得多不一定是坏事；
/// 完整说明（较前 N 天）放在悬停提示里。上期为 0 时没有可比的基数，不给胶囊。
function changePill(value: number | null, days: number, locale: string, t: (key: string, opts?: Record<string, unknown>) => string): Pick<KpiCell, 'pill' | 'pillTitle'> {
  if (value === null) return {}
  const pct = Math.abs(value * 100)
  const shown = pct >= 100 ? Math.round(pct).toLocaleString(locale) : pct.toLocaleString(locale, { maximumFractionDigits: pct < 10 ? 1 : 0 })
  const arrow = value > 0.0005 ? '▲' : value < -0.0005 ? '▼' : '·'
  const text = `${arrow} ${shown}%`
  return { pill: text, pillTitle: t('portal:periodChange', { days, delta: text }) }
}

/// 页头控制行里的实时速率：只有单把 key 视角有限流器读数。接近上限（≥80%）转黄、触顶转红。
function LiveBadge({ live, scope }: { live: BreakdownResp['live']; scope: Scope }) {
  const { t, i18n } = useTranslation()
  if (scope === 'user' || live === null) return null
  const locale = i18n.language
  const ratio = Math.max(live.rpm_limit ? live.rpm / live.rpm_limit : 0, live.tpm_limit ? live.tpm / live.tpm_limit : 0)
  const tone = ratio >= 1
    ? { box: 'border-destructive-soft-border bg-destructive-soft text-destructive-ink', dot: 'bg-destructive' }
    : ratio >= 0.8
      ? { box: 'border-warning-soft-border bg-warning-soft text-warning-ink', dot: 'bg-warning' }
      : { box: 'border-border text-muted-foreground', dot: 'bg-success' }
  const rpm = live.rpm_limit ? `${formatCount(live.rpm, locale)}/${formatCount(live.rpm_limit, locale)}` : formatCount(live.rpm, locale)
  const tpm = live.tpm_limit ? `${formatCount(live.tpm, locale)}/${formatCount(live.tpm_limit, locale)}` : formatCount(live.tpm, locale)
  return <span title={t('portal:liveHint')} className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs tabular-nums ${tone.box}`}>
    <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${tone.dot}`} />
    {t('portal:liveRate', { rpm, tpm })}
  </span>
}

/// 余额"还能活几天"：取到期清零与按日均烧完两者中更近的一个；都没有 → null。
function balanceHorizon(
  me: Me | null,
  walletSpend: number | undefined,
  days: number,
): { kind: 'expiry' | 'runway' | 'depleted'; days: number } | null {
  if (me === null) return null
  // 订阅池还有额度时钱包为 0 不算"没钱"：请求先扣订阅池
  if (me.balance_micro <= 0 && me.subscription_remaining_micro <= 0) return { kind: 'depleted', days: 0 }
  if (me.balance_micro <= 0) return null
  const expiry = me.balance_expires_at ? dayjs(me.balance_expires_at).diff(dayjs(), 'day', true) : null
  const runway = walletSpend === undefined ? null : runwayDays(me.balance_micro, walletSpend, days)
  if (expiry !== null && (runway === null || expiry <= runway)) return { kind: 'expiry', days: expiry }
  if (runway !== null) return { kind: 'runway', days: runway }
  return null
}

function balanceTone(me: Me | null, walletSpend: number | undefined, days: number): 'warn' | 'bad' | 'default' {
  const h = balanceHorizon(me, walletSpend, days)
  if (h === null) return 'default'
  if (h.days <= 3) return 'bad'
  if (h.days <= 14) return 'warn'
  return 'default'
}

/// 余额格的胶囊与副行：按日均消费估算时胶囊写「约可用 N 天」、副行交代估算口径（完整句子放胶囊的悬停提示）；
/// 到期清零、已用完、没有估算依据时只有副行。
function balanceDisplay(
  me: Me | null,
  walletSpend: number | undefined,
  days: number,
  t: (key: string, opts?: Record<string, unknown>) => string,
): { pill?: string; pillTitle?: string; sub: string } {
  if (me === null) return { sub: '' }
  const h = balanceHorizon(me, walletSpend, days)
  if (h === null) return { sub: `${t('logs:group')} ${me.group}` }
  if (h.kind === 'depleted') return { sub: t('portal:balanceDepleted') }
  if (h.kind === 'expiry') {
    return { sub: t('portal:balanceExpires', { date: dayjs(me.balance_expires_at).format('YYYY-MM-DD') }) }
  }
  const left = h.days < 1 ? '<1' : h.days > 999 ? '999+' : String(Math.floor(h.days))
  const sentence = h.days < 1 ? t('portal:runwayUnderDay') : h.days > 999 ? t('portal:runwayLong') : t('portal:runwayDays', { n: Math.floor(h.days), days })
  return { pill: t('portal:runwayPill', { n: left }), pillTitle: sentence, sub: t('portal:runwayBasis', { days }) }
}
