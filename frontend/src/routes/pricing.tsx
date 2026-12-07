import { createFileRoute } from '@tanstack/react-router'
import { PublicPricingPage } from '@/features/public-pricing/PublicPricingPage'
import { validateCatalogSearch } from '@/features/public-pricing/search'

export const Route = createFileRoute('/pricing')({
  validateSearch: validateCatalogSearch,
  component: PublicPricingPage,
})
