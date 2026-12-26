import type { TopupResp } from '@/features/topup/payment'

export interface PublicPlan {
  plan_code: string
  display_name: string
  quota_micro: number
  price_micro: number
  purchasable: boolean
  period: 1 | 2 | 3 | 4
  window_hours: number | null
  weekly_quota_micro: number | null
  duration_days: number
  group_code: string | null
  description: string | null
  sort_order: number
}

export interface SubscriptionView {
  id: number
  plan_code: string
  display_name: string
  period: 1 | 2 | 3 | 4
  window_hours: number | null
  status: 1 | 2 | 3
  quota_micro: number
  remaining_micro: number
  weekly_quota_micro: number | null
  weekly_remaining_micro: number | null
  group_code: string | null
  granted_group: boolean
  starts_at: string
  expires_at: string
  window_start: string
  window_end: string
  week_window_start: string | null
  week_window_end: string | null
  /// 0 = 池当前不可用（滚窗前的短暂间隙）。
  pool_until_unix: number
  source: string
}

export interface WalletCheckoutResp {
  order_no: string
  gateway: 'wallet'
  paid: true
  outcome: 'activated' | 'renewed'
  plan_code: string
  price_micro: number
  balance_after_micro: number | null
  pending: boolean
}

export type CheckoutResp = TopupResp | WalletCheckoutResp

/// 历史行（后端 store 结构直出，无 remaining）。
export interface SubscriptionHistory {
  id: number
  plan_code: string
  display_name: string
  status: 1 | 2 | 3
  quota_micro: number
  starts_at: string
  expires_at: string
}

export interface MySubscription {
  subscription: SubscriptionView | null
  history: SubscriptionHistory[]
}
