import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query'
import { usePermission, usePermissionScope, useStatsAvailable } from '@/hooks/use-auth'
import { BAD_BP as CHANNEL_ALERT_BP } from '@/lib/health'
import { Link } from '@tanstack/react-router'
import { ChevronRight, TriangleAlert } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import type { ReconResp } from '@/features/ops/ReconciliationCard'
import { apiFetch, pollWhileAvailable } from '@/lib/api'
import { loadAll } from '@/lib/load-all'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { channelIssues, useDashboardInventory, dashboardCachedFetch } from './data'
import { maskEmails } from '@/lib/mask'

/// 与 /admin/stats/channels 的行形状对齐（渠道名字段是 `name`，不是 `channel_name`——
/// 此前写错字段，待办文案里的"如 xxx"永远是空括号）。
interface ChannelStat {
  channel_id: number
  name: string
  errors: number
  error_rate_bp: number
}
interface ModelRow {
  model_name: string
  pricing_mode: string | null
}
interface PoolRow {
  pool_code: string
  channel_count: number
}
interface Diagnose {
  postgres: boolean
  redis: boolean
  /// null = 未启用（不是故障）
  clickhouse: boolean | null
  nats_connected: boolean
  outbox_pending: number
  dlq_depth: number
  cooling_keys: number
  pricebook_epoch: number
}
/// 一条待办。`to` 指向能解决它的页面——发现问题和处理问题之间不该再让人找路。
interface Item {
  key: string
  summary: string
  text: string
  /// 行末入口的文字（“查看渠道”），去向由 `to` 决定。
  action: string
  to: string
  tone: 'warning' | 'destructive'
  search?: Record<string, unknown>
}

function useDashboardHealth() {
  const can = usePermission()
  const enabled = can('billing.read')
  return useQuery({
    queryKey: qk.diagnose,
    queryFn: () => apiFetch<Diagnose>('/admin/diagnose'),
    enabled,
    staleTime: 15_000,
    refetchInterval: enabled ? pollWhileAvailable(30_000) : false,
    retry: false,
  })
}

/// 页头副行里的服务状态：“服务 4/4 正常”。未启用的组件不计入分母，也不算故障——
/// 单机形态没有 NATS / CH 是正常配置；各组件逐项状态放进悬停说明和读屏名称。
export function HealthSummary() {
  const { t } = useTranslation()
  const can = usePermission()
  const health = useDashboardHealth()
  if (!can('billing.read')) return null
  const h = health.isError ? undefined : health.data
  const frame = (children: React.ReactNode) => <span role="region" aria-label={t('admin:dashboardSystemHealth')} className="inline-flex">{children}</span>
  if (health.isError) return frame(<a href="#dashboard-attention" className="rounded text-warning-ink underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{t('admin:dashboardSystemUnavailable')}</a>)
  if (!h) return frame(<span role="status">{t('admin:dashboardChecking')}</span>)
  const parts: { name: string; state: 'ok' | 'down' | 'off' }[] = [
    { name: 'PG', state: h.postgres ? 'ok' : 'down' },
    { name: 'Redis', state: h.redis ? 'ok' : 'down' },
    { name: 'CH', state: h.clickhouse === null ? 'off' : h.clickhouse ? 'ok' : 'down' },
    { name: 'NATS', state: h.nats_connected ? 'ok' : 'off' },
  ]
  const enabled = parts.filter((part) => part.state !== 'off')
  const down = enabled.filter((part) => part.state === 'down')
  const detail = [...parts.map((part) => `${part.name}: ${t(`admin:dashboardHealth_${part.state}`)}`), t('admin:healthEpoch', { n: h.pricebook_epoch })].join(' · ')
  const detailCard = (
    <div className="w-[224px] max-w-full space-y-2 text-left">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">{t('admin:dashboardSystemHealth')}</span>
        <span className={cn('text-[11px] font-semibold tabular-nums', down.length > 0 ? 'text-destructive-ink' : 'text-success-ink')}>
          {enabled.length - down.length}/{enabled.length}
        </span>
      </div>
      <div className="space-y-1.5 text-xs">
        {parts.map((part) => (
          <div key={part.name} className="flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <span
                aria-hidden
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  part.state === 'ok' ? 'bg-success' : part.state === 'down' ? 'bg-destructive' : 'bg-muted-foreground/40',
                )}
              />
              {part.name}
            </span>
            <span className="sr-only">: </span>
            <span
              className={cn(
                'text-[11.5px]',
                part.state === 'ok' ? 'text-muted-foreground' : part.state === 'down' ? 'font-medium text-destructive-ink' : 'text-muted-foreground',
              )}
            >
              {t(`admin:dashboardHealth_${part.state}`)}
            </span>
          </div>
        ))}
      </div>
      <div className="border-t border-border/60 pt-1.5 text-[11px] tabular-nums text-muted-foreground">
        {t('admin:healthEpoch', { n: h.pricebook_epoch })}
      </div>
    </div>
  )
  return frame(<Tooltip content={detailCard}>
    <span tabIndex={0} className={cn('rounded outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring', down.length > 0 && 'font-medium text-destructive-ink')}>
      {down.length > 0 ? t('admin:dashboardServicesDown', { names: down.map((part) => part.name).join(' / ') }) : t('admin:dashboardServicesOk', { ok: enabled.length, total: enabled.length })}
      <span className="sr-only"> ({detail})</span>
    </span>
  </Tooltip>)
}

