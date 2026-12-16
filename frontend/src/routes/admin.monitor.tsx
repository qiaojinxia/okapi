import { createFileRoute } from '@tanstack/react-router'
import { MonitorPage } from '@/features/monitor/MonitorPage'

const MONITOR_TABS = ['overview', 'metrics', 'trends', 'logs'] as const
export type MonitorTab = (typeof MONITOR_TABS)[number]

const METRIC_VIEWS = ['pulse', 'upstream', 'routes', 'jobs', 'nodes'] as const
export type MetricView = (typeof METRIC_VIEWS)[number]

export interface MonitorSearch {
  tab?: MonitorTab
  view?: MetricView
}

export const Route = createFileRoute('/admin/monitor')({
  validateSearch: (search: Record<string, unknown>): MonitorSearch => ({
    tab: typeof search.tab === 'string' && (MONITOR_TABS as readonly string[]).includes(search.tab)
      ? (search.tab as MonitorTab)
      : undefined,
    view: search.tab === 'metrics' && typeof search.view === 'string' && (METRIC_VIEWS as readonly string[]).includes(search.view)
      ? search.view as MetricView : undefined,
  }),
  component: MonitorPage,
})
