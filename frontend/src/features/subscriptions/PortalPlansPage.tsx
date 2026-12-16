import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { ArrowRight, CalendarClock, Check, ChevronDown, RefreshCw, Sparkles, Ticket, Wallet } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useConfirm } from '@/components/ui/confirm'
import { PageHeader } from '@/components/ui/page'
import { Segmented } from '@/components/ui/segmented'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { toast } from '@/components/ui/toast'
import { PaymentQrModal } from '@/features/topup/PaymentQrModal'
import type { QrOrderSession } from '@/features/topup/PaymentQrModal'
import { gotoPayment, isQrPayUrl, resolveOnlineGateways } from '@/features/topup/payment'
import type { OnlineGateway, TopupResp } from '@/features/topup/payment'
import { useMe } from '@/hooks/use-auth'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatMoney } from '@/lib/money'
import { newOperationKey } from '@/lib/operation-key'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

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

interface WalletCheckoutResp {
  order_no: string
  gateway: 'wallet'
  paid: true
  outcome: 'activated' | 'renewed'
  plan_code: string
  price_micro: number
  balance_after_micro: number | null
  pending: boolean
}

type CheckoutResp = TopupResp | WalletCheckoutResp

/// 历史行（后端 store 结构直出，无 remaining）。
interface SubscriptionHistory {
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

  const startCheckout = (plan: PublicPlan) => {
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
  }

  return (
    <div className="flex min-w-0 flex-col gap-3 sm:gap-4">
      {dialog}
      <PaymentQrModal order={qrOrder} kind="subscription" onClose={() => setQrOrder(null)} />
      <PageHeader
        title={t('portal:plansNav')}
        description={t('portal:plansDesc')}
        meta={gateway === 'wallet' && walletBalanceMicro !== null && <span className="inline-flex items-center gap-1.5 font-medium text-foreground tabular-nums">
          <Wallet aria-hidden className="size-3.5 text-primary-ink" />
          {t('portal:planWalletBalance', { amount: formatMoney(walletBalanceMicro, locale) })}
        </span>}
        action={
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
        }
      />

      <CurrentSubscription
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
      ) : plans.data.data.length === 1 ? (
        <div className="grid gap-3 sm:gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
          <PlanCard
            plan={plans.data.data[0]}
            current={current}
            gateway={gateway}
            walletBalanceMicro={walletBalanceMicro}
            busy={checkout.isPending && checkout.variables?.plan_code === plans.data.data[0].plan_code}
            anyBusy={checkout.isPending}
            onBuy={() => startCheckout(plans.data.data[0])}
            locale={locale}
          />
          <PlanGuideCard />
        </div>
      ) : (
        <div className="flex flex-col gap-3 sm:gap-4">
          <div
            className={cn(
              'grid gap-3 sm:gap-4',
              plans.data.data.length === 2 ? 'md:grid-cols-2' : 'md:grid-cols-2 xl:grid-cols-3',
            )}
          >
            {plans.data.data.map((p) => (
              <PlanCard
                key={p.plan_code}
                plan={p}
                current={current}
                gateway={gateway}
                walletBalanceMicro={walletBalanceMicro}
                busy={checkout.isPending && checkout.variables?.plan_code === p.plan_code}
                anyBusy={checkout.isPending}
                onBuy={() => startCheckout(p)}
                locale={locale}
              />
            ))}
          </div>
          <PlanGuideCard horizontal />
        </div>
      )}
    </div>
  )
}

function PlanGuideCard({ horizontal = false }: { horizontal?: boolean }) {
  const { t } = useTranslation()
  const items = [
    { n: 1, title: t('portal:planGuideItem1Title'), desc: t('portal:planGuideItem1Desc') },
    { n: 2, title: t('portal:planGuideItem2Title'), desc: t('portal:planGuideItem2Desc') },
    { n: 3, title: t('portal:planGuideItem3Title'), desc: t('portal:planGuideItem3Desc') },
  ]
  return (
    <details className="group/guide w-full min-w-0 self-start rounded-xl border border-border/80 bg-muted/25 open:bg-card">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-xl px-4 text-sm font-medium outline-none hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <Sparkles aria-hidden className="size-4 text-primary-ink" />
        {t('portal:planGuideTitle')}
        <ChevronDown aria-hidden className="ml-auto size-4 text-muted-foreground motion-safe:transition-transform group-open/guide:rotate-180" />
      </summary>
      <div className={cn('px-4 pb-4', horizontal ? 'grid gap-4 md:grid-cols-3' : 'flex flex-col gap-3.5')}>
        {items.map((item) => (
          <div key={item.n} className="flex items-start gap-3">
            <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-primary-soft-border bg-primary-soft text-xs font-semibold text-primary-ink tabular-nums">
              {item.n}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">{item.title}</p>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{item.desc}</p>
            </div>
          </div>
        ))}
      </div>
    </details>
  )
}

