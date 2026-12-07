import { createFileRoute } from '@tanstack/react-router'
import { LedgerPage } from '@/features/ledger/LedgerPage'

const LEDGER_TABS = ['ledger', 'orders'] as const
export type LedgerTab = (typeof LEDGER_TABS)[number]

export interface LedgerSearch {
  tab?: LedgerTab
}

export const Route = createFileRoute('/portal/ledger')({
  staticData: { fitViewport: true },
  validateSearch: (search: Record<string, unknown>): LedgerSearch => ({
    tab: typeof search.tab === 'string' && (LEDGER_TABS as readonly string[]).includes(search.tab)
      ? (search.tab as LedgerTab)
      : undefined,
  }),
  component: LedgerPage,
})
