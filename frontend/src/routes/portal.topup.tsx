import { createFileRoute } from '@tanstack/react-router'
import { TopupPage } from '@/features/topup/TopupPage'

export interface TopupSearch {
  amount?: number
}

export const Route = createFileRoute('/portal/topup')({
  validateSearch: (search: Record<string, unknown>): TopupSearch => {
    const raw = search.amount
    const num = typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+(\.\d{1,2})?$/.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN
    return {
      amount: Number.isFinite(num) && num > 0 ? Math.round(num * 100) / 100 : undefined,
    }
  },
  component: TopupPage,
})