function useAttention(days: number, independentWindow: boolean) {
  const { t } = useTranslation()
  const can = usePermission()
  const scope = usePermissionScope()('channel.read')
  const canBilling = can('billing.read')
  const statsAvailable = useStatsAvailable()
  const canPricing = can('pricing.read')
  const canAllChannels = scope === 'all'
  const inventory = useDashboardInventory()
  const ownIssues = useQueries({
    queries: scope === 'own' ? channelIssues.map(({ issue, queryKey }) => ({
      queryKey,
      queryFn: () => apiFetch<{ total: number }>(`/admin/channels?limit=1&offset=0&issue=${issue}`),
      retry: false,
    })) : [],
  })

  const channels = useQuery({
    queryKey: qk.statsChannelAlerts(days),
    // 只要错误率 ≥ 5% 的渠道（含没选到渠道的 id=0 桶）：交给后端先筛再取前 100。以前取请求量前 20
    // 再在这里筛，排在 20 名以外的故障渠道永远不提醒
    queryFn: () => dashboardCachedFetch<{ data: ChannelStat[] }>(`/admin/stats/channels?days=${days}&limit=100&min_error_bp=${CHANNEL_ALERT_BP}`),
    enabled: canBilling && statsAvailable,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  })
  const models = useQuery({
    queryKey: qk.adminModels,
    // 只要「未定价」的第一个名字和数量：交给后端筛（`unpriced` 与下面的 `pricing_mode === null` 同一判据）。
    // 不传 limit 只回第一页 20 个，第 21 个以后的未定价模型原先看不到名字
    queryFn: () => apiFetch<{ data: ModelRow[]; unpriced?: number }>('/admin/models?unpriced=true&limit=1'),
    enabled: canPricing,
    staleTime: 60_000,
    retry: false,
  })
  const pools = useQuery({
    queryKey: qk.adminPools,
    // 逐页拿全：只看第一页时第 21 个以后的空池子不会被提醒
    queryFn: async () => ({ data: await loadAll<PoolRow>('/admin/pools', (p) => p.pool_code) }),
    enabled: canAllChannels,
    staleTime: 60_000,
    retry: false,
  })
  const drift = useQuery({
    queryKey: qk.reconciliation,
    // 该端点返回 { drift_count, drifts }；首页待办优先命中 worker 写进 Redis 的对账快照，点刷新才现场重算
    queryFn: () => dashboardCachedFetch<ReconResp>('/admin/reconciliation'),
    enabled: canBilling,
    staleTime: 60_000,
    retry: false,
  })
  // 全链路健康（与 MCP diagnose 同一函数）：组件不可达与积压是最紧急的一类待办，
  // 30s 轮询——它们变化的时间尺度是分钟，不需要秒级
  const health = useDashboardHealth()

  const items: Item[] = []

  // 组件不可达：账本链路（PG/Redis）挂了付费请求全部 fail-closed，是最高优先级
  const h = health.isError ? undefined : health.data
  if (h) {
    const down: string[] = []
    if (!h.postgres) down.push('PostgreSQL')
    if (!h.redis) down.push('Redis')
    if (h.clickhouse === false) down.push('ClickHouse')
    if (down.length > 0) {
      items.push({
        key: 'component-down',
        summary: t('admin:dashboardConnectionIssue'),
        text: t('admin:attnComponentDown', { names: down.join(' / ') }),
        action: t('admin:attnGoMonitor'),
        to: '/admin/monitor',
        tone: 'destructive',
      })
    }
    // DLQ 有死信 = 有账写不进 CH，统计口径已开始漂移；outbox 积压 = worker 没跟上
    if (h.dlq_depth > 0) {
      items.push({
        key: 'dlq',
        summary: t('admin:dashboardLedgerIssue'),
        text: t('admin:attnDlq', { n: h.dlq_depth }),
        action: t('admin:attnGoDlq'),
        to: '/admin/ops',
        search: { tab: 'dlq' },
        tone: 'destructive',
      })
    }
    if (h.outbox_pending >= 1_000) {
      items.push({
        key: 'outbox',
        summary: t('admin:dashboardBacklogIssue'),
        text: t('admin:attnOutbox', { n: h.outbox_pending }),
        action: t('admin:attnGoOps'),
        to: '/admin/ops',
        search: { tab: 'dlq' },
        tone: 'warning',
      })
    }
    if (h.cooling_keys > 0) {
      items.push({
        key: 'cooling',
        summary: t('admin:dashboardKeyIssue'),
        text: t('admin:attnCooling', { n: h.cooling_keys }),
        action: t('admin:attnGoChannels'),
        to: '/admin/channels',
        tone: 'warning',
      })
    }
  }

  // 未定价模型：建了模型却没配价，请求会被直接拒——属于"配了一半"的典型漏项
  const unpriced = (models.isError ? [] : models.data?.data ?? []).filter((m) => m.pricing_mode === null)
  const stock = inventory.isError ? undefined : inventory.data
  const unpricedCount = stock ? Math.max(0, stock.models.total - stock.models.priced) : (models.isError ? undefined : models.data?.unpriced) ?? unpriced.length
  if (unpricedCount > 0) {
    items.push({
      key: 'unpriced',
      summary: t('admin:dashboardPricingIssue'),
      text: unpriced[0]?.model_name ? t('admin:attnUnpriced', { n: unpricedCount, first: unpriced[0].model_name }) : t('admin:dashboardUnpricedAction', { n: unpricedCount }),
      action: t('admin:attnGoPricing'),
      to: '/admin/pricing',
      tone: 'destructive',
    })
  }

  for (const [index, { issue }] of channelIssues.entries()) {
    const mine = ownIssues[index]
    const n = scope === 'all' ? stock?.channels[issue] : mine?.isSuccess ? mine.data.total : 0
    if (!n) continue
    items.push({
      key: issue,
      summary: t('admin:dashboardAvailabilityIssue'),
      text: t(issue === 'auto_disabled' ? 'admin:invChannelsAutoDisabled' : 'admin:invChannelsNoKey', { n }),
      action: t('admin:attnGoChannels'),
      to: '/admin/channels',
      search: { issue },
      tone: 'destructive',
    })
  }

  // 空池：分组指向它就等于该组无可用渠道，症状是 503 而原因很不直观；若全站尚无任何渠道，直接引向新建渠道
  const emptyPools = (pools.data?.data ?? []).filter((p) => p.channel_count === 0)
  if (emptyPools.length > 0) {
    const noChannelsYet = stock?.channels.total === 0
    items.push({
      key: 'empty-pool',
      summary: t('admin:dashboardPoolIssue'),
      text: t('admin:attnEmptyPool', {
        n: emptyPools.length,
        first: emptyPools[0]?.pool_code ?? '',
      }),
      action: noChannelsYet ? t('admin:adminOnboardingStep1Action') : t('admin:attnGoPools'),
      to: noChannelsYet ? '/admin/channels' : '/admin/pools',
      search: noChannelsYet ? { tab: 'create' } : undefined,
      tone: 'warning',
    })
  }

  // 渠道健康只支持滚动窗口，自定义日期时单独标明告警所用的时段。
  // id=0 不是渠道，是请求在选到渠道之前就失败的聚合桶（没有可用渠道、客户端提前断开等），
  // 单列一条，不算进"N 个渠道"。
  const span = independentWindow
    ? t('admin:attnIndependentWindow', { days })
    : days === 1 ? t('admin:attnWindow24h') : t('admin:lastDays', { days })
  const channelStats = channels.isPlaceholderData ? [] : channels.data?.data ?? []
  const bad = channelStats.filter((c) => c.channel_id > 0 && c.error_rate_bp >= CHANNEL_ALERT_BP)
  if (bad.length > 0) {
    items.push({
      key: 'bad-channel',
      summary: t('admin:dashboardChannelIssue'),
      text: t('admin:attnBadChannel', {
        span,
        n: bad.length,
        // 示例优先挑有名字的渠道
        first: maskEmails(bad.find((c) => c.name)?.name ?? '') || t('admin:dashboardUnnamedChannel', { id: bad[0].channel_id }),
      }),
      action: t('admin:attnGoQuality'),
      to: '/admin/quality',
      search: { days, tab: 'channels' },
      tone: 'destructive',
    })
  }
  const unassigned = channelStats.find((c) => c.channel_id === 0 && c.errors > 0)
  if (unassigned) {
    items.push({
      key: 'unassigned-failures',
      summary: t('admin:dashboardChannelIssue'),
      text: t('admin:attnUnassignedFailures', { span, n: unassigned.errors }),
      action: t('admin:attnGoQuality'),
      to: '/admin/quality',
      search: { days, tab: 'channels' },
      tone: 'warning',
    })
  }

  // 对账漂移：Redis/PG/CH 三方口径不一致，属于要人工介入的账目问题
  const drifted = drift.data?.drifts ?? []
  if (drifted.length > 0) {
    items.push({
      key: 'drift',
      summary: t('admin:dashboardBalanceIssue'),
      text: t('admin:attnDrift', { n: drifted.length }),
      action: t('admin:attnGoReconcile'),
      to: '/admin/ops',
      search: { tab: 'reconciliation' },
      tone: 'destructive',
    })
  }

  const queries = [channels, models, pools, drift, health, inventory, ...ownIssues]
  const incomplete = queries.some((query) => query.isError)
  items.sort((a, b) => Number(b.tone === 'destructive') - Number(a.tone === 'destructive'))

  return { items, incomplete, retry: () => Promise.all(queries.filter((query) => query.isError).map((query) => query.refetch())) }
}

