import { createFileRoute } from '@tanstack/react-router'
import { RevenuePage } from '@/features/revenue/RevenuePage'
import { posInt } from '@/lib/search-params'

const REVENUE_TABS = ['revenue', 'leaderboard'] as const
export type RevenueTab = (typeof REVENUE_TABS)[number]

export interface RevenueSearch {
  tab?: RevenueTab
  days?: number
}

export const Route = createFileRoute('/admin/revenue')({
  validateSearch: (search: Record<string, unknown>): RevenueSearch => {
    const days = posInt(search.days)
    return {
      tab: typeof search.tab === 'string' && (REVENUE_TABS as readonly string[]).includes(search.tab)
        ? (search.tab as RevenueTab)
        : undefined,
      days: days && [1, 7, 30, 90].includes(days) ? days : undefined,
    }
  },
  component: RevenuePage,
})
