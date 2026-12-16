import { FreshnessNotice } from '@/components/freshness-notice'
import { TimeChart } from '@/components/ui/time-chart'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { MarginResp } from '@/features/stats/types'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatBp, formatCount, formatMoney, formatMoneyAggregate, formatRatio } from '@/lib/money'
import { InlineStat } from '@/components/ui/stat'
import { healthVariant } from '@/features/stats/ChannelHealthCard'
import { qk } from '@/lib/query-keys'
import { calendarDays } from '@/features/portal-overview/usage-chart-data'

interface CashflowBucket {
  recharge_micro: number
  granted_micro: number
  clawed_micro: number
  expired_micro: number
}

/// 资金流入行（/admin/stats/cashflow，PG-only）。
///
/// 与下方消费图是一进一出的两面：图回答"用户花了多少"，这行回答"钱进来了
/// 多少"。充值与兑换入账分列——兑换码可能线下售出也可能是补偿，混成一个数
/// 会高估现金流。
function CashflowRow({ days }: { days: number }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const q = useQuery({
    queryKey: qk.statsCashflow(days),
    queryFn: () =>
      apiFetch<{ today: CashflowBucket; window: CashflowBucket }>(
        `/admin/stats/cashflow?days=${days}`,
      ),
  })
  if (q.isError || !q.data) return null
  const w = q.data.window
  const item = (label: string, micro: number, tone?: 'success' | 'muted') => (
    <Badge variant={tone ?? 'muted'}>
      {label} {formatMoney(micro, locale)}
    </Badge>
  )
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground">{t('admin:cashflowTitle')}</span>
      {item(t('admin:cashflowRecharge'), w.recharge_micro, 'success')}
      {item(t('admin:cashflowGranted'), w.granted_micro)}
      {w.clawed_micro > 0 && item(t('admin:cashflowClawed'), w.clawed_micro)}
      {w.expired_micro > 0 && item(t('admin:cashflowExpired'), w.expired_micro)}
    </div>
  )
}

interface GroupRow {
  group: string
  group_ratio: string | null
  requests: number
  tokens: number
  amount_micro: number
  share_bp: number
  discount_micro: number
  errors: number
  error_rate_bp: number
}