const COLLAPSED_LIMIT = 4

/// 待办条：一张卡，每项一行——严重 / 提醒标签、标题、说明，行末是去处理的入口。
/// 全部清空时不占位（页头的服务状态已经说明系统是好的）；检查没做完也不报“暂无待办”，
/// 检查失败则保留一行提示和重试。桌面每行两项，超过四项在原位展开。
export function AttentionStrip({ days, independentWindow }: { days: number; independentWindow: boolean }) {
  const { t } = useTranslation()
  const { items, incomplete, retry } = useAttention(days, independentWindow)
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  useEffect(() => { setExpanded(false) }, [days])
  if (items.length === 0 && !incomplete) return null
  const visible = expanded ? items : items.slice(0, COLLAPSED_LIMIT)
  const hiddenCritical = items.slice(visible.length).filter((item) => item.tone === 'destructive').length
  const hiddenCriticalId = `${listId}-critical`

  return <section id="dashboard-attention" tabIndex={-1} aria-label={t('admin:dashboardPriorityActions')}
    className="min-w-0 scroll-mt-20 overflow-hidden rounded-xl border border-border bg-card shadow-card outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
    {items.length > 0 && <div id={listId} className="flex flex-wrap gap-px bg-border">
      {visible.map((item) => {
        const critical = item.tone === 'destructive'
        return <Link key={item.key} to={item.to} search={item.search}
          className={cn(
            'group relative grid min-h-11 min-w-0 flex-1 basis-[22.5rem] grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 bg-card px-3 py-2 text-[13px] [overflow-wrap:anywhere] outline-none transition-[color,background-color,border-color] hover:bg-muted/45 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
            critical && 'bg-[color-mix(in_oklab,var(--destructive)_4%,var(--card))] dark:bg-[color-mix(in_oklab,var(--destructive)_7%,var(--card))]',
          )}>
          <span className={cn('rounded-[5px] px-2 py-0.5 text-xs font-semibold whitespace-nowrap ring-1 ring-inset', critical ? 'bg-destructive-soft text-destructive-ink ring-destructive-soft-border' : 'bg-warning-soft text-warning-ink ring-warning-soft-border')}>{critical ? t('admin:attnCritical') : t('admin:attnNotice')}</span>
          <span className="min-w-0 leading-5"><b className="font-semibold @max-sm:sr-only">{item.summary} · </b><span className="text-muted-foreground @max-sm:text-foreground">{item.text}</span></span>
          <span className="flex min-w-0 items-center font-medium text-primary-ink group-hover:underline @sm:max-w-24 @sm:text-end">
            <span className="@max-sm:sr-only">{item.action}</span>
            <ChevronRight aria-hidden className="size-4 @sm:hidden" />
          </span>
        </Link>
      })}
    </div>}
    {items.length > COLLAPSED_LIMIT && <div className="border-t border-border px-1.5">
      <button type="button" aria-expanded={expanded} aria-controls={listId}
        aria-label={expanded ? t('admin:dashboardShowLess') : t('admin:dashboardAllIssues', { count: items.length })}
        aria-describedby={hiddenCritical > 0 ? hiddenCriticalId : undefined}
        onClick={() => setExpanded(value => !value)} className="disclosure-trigger flex w-full flex-wrap">
        {expanded ? t('admin:dashboardShowLess') : t('admin:dashboardAllIssues', { count: items.length })}
        {hiddenCritical > 0 && <span id={hiddenCriticalId} className="text-xs font-medium text-destructive-ink">{t('admin:dashboardHiddenCritical', { n: hiddenCritical })}</span>}
      </button>
    </div>}
    {incomplete && <div role="alert" className={cn('flex min-w-0 items-center gap-2 px-3.5 py-2 text-[13px] text-muted-foreground', items.length > 0 && 'border-t border-border')}>
      <TriangleAlert aria-hidden className="h-3.5 w-3.5 shrink-0 text-warning-ink" />
      <span className="min-w-0 flex-1">{t('admin:dashboardChecksIncomplete')}</span>
      <Button size="xs" variant="outline" onClick={() => void retry()}>{t('common:retry')}</Button>
    </div>}
  </section>
}