function CurrentSubscription({
  data,
  pending,
  error,
  onRefresh,
}: {
  data: MySubscription | null
  pending: boolean
  error: string | null
  onRefresh: () => void
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  if (error !== null) return <ErrorState message={error} onRetry={onRefresh} />
  if (pending || data === null) return <TableSkeleton rows={2} cols={3} />
  const sub = data.subscription
  const fmt = (iso: string) => dayjs(iso).format('YYYY-MM-DD HH:mm')

  return (
    <Card>
      <CardHeader className={cn('flex flex-row items-center justify-between gap-3', sub !== null ? 'border-b border-border/60 pb-4' : 'px-4 py-2')}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <CardTitle className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-primary" />
            {t('portal:subCurrentTitle')}
          </CardTitle>
          {sub === null && <CardDescription>{t('portal:subNone')}</CardDescription>}
        </div>
        <Button variant="outline" size="icon" className="max-md:size-11" onClick={onRefresh} aria-label={t('common:refresh')}>
          <RefreshCw className="h-4 w-4" />
        </Button>
      </CardHeader>
      {sub !== null && (
        <CardContent className="flex flex-col gap-4 pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-semibold">{sub.display_name}</span>
            <Badge variant="muted" className="font-mono">{sub.plan_code}</Badge>
            <Badge variant="success" dot>{t('portal:subStatus_1')}</Badge>
            {sub.group_code !== null && (
              <Link
                to="/portal/models"
                search={{ group: sub.group_code, available: true }}
                title={t('portal:planGroupViewModels', { group: sub.group_code })}
                className="inline-flex max-w-full rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                <Badge variant="info" className="max-w-full whitespace-normal [overflow-wrap:anywhere] hover:opacity-85">{t('portal:planWithGroup', { group: sub.group_code })}</Badge>
              </Link>
            )}
          </div>
          <div className={cn('grid gap-4', sub.weekly_quota_micro != null && 'md:grid-cols-2')}>
            <QuotaBar
              label={
                sub.period === 4
                  ? t('portal:subWindowRemainingHours', { hours: sub.window_hours ?? 5 })
                  : t('portal:subRemaining')
              }
              remaining={sub.remaining_micro}
              quota={sub.quota_micro}
              footer={t('portal:subResetsAt', { at: fmt(sub.window_end) })}
              locale={locale}
            />
            {sub.weekly_quota_micro != null && (
              <QuotaBar
                label={t('portal:subWeeklyRemaining')}
                remaining={sub.weekly_remaining_micro ?? 0}
                quota={sub.weekly_quota_micro}
                footer={
                  sub.week_window_end
                    ? t('portal:subWeeklyResetsAt', { at: fmt(sub.week_window_end) })
                    : undefined
                }
                locale={locale}
              />
            )}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
            <span>{t('portal:subExpiresAt', { at: fmt(sub.expires_at) })}</span>
            {sub.pool_until_unix === 0 && <span className="text-warning-ink">{t('portal:subPoolGap')}</span>}
          </div>
        </CardContent>
      )}
      {data.history.some((h) => h.status !== 1) && (
        <CardContent className="pt-0">
          <details>
            <summary className="inline-flex min-h-8 cursor-pointer items-center rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">{t('portal:subHistory')}</summary>
            <Table className="mt-2">
              <THead>
                <Tr>
                  <Th>{t('portal:planName')}</Th>
                  <Th numeric>{t('portal:planQuota')}</Th>
                  <Th>{t('common:status')}</Th>
                  <Th>{t('portal:subEnded')}</Th>
                </Tr>
              </THead>
              <TBody>
                {data.history
                  .filter((h) => h.status !== 1)
                  .map((h) => (
                    <Tr key={h.id}>
                      <Td>
                        {h.display_name}{' '}
                        <span className="font-mono text-xs text-muted-foreground">{h.plan_code}</span>
                      </Td>
                      <Td numeric>{formatMoney(h.quota_micro, locale)}</Td>
                      <Td>
                        <Badge variant="muted">{t(`portal:subStatus_${h.status}`)}</Badge>
                      </Td>
                      <Td className="text-xs">{fmt(h.expires_at)}</Td>
                    </Tr>
                  ))}
              </TBody>
            </Table>
          </details>
        </CardContent>
      )}
    </Card>
  )
}

/// 本窗剩余进度条：越界为负已由后端钳 0。
function QuotaBar({
  label,
  remaining,
  quota,
  footer,
  locale,
}: {
  label: string
  remaining: number
  quota: number
  footer?: string
  locale: string
}) {
  const pct = quota > 0 ? Math.min(100, Math.max(0, (remaining / quota) * 100)) : 0
  const tone = pct <= 10 ? 'bg-destructive' : pct <= 30 ? 'bg-warning' : 'bg-primary'
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-sm font-semibold tabular-nums">
          {formatMoney(remaining, locale)}
          <span className="text-xs font-normal text-muted-foreground"> / {formatMoney(quota, locale)}</span>
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={label} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <div className={cn('h-full w-full origin-left rounded-full transition-transform duration-300', tone)} style={{ transform: `scaleX(${pct / 100})` }} />
      </div>
      {footer && <span className="text-xs text-muted-foreground">{footer}</span>}
    </div>
  )
}

