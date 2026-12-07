import { createFileRoute } from '@tanstack/react-router'
import { OpsPage } from '@/features/ops/OpsPage'

const OPS_TABS = ['refund', 'dlq', 'reconciliation', 'retention', 'margin'] as const
export type OpsTab = (typeof OPS_TABS)[number]

export interface OpsSearch {
  tab?: OpsTab
}

export const Route = createFileRoute('/admin/ops')({
  validateSearch: (search: Record<string, unknown>): OpsSearch => ({
    tab: typeof search.tab === 'string' && (OPS_TABS as readonly string[]).includes(search.tab)
      ? (search.tab as OpsTab)
      : undefined,
  }),
  component: OpsPage,
})
