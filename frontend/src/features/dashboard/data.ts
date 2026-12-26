import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { ChannelIssueFilter } from '@/features/channels/types'
import { cubeParams } from '@/lib/cube'
import type { InventoryResp, TrendResp } from '@/lib/cube'
import { usePermission, useStatsAvailable } from '@/hooks/use-auth'
import { apiFetch, PREFER_CACHED } from '@/lib/api'
import { qk } from '@/lib/query-keys'
import type { RankingMetric } from './types'
import type { OverviewResp } from './types'
import type { DateRange } from '@/components/ui/date-range'
import { dashboardOverviewKey, dashboardSearch } from './period'

export const DASHBOARD_RANKING_LIMIT = 5
export const DASHBOARD_STALE_TIME = 15_000
// 首页只读排行的金额 / 请求 / Token 与占比，不展示延迟、缓存等测量口径，也不展示环比：
// fields=core 走精简数据源，compare=false 省掉整条上期查询。完整源每条查询要 ~5s 的规划时间。
export function dashboardBreakdownParams(days: number, by: 'model' | 'channel', metric: RankingMetric = 'amount', range?: DateRange | null) {
  const params = new URLSearchParams(cubeParams(dashboardSearch(days, range), { by, limit: String(DASHBOARD_RANKING_LIMIT), metric: metric === 'amount' ? undefined : metric }))
  params.set('cached', 'true')
  params.set('fields', 'core')
  params.set('compare', 'false')
  return params.toString()
}

// 趋势图只读每个桶的请求 / 金额 / Token：精简查询，毫秒级返回，不等质量与 Token 构成。
export function dashboardChartParams(days: number, range?: DateRange | null) {
  const params = new URLSearchParams(cubeParams(dashboardSearch(days, range), { metric: 'amount' }))
  params.set('cached', 'true')
  params.set('fields', 'core')
  return params.toString()
}

// 费用、质量与 Token 构成需要全部测量口径（用量来源、缓存、延迟……）；首页不展示环比，不查上期。
export function dashboardTrendParams(days: number, range?: DateRange | null) {
  const params = new URLSearchParams(cubeParams(dashboardSearch(days, range), { metric: 'amount' }))
  params.set('cached', 'true')
  params.set('compare', 'false')
  return params.toString()
}

let freshQueries = 0
export async function withFreshDashboardQueries(fetch: () => Promise<void>) {
  freshQueries += 1
  try { await fetch() } finally { freshQueries -= 1 }
}

export function dashboardFetch<T>(path: string) {
  return apiFetch<T>(path, { fresh: freshQueries > 0 })
}

/// 首页待办 / 状态条优先命中服务端短缓存快照（保持 URL 契约不变），手动刷新时退回 `Cache-Control: no-cache`。
export function dashboardCachedFetch<T>(path: string) {
  const fresh = freshQueries > 0
  return apiFetch<T>(path, {
    fresh,
    headers: fresh ? undefined : PREFER_CACHED,
  })
}

export const channelIssues = (['auto_disabled', 'no_key'] as const satisfies readonly ChannelIssueFilter[]).map(issue => ({
  issue,
  queryKey: qk.adminChannelsPage('', '', '', { offset: 0, limit: 1 }, issue),
}))

export function useDashboardInventory() {
  const can = usePermission()
  const statsAvailable = useStatsAvailable()
  return useQuery({
    queryKey: qk.statsInventory,
    queryFn: ({ client, queryKey }) => apiFetch<InventoryResp>('/admin/stats/inventory', {
      fresh: freshQueries > 0 || client.getQueryState(queryKey)?.isInvalidated,
    }),
    enabled: can('billing.read') && statsAvailable,
    staleTime: 60_000,
    retry: false,
  })
}

export function useDashboardOverview(days: number, range?: DateRange | null) {
  const can = usePermission()
  const statsAvailable = useStatsAvailable()
  const enabled = can('billing.read') && statsAvailable
  const params = cubeParams(dashboardSearch(days, range), { cached: 'true' })
  const query = useQuery({ queryKey: dashboardOverviewKey(days, range), queryFn: () => dashboardFetch<OverviewResp>(`/admin/stats/overview?${params}`), enabled, staleTime: DASHBOARD_STALE_TIME, placeholderData: keepPreviousData, retry: false })
  // 切换时只沿用服务端的「今天」维持日期选择器，不沿用任何统计窗口。
  const current = query.isSuccess && !query.isPlaceholderData ? query.data : undefined
  const rangeUnavailable = !!range && !!current && (current.calendar?.start_date !== range.start || current.calendar?.end_date !== range.end)
  return {
    data: rangeUnavailable ? undefined : current,
    today: query.data?.calendar?.today,
    loading: enabled && (query.isPending || query.isPlaceholderData),
    rangeUnavailable,
    error: query.error,
    refetch: query.refetch,
  }
}

/// 上一个等长周期的汇总，只给指标卡算环比。今天视角不用（今天没过完，和昨天全天比没意义）；
/// 上期数据不再变化，缓存久一些，页面刷新也不跟着重查。
export function useDashboardPreviousOverview(days: number, current?: OverviewResp['calendar']) {
  const can = usePermission()
  const statsAvailable = useStatsAvailable()
  const range = current && days > 1 ? previousRange(current.start_date, days) : null
  return useQuery({
    queryKey: range ? dashboardOverviewKey(days, range) : qk.statsOverviewPrevious(days),
    queryFn: () => dashboardFetch<OverviewResp>(`/admin/stats/overview?${cubeParams(dashboardSearch(days, range), { cached: 'true' })}`),
    enabled: can('billing.read') && statsAvailable && range !== null,
    staleTime: 5 * 60_000,
    retry: false,
  })
}

function previousRange(start: string, days: number): DateRange | null {
  const first = Date.parse(`${start}T00:00:00Z`)
  if (Number.isNaN(first)) return null
  const day = (offset: number) => new Date(first + offset * 86_400_000).toISOString().slice(0, 10)
  return { start: day(-days), end: day(-1) }
}

export function useDashboardChart(days: number, range?: DateRange | null) {
  const can = usePermission()
  const statsAvailable = useStatsAvailable()
  const params = dashboardChartParams(days, range)
  return useQuery({ queryKey: qk.statsTrend(params), queryFn: () => dashboardFetch<TrendResp>(`/admin/stats/trend?${params}`), enabled: can('billing.read') && statsAvailable, staleTime: DASHBOARD_STALE_TIME, retry: false })
}

// 费用、质量与 Token 构成共用一次完整汇总查询，保持相同时间窗与数据口径。
export function useDashboardUsage(days: number, range?: DateRange | null) {
  const can = usePermission()
  const statsAvailable = useStatsAvailable()
  const params = dashboardTrendParams(days, range)
  return useQuery({ queryKey: qk.statsTrend(params), queryFn: () => dashboardFetch<TrendResp>(`/admin/stats/trend?${params}`), enabled: can('billing.read') && statsAvailable, staleTime: DASHBOARD_STALE_TIME, retry: false })
}