function PlanCard({
  plan,
  current,
  gateway,
  walletBalanceMicro,
  busy,
  anyBusy,
  onBuy,
  locale,
}: {
  plan: PublicPlan
  current: SubscriptionView | null
  gateway: 'wallet' | OnlineGateway
  walletBalanceMicro: number | null
  busy: boolean
  anyBusy: boolean
  onBuy: () => void
  locale: string
}) {
  const { t } = useTranslation()
  const isCurrent = current?.plan_code === plan.plan_code
  const blocked = current !== null && !isCurrent
  const walletShortfall =
    plan.purchasable && gateway === 'wallet' && walletBalanceMicro !== null && walletBalanceMicro < plan.price_micro
      ? plan.price_micro - walletBalanceMicro
      : 0
  const periodTitle =
    plan.period === 4
      ? t('portal:planPerPeriod_4', {
          amount: formatMoney(plan.quota_micro, locale),
          hours: plan.window_hours ?? 5,
        })
      : t(`portal:planPerPeriod_${plan.period}`, { amount: formatMoney(plan.quota_micro, locale) })

  return (
    <Card className={cn('flex min-w-0 flex-col', isCurrent && 'border-primary-subtle-border ring-1 ring-primary-soft-border')}>
      <CardHeader className="flex-row flex-wrap items-baseline gap-x-2 px-4 pt-4 pb-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <CardTitle className="[overflow-wrap:anywhere]">{plan.display_name}</CardTitle>
          {isCurrent && (
            <Badge variant="default">
              <Check className="mr-1 h-3 w-3" />
              {t('portal:planCurrent')}
            </Badge>
          )}
        </div>
        <CardDescription className="font-mono text-xs [overflow-wrap:anywhere]">{plan.plan_code}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3 px-4 pt-0 pb-4">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-xs text-muted-foreground">{t('portal:planQuotaLabel')}</span>
          <span className="text-lg font-semibold tabular-nums [overflow-wrap:anywhere] sm:text-xl">{periodTitle}</span>
          <span className="text-xs text-muted-foreground">{t('portal:planValidFor', { days: plan.duration_days })}</span>
        </div>
        {(plan.weekly_quota_micro != null || plan.group_code !== null) && (
          <div className="flex flex-wrap gap-1.5">
            {plan.weekly_quota_micro != null && (
              <Badge variant="muted">
                {t('portal:planWeeklyCap', { amount: formatMoney(plan.weekly_quota_micro, locale) })}
              </Badge>
            )}
            {plan.group_code !== null && (
              <Link
                to="/portal/models"
                search={{ group: plan.group_code, available: true }}
                title={t('portal:planGroupViewModels', { group: plan.group_code })}
                className="inline-flex max-w-full rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                <Badge variant="info" className="max-w-full whitespace-normal [overflow-wrap:anywhere] hover:opacity-85">
                  {t('portal:planWithGroup', { group: plan.group_code })}
                </Badge>
              </Link>
            )}
          </div>
        )}
        <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          {plan.purchasable ? (
            <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="text-xs text-muted-foreground">{t('portal:planPriceLabel')}</span>
              <strong className="text-xl font-semibold tabular-nums [overflow-wrap:anywhere]">{formatMoney(plan.price_micro, locale)}</strong>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
              <Ticket aria-hidden className="size-4" />{t('portal:planNotForSale')}
            </span>
          )}
          {plan.purchasable ? (
            <Button
              size="sm"
              className="max-md:min-h-11"
              variant={isCurrent ? 'outline' : 'default'}
              loading={busy}
              disabled={blocked || walletShortfall > 0 || anyBusy}
              title={
                blocked
                  ? t('portal:planOtherActive')
                  : walletShortfall > 0
                    ? t('portal:planWalletInsufficient', { amount: formatMoney(walletShortfall, locale) })
                    : undefined
              }
              onClick={onBuy}
            >
              {isCurrent ? t('portal:planRenew') : t('portal:planBuy')}
              <ArrowRight className="h-4 w-4" />
            </Button>
          ) : (
            <Link to="/portal/topup" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              <Ticket className="h-3.5 w-3.5" />
              {t('portal:planRedeemLink')}
            </Link>
          )}
        </div>
        {blocked && plan.purchasable && (
          <p className="text-xs text-muted-foreground">{t('portal:planOtherActive')}</p>
        )}
        {!blocked && walletShortfall > 0 && (
          <p className="text-xs text-muted-foreground">
            {t('portal:planWalletInsufficient', { amount: formatMoney(walletShortfall, locale) })}{' '}
            <Link
              to="/portal/topup"
              // 充值页起充 $1：差额不到 $1 时预填 $1，别把人带到一打开就报「最低 $1」的表单
              search={{ amount: Math.max(1, Math.ceil(walletShortfall / 10_000) / 100) }}
              className="rounded-sm text-primary-ink outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
            >
              {t('portal:planWalletTopupLink')}
            </Link>
          </p>
        )}
        {plan.description && <p className="text-sm leading-5 text-muted-foreground [overflow-wrap:anywhere]">{plan.description}</p>}
      </CardContent>
    </Card>
  )
}
