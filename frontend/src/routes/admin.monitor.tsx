import { createFileRoute } from '@tanstack/react-router'
import { MonitorPage } from '@/features/monitor/MonitorPage'

const MONITOR_TABS = ['overview', 'metrics', 'trends', 'logs'] as const
export type MonitorTab = (typeof MONITOR_TABS)[number]

export interface MonitorSearch {
  tab?: MonitorTab
}

export const Route = createFileRoute('/admin/monitor')({
  validateSearch: (search: Record<string, unknown>): MonitorSearch => ({
    tab: typeof search.tab === 'string' && (MONITOR_TABS as readonly string[]).includes(search.tab)
      ? (search.tab as MonitorTab)
      : undefined,
  }),
  component: MonitorPage,
})
