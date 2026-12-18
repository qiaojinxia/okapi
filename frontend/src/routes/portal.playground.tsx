import { createFileRoute } from '@tanstack/react-router'
import { PlaygroundPage } from '@/features/playground/PlaygroundPage'
import { posInt, text } from '@/lib/search-params'

export const Route = createFileRoute('/portal/playground')({
  staticData: { fitViewport: true },
  validateSearch: (search: Record<string, unknown>): { api_key_id?: number; model?: string } => ({
    api_key_id: posInt(search.api_key_id), model: text(search.model),
  }),
  component: PlaygroundPage,
})