/// 分组经营表（/admin/stats/groups，mv_group_day 首个控制面出口）。
///
/// 价格分组是站长的商业分层：把倍率和收入占比摆在同一行，才能看出
/// "vip 打了 8 折却贡献六成收入"或"free 组占了一半请求量却在烧错误率"。
function GroupsTable({ days }: { days: number }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const q = useQuery({
    queryKey: qk.statsGroups(days),
    queryFn: () => apiFetch<{ data: GroupRow[] }>(`/admin/stats/groups?days=${days}`),
  })
  const rows = q.data?.data ?? []
  if (q.isError || rows.length === 0) return null
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs text-muted-foreground">{t('admin:statByGroup')}</span>
      <Table>
        <THead>
          <Tr>
            <Th>{t('logs:group')}</Th>
            <Th>{t('admin:groupRatio')}</Th>
            <Th className="w-1/4">{t('admin:statErrorShare')}</Th>
            <Th>{t('admin:statAmount')}</Th>
            <Th>{t('admin:statDiscount')}</Th>
            <Th>{t('common:requests')}</Th>
            <Th>{t('admin:statErrorRate')}</Th>
          </Tr>
        </THead>
        <TBody>
          {rows.map((g) => (
            <Tr key={g.group}>
              <Td className="font-mono text-xs">{g.group}</Td>
              <Td className="text-xs">{g.group_ratio ? `×${formatRatio(g.group_ratio)}` : '—'}</Td>
              <Td>
                <div className="flex items-center gap-2">
                  <div className="h-2 flex-1 overflow-hidden rounded bg-muted">
                    <div
                      className="h-full bg-primary/70"
                      style={{ width: `${Math.max(1, g.share_bp / 100)}%` }}
                    />
                  </div>
                  <span className="w-14 shrink-0 text-right text-xs">{formatBp(g.share_bp, locale)}</span>
                </div>
              </Td>
              <Td>{formatMoney(g.amount_micro, locale)}</Td>
              <Td>{formatMoney(g.discount_micro, locale)}</Td>
              <Td>{formatCount(g.requests, locale)}</Td>
              <Td>
                <Badge variant={healthVariant(g.error_rate_bp)}>{formatBp(g.error_rate_bp, locale)}</Badge>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </div>
  )
}

export function RevenueCard({ days }: { days: number }) {
  const { t, i18n } = useTranslation()
  const q = useQuery({
    queryKey: qk.statsMargin(days),
    queryFn: () => apiFetch<MarginResp>(`/admin/stats/margin?days=${days}`),
  })
  const total = q.data?.total
  // 成本采集上线前的历史行成本恒 0：窗口内一笔成本都没有就不画成本柱、不出毛利
  const hasCost = (total?.cost_known_requests ?? 0) > 0
  const money = (micro?: number | null) => micro == null ? '—' : formatMoneyAggregate(micro, i18n.language, true)
  const margin = hasCost ? total?.known_margin_micro : null
  const source = new Map((q.data?.data ?? []).map((row) => [row.day, row]))
  const dates = q.data?.window ? calendarDays(q.data.window.start_date, q.data.window.end_date) : [...source.keys()].sort()
  const chart = dates.map(bucket => {
    const row = source.get(bucket)
    return {
      bucket,
      amount: (row?.amount_micro ?? 0) / 1_000_000,
      discount: (row?.discount_micro ?? 0) / 1_000_000,
      cost: (row?.cost_known_requests ?? 0) > 0 && row?.known_cost_micro != null ? row.known_cost_micro / 1_000_000 : null,
    }
  })

  return (
    <Card className="@container/revenue min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-3 pt-3 pb-0 sm:px-5">
        <CardTitle>{t('admin:statRevenue')}</CardTitle>
        {q.isSuccess && total && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
          <span className="text-muted-foreground">{t('common:requests')} {formatCount(total.requests, i18n.language)}</span>
          <Badge variant={total.requests && total.error_rate_bp != null ? healthVariant(total.error_rate_bp) : 'muted'}>
            {t('admin:statErrorRate')} {total.requests && total.error_rate_bp != null ? formatBp(total.error_rate_bp, i18n.language) : '—'}
          </Badge>
        </div>}
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3 px-3 pt-3 sm:px-5">
        {q.isError ? (
          <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
        ) : q.isPending ? <LoadingState /> : !q.data?.data.length ? <EmptyState hint={t('admin:trendEmptyHint')} /> : (
          <>
            <div data-slot="revenue-totals" className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border tabular-nums [overflow-wrap:anywhere] @min-[45rem]/revenue:grid-cols-4 [&>div]:bg-card [&>div]:p-3 [&>div>span:first-child]:text-xs [&>div>span:last-child]:text-lg">
              <InlineStat label={t('admin:statAmount')} value={money(total?.amount_micro)} />
              <InlineStat label={t('admin:statDiscount')} value={money(total?.discount_micro)} />
              <InlineStat label={t('admin:statUpstreamCost')} value={hasCost ? money(total?.known_cost_micro) : '—'} />
              <InlineStat label={t('analysis:coveredMargin')} value={money(margin)} tone={margin == null || margin === 0 ? 'default' : margin < 0 ? 'bad' : 'good'} />
            </div>
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
              {hasCost ? <span className="font-medium tabular-nums">{t('analysis:coverage', { v: total?.cost_coverage_bp == null ? '—' : formatBp(total.cost_coverage_bp, i18n.language) })}</span>
                : <span title={t('admin:statMarginPendingHint')} className="font-medium text-warning-ink">{t('admin:statMarginPending')}</span>}
              <span className="text-muted-foreground">{t('analysis:costHint')}</span>
            </div>
            <FreshnessNotice value={q.data?.window?.freshness} />
            <CashflowRow days={days} />
            <TimeChart compact key={String(hasCost)} label={t('admin:statRevenue')} data={chart} unit="USD" defaultType="bar" format={(value) => money(Math.round(value * 1_000_000))} series={[
              { key: 'amount', label: t('admin:statAmount'), color: 'var(--color-primary)' },
              { key: 'discount', label: t('admin:statDiscount'), color: 'var(--color-chart-2)' },
              ...(hasCost ? [{ key: 'cost', label: t('admin:statUpstreamCost'), color: 'var(--color-warning)' }] : []),
            ]} />
            {q.data?.window && <p className="text-xs text-muted-foreground">{q.data.window.start_date} — {q.data.window.end_date} · {q.data.window.timezone}</p>}
            <GroupsTable days={days} />
          </>
        )}
      </CardContent>
    </Card>
  )
}
