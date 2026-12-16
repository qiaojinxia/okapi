import { createFileRoute } from '@tanstack/react-router'
import { MonitorPage } from '@/features/monitor/MonitorPage'
import type { RouteChartMetric, RouteRoleFilter, RouteSortKey } from '@/features/monitor/MetricsCharts'
import { oneOf, posInt } from '@/lib/search-params'

const MONITOR_TABS = ['overview', 'metrics', 'trends', 'logs'] as const
export type MonitorTab = (typeof MONITOR_TABS)[number]
const METRIC_VIEWS = ['pulse', 'upstream', 'routes', 'jobs', 'nodes'] as const
export type MetricView = (typeof METRIC_VIEWS)[number]
const TREND_GROUPS = ['traffic', 'resource', 'middleware', 'delivery'] as const
export type TrendGroup = (typeof TREND_GROUPS)[number]

export interface MonitorSearch {
  tab?: MonitorTab
  view?: MetricView
  rank?: Exclude<RouteSortKey, 'p99'>
  role?: RouteRoleFilter
  mode?: RouteChartMetric
  sort?: RouteSortKey
  group?: TrendGroup
  hours?: 1 | 6 | 24
}

export const Route = createFileRoute('/admin/monitor')({
  validateSearch: (search: Record<string, unknown>): MonitorSearch => {
    const tab = oneOf(search.tab, MONITOR_TABS)
    if (tab === 'metrics') return {
      tab, view: oneOf(search.view, METRIC_VIEWS),
      rank: oneOf(search.rank, ['total', 'p95', 'errors'] as const),
      role: oneOf(search.role, ['gateway', 'console'] as const),
      mode: oneOf(search.mode, ['status'] as const),
      sort: oneOf(search.sort, ['p95', 'p99', 'errors'] as const),
    }
    if (tab === 'trends') {
      const hours = posInt(search.hours)
      return { tab, group: oneOf(search.group, TREND_GROUPS), hours: hours === 1 || hours === 24 ? hours : undefined }
    }
    return { tab }
  },
  component: MonitorPage,
})
