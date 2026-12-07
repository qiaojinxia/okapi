import { createFileRoute } from '@tanstack/react-router'
import { ProxiesPage } from '@/features/proxies/ProxiesPage'
import { type PageSearch, pageSearch } from '@/hooks/use-pagination'

const PROXY_TABS = ['proxies', 'groups', 'traffic'] as const
export type ProxyTab = (typeof PROXY_TABS)[number]

export interface ProxiesSearch extends PageSearch {
  tab?: ProxyTab
}

export const Route = createFileRoute('/admin/proxies')({
  staticData: { fitViewport: true },
  validateSearch: (search: Record<string, unknown>): ProxiesSearch => ({
    ...pageSearch(search),
    tab: typeof search.tab === 'string' && (PROXY_TABS as readonly string[]).includes(search.tab)
      ? (search.tab as ProxyTab)
      : undefined,
  }),
  component: ProxiesPage,
})
