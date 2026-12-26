import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Wallet } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { useConfirm } from '@/components/ui/confirm'
import { PageHeader } from '@/components/ui/page'
import { Segmented } from '@/components/ui/segmented'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { PaymentQrModal } from '@/features/topup/PaymentQrModal'
import type { QrOrderSession } from '@/features/topup/PaymentQrModal'
import { gotoPayment, isQrPayUrl, resolveOnlineGateways } from '@/features/topup/payment'
import type { OnlineGateway } from '@/features/topup/payment'
import { useMe } from '@/hooks/use-auth'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatMoney } from '@/lib/money'
import { newOperationKey } from '@/lib/operation-key'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { CurrentSubscriptionCard } from './CurrentSubscriptionCard'
import { PlanCard, PlanGuideCard } from './PlanCard'
import type { CheckoutResp, MySubscription, PublicPlan, SubscriptionView } from './types'

export type { MySubscription, PublicPlan, SubscriptionView }

/// 门户套餐页（IMPLEMENTATION §11.28）：上方"我的订阅"，下方在售套餐卡。
///
/// 一个用户同一时刻只有一个订阅：当前套餐卡显示"续期"，其它卡在激活期内禁用并说明
/// 原因——后端 409 也拦，但付款前就该让人知道，而不是跳到支付页再被拒。
export function PortalPlansPage() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const queryClient = useQueryClient()
  const me = useMe()
  const { confirm, dialog } = useConfirm()
  const onlineGateways = resolveOnlineGateways(me.data?.payment_gateways)
  const [selectedGateway, setSelectedGateway] = useState<'wallet' | OnlineGateway>('wallet')
  const gateway: 'wallet' | OnlineGateway =
    selectedGateway === 'wallet' || onlineGateways.includes(selectedGateway)
      ? selectedGateway
      : 'wallet'
  const [error, setError] = useState<string | null>(null)
  const [qrOrder, setQrOrder] = useState<QrOrderSession | null>(null)

  const gatewayLabel = (gw: OnlineGateway) => {
    switch (gw) {
      case 'alipay': return t('portal:payGatewayAlipay')
      case 'wechat': return t('portal:payGatewayWechat')
      case 'stripe': return 'Stripe'
      default: return 'epay'
    }
  }

  const plans = useQuery({
    queryKey: qk.publicPlans,
    queryFn: () => apiFetch<{ data: PublicPlan[] }>('/api/plans'),
  })
  const mine = useQuery({
    queryKey: qk.mySubscription,
    queryFn: () => apiFetch<MySubscription>('/api/me/subscription'),
    // 滚窗由 worker 每分钟推进；页面停留时跟着刷
    refetchInterval: 60_000,
  })
  const current = mine.data?.subscription ?? null
  const renewable = plans.isSuccess && mine.isSuccess && current
    ? plans.data.data.find((p) => p.plan_code === current.plan_code && p.purchasable)
    : undefined
  const offers = plans.data?.data.filter((plan) => plan !== renewable) ?? []
  const walletBalanceMicro = me.data?.balance_micro ?? null

  // 钱包结账的幂等键：同一套餐在成功前的重试（代理超时但后端已扣款、再点一次）共用一个键，后端不会扣第二次；
  // 成功或换了套餐才换新键
  const walletAttempt = useRef<{ plan: string; key: string } | null>(null)
  const checkout = useMutation({
    mutationFn: ({ plan_code, gw }: { plan_code: string; gw: 'wallet' | OnlineGateway }) => {
      let headers: Record<string, string> | undefined
      if (gw === 'wallet') {
        if (walletAttempt.current?.plan !== plan_code) walletAttempt.current = { plan: plan_code, key: newOperationKey() }
        headers = { 'Idempotency-Key': walletAttempt.current.key }
      }
      return apiFetch<CheckoutResp>('/api/me/subscriptions/checkout', {
        method: 'POST',
        body: { plan_code, gateway: gw },
        headers,
      })
    },
    onSuccess: (data) => {
      setError(null)
      if ('paid' in data && data.paid) {
        walletAttempt.current = null
        toast.success(data.outcome === 'renewed' ? t('portal:subRenewed') : t('portal:subActivated'))
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: qk.me }),
          queryClient.invalidateQueries({ queryKey: qk.mySubscription }),
          queryClient.invalidateQueries({ queryKey: qk.myLedger }),
        ])
        return
      }
      if ('qr_code' in data && typeof data.qr_code === 'string' && data.qr_code !== '') {
        if (!isQrPayUrl(data.qr_code)) {
          setError(t('portal:topupNoUrl'))
          return
        }
        setQrOrder({
          order_no: data.order_no,
          gateway: data.gateway,
          qr_code: data.qr_code,
          pay_amount: data.pay_amount,
          currency: data.currency,
        })
        return
      }
      if (!('pay_url' in data) || data.pay_url === null) {
        setError(t('portal:topupNoUrl'))
        return
      }
      if (!gotoPayment(data)) setError(t('portal:topupNoUrl'))
    },
    onError: (err) => setError(describeError(err)),
  })

  const startCheckout = useCallback((plan: PublicPlan) => {
    if (gateway !== 'wallet') {
      checkout.mutate({ plan_code: plan.plan_code, gw: gateway })
      return
    }
    const isRenew = current?.plan_code === plan.plan_code
    const balance = walletBalanceMicro ?? 0
    const after = Math.max(0, balance - plan.price_micro)
    confirm({
      tone: 'default',
      title: isRenew
        ? t('portal:planWalletRenewTitle', { name: plan.display_name })
        : t('portal:planWalletBuyTitle', { name: plan.display_name }),
      description: t('portal:planWalletConfirmDesc', {
        price: formatMoney(plan.price_micro, locale),
        balance: formatMoney(balance, locale),
        after: formatMoney(after, locale),
      }),
      confirmLabel: isRenew ? t('portal:planRenew') : t('portal:planBuy'),
      onConfirm: () => checkout.mutate({ plan_code: plan.plan_code, gw: 'wallet' }),
    })
  }, [checkout, confirm, current?.plan_code, gateway, locale, t, walletBalanceMicro])

  const payment = (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
      <span className="text-xs font-medium text-muted-foreground max-lg:sr-only">{t('portal:planPayWith')}</span>
      <Segmented
        size="field"
        ariaLabel={t('portal:planPayWith')}
        value={gateway}
        onChange={(v) => setSelectedGateway(v as 'wallet' | OnlineGateway)}
        options={[
          { value: 'wallet', label: t('portal:planPayWallet') },
          ...onlineGateways.map((gw) => ({ value: gw, label: gatewayLabel(gw) })),
        ]}
      />
    </div>
  )

  const offer = (plan: PublicPlan) => (
    <PlanCard
      key={plan.plan_code}
      plan={plan}
      current={current}
      renewal={plan === renewable}
      gateway={gateway}
      walletBalanceMicro={walletBalanceMicro}
      locale={locale}
      busy={checkout.isPending && checkout.variables?.plan_code === plan.plan_code}
      anyBusy={checkout.isPending || !mine.isSuccess}
      onBuy={startCheckout}
    />
  )

  return (
    <div className="flex min-w-0 flex-col gap-3 sm:gap-4">
      {dialog}
      <PaymentQrModal order={qrOrder} kind="subscription" onClose={() => setQrOrder(null)} />
      <PageHeader
        title={t('portal:plansNav')}
        description={t('portal:plansDesc')}
        meta={gateway === 'wallet' && walletBalanceMicro !== null && (
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground tabular-nums">
            <Wallet aria-hidden className="size-3.5 text-primary-ink" />
            {t('portal:planWalletBalance', { amount: formatMoney(walletBalanceMicro, locale) })}
          </span>
        )}
        action={!current && payment}
      />

      <CurrentSubscriptionCard
        renewal={renewable && <div data-slot="plan-renewal" className="space-y-3 border-t border-border pt-3">{payment}{offer(renewable)}</div>}
        data={mine.data ?? null}
        pending={mine.isPending}
        error={mine.isError ? describeError(mine.error) : null}
        onRefresh={() => void queryClient.invalidateQueries({ queryKey: qk.mySubscription })}
      />

      {error !== null && <Alert tone="destructive" onClose={() => setError(null)}>{error}</Alert>}

      {plans.isError ? (
        <ErrorState message={describeError(plans.error)} onRetry={() => void plans.refetch()} />
      ) : plans.isPending ? (
        <TableSkeleton rows={3} cols={3} />
      ) : plans.data.data.length === 0 ? (
        <EmptyState hint={t('portal:plansEmpty')} />
      ) : offers.length === 0 ? (
        <PlanGuideCard horizontal />
      ) : offers.length === 1 ? (
        <div className="grid gap-3 sm:gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
          {offer(offers[0])}
          <PlanGuideCard />
        </div>
      ) : (
        <div className="flex flex-col gap-3 sm:gap-4">
          <div className={cn('grid gap-3 sm:grid-cols-2 sm:gap-4', offers.length > 2 && 'xl:grid-cols-3')}>
            {offers.map(offer)}
          </div>
          <PlanGuideCard horizontal />
        </div>
      )}
    </div>
  )
}
