import { createFileRoute } from '@tanstack/react-router'
import { AffPage } from '@/features/aff/AffPage'

export const Route = createFileRoute('/portal/aff')({
  component: AffPage,
})
