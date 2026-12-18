import { createFileRoute } from '@tanstack/react-router'
import { PortalKeysPage } from '@/features/portal-keys/PortalKeysPage'
import { pageSearch } from '@/hooks/use-pagination'
import { flag } from '@/lib/search-params'

export const Route = createFileRoute('/portal/keys')({
  staticData: { fitViewport: true },
  validateSearch: (search: Record<string, unknown>): ReturnType<typeof pageSearch> & { create?: true } => ({
    ...pageSearch(search), create: flag(search.create),
  }),
  component: PortalKeysPage,
})
