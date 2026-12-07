import { createFileRoute } from '@tanstack/react-router'
import { PortalModelsPage } from '@/features/public-pricing/PublicPricingPage'
import { validateCatalogSearch } from '@/features/public-pricing/search'

export const Route = createFileRoute('/portal/models')({
  validateSearch: validateCatalogSearch,
  component: PortalModelsPage,
})
