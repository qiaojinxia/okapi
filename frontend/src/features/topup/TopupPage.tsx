import { useMutation, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { ArrowRight, CreditCard, Receipt, Ticket } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/ui/page'
import { Segmented } from '@/components/ui/segmented'
import { toast } from '@/components/ui/toast'
import { PaymentQrModal } from '@/features/topup/PaymentQrModal'
import type { QrOrderSession } from '@/features/topup/PaymentQrModal'
import { gotoPayment, isQrPayUrl, resolveOnlineGateways } from '@/features/topup/payment'
import type { OnlineGateway, TopupResp } from '@/features/topup/payment'
import { useMe } from '@/hooks/use-auth'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatMoney, usdToMicro } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

/// 起充下限与后端 MIN_TOPUP_MICRO 对齐（$1），避免下单后才被 400 拒。
const MIN_TOPUP_USD = 1
const PRESETS = [5, 10, 20, 50, 100]

/// 核销响应：普通码入钱包（`balance_after_micro`）；绑订阅套餐的码激活 / 续期订阅
/// （`subscription` + `outcome`，`amount_micro` 为 0，§11.28）。
interface RedeemResp {
  amount_micro: number
  balance_after_micro?: number
  plan_code: string | null
  granted_group?: string | null
  balance_valid_days?: number | null
  subscription?: { display_name: string; remaining_micro: number; expires_at: string }
  outcome?: 'activated' | 'renewed'
}

const routeApi = getRouteApi('/portal/topup')

/// 充值页：在线充值为主流程放左侧大卡，兑换码为次流程放右侧；
/// 顶部常驻当前余额——充值前后的对照数字就在眼前。
export function TopupPage() {
  const { t, i18n } = useTranslation()
  const me = useMe()
  const search = routeApi.useSearch()
  return (
    <div className="flex min-w-0 flex-col gap-3 sm:gap-4">
      <PageHeader compact
        className="max-sm:[&>div:first-child]:contents max-sm:[&_p]:order-last max-sm:[&_p]:w-full"
        title={t('portal:topupNav')}
        description={t('portal:topupDesc')}
        meta={me.data && <span>{t('common:balance')} <strong className="font-semibold text-foreground">{formatMoney(me.data.balance_micro, i18n.language)}</strong></span>}
        action={
          <Link to="/portal/ledger" search={{ tab: 'orders' }} className={buttonVariants({ variant: 'outline', className: 'max-sm:h-11 max-sm:gap-1.5 max-sm:px-2 max-sm:text-[13px]' })}>
            <Receipt className="h-4 w-4" />
            {t('portal:topupSeeOrders')}
          </Link>
        }
      />
      <div className="grid items-start gap-3 sm:gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        <RechargeCard initialAmount={search.amount !== undefined ? String(search.amount) : undefined} />
        <RedeemCard />
      </div>
    </div>
  )
}

function RedeemCard() {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<RedeemResp | null>(null)

  const redeem = useMutation({
    mutationFn: () =>
      apiFetch<RedeemResp>('/api/me/redeem', { method: 'POST', body: { code: code.trim() } }),
    onSuccess: (data) => {
      setError(null)
      setResult(data)
      setCode('')
      if (data.subscription !== undefined) {
        toast.success(data.outcome === 'renewed' ? t('portal:subRenewed') : t('portal:subActivated'))
        void queryClient.invalidateQueries({ queryKey: qk.mySubscription })
      } else {
        toast.success(t('portal:redeemCredited', { amount: formatMoney(data.amount_micro, i18n.language) }))
      }
      void queryClient.invalidateQueries({ queryKey: qk.me })
    },
    onError: (err) => {
      setResult(null)
      setError(describeError(err))
    },
  })

  return (
    <Card className="self-start">
      <CardHeader className="border-b border-border/60 p-4 sm:px-5">
        <CardTitle className="flex items-center gap-2">
          <Ticket className="h-4 w-4 text-primary" />
          {t('portal:redeemTitle')}
        </CardTitle>
        <CardDescription>{t('portal:redeemHint')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 p-4 sm:p-5">
        <form
          className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1.5"
          onSubmit={(e) => {
            e.preventDefault()
            if (code.trim() !== '') redeem.mutate()
          }}
        >
          <Field label={t('portal:redeemCode')} htmlFor="code" error={error} className="contents [&>label]:col-span-full [&>[role=alert]]:col-span-full">
            <Input
              id="code"
              className="font-mono max-md:h-11 max-md:text-base"
              autoComplete="off"
              value={code}
              placeholder={t('portal:redeemPlaceholder')}
              onChange={(e) => {
                setCode(e.target.value)
                setError(null)
              }}
            />
          </Field>
          <Button type="submit" variant={code.trim().length > 0 ? 'default' : 'outline'} className="col-start-2 row-start-2 max-md:h-11" loading={redeem.isPending} disabled={code.trim().length === 0}>
            {t('portal:redeemSubmit')}
          </Button>
        </form>

        {result !== null && result.subscription !== undefined && (
          <Alert
            tone="success"
            title={result.outcome === 'renewed' ? t('portal:subRenewed') : t('portal:subActivated')}
            onClose={() => setResult(null)}
          >
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt>{t('portal:redeemPlan')}</dt>
              <dd className="text-foreground">
                {result.subscription.display_name}{' '}
                <span className="font-mono text-muted-foreground">{result.plan_code}</span>
              </dd>
              <dt>{t('portal:subRemaining')}</dt>
              <dd className="font-medium text-foreground tabular-nums">
                {formatMoney(result.subscription.remaining_micro, i18n.language)}
              </dd>
              <dt>{t('portal:subEnded')}</dt>
              <dd className="text-foreground">{dayjs(result.subscription.expires_at).format('YYYY-MM-DD HH:mm')}</dd>
            </dl>
            <Link to="/portal/plans" className="mt-2 inline-block rounded-sm text-xs font-medium text-primary-ink underline underline-offset-4 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
              {t('portal:plansNav')}
            </Link>
          </Alert>
        )}
        {result !== null && result.subscription === undefined && (
          <Alert tone="success" title={t('portal:redeemCredited', { amount: formatMoney(result.amount_micro, i18n.language) })} onClose={() => setResult(null)}>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt>{t('common:balance')}</dt>
              <dd className="font-medium text-foreground tabular-nums">
                {formatMoney(result.balance_after_micro ?? 0, i18n.language)}
              </dd>
              {result.plan_code !== null && (
                <>
                  <dt>{t('portal:redeemPlan')}</dt>
                  <dd className="font-mono text-foreground">{result.plan_code}</dd>
                </>
              )}
              {result.granted_group != null && (
                <>
                  <dt>{t('portal:redeemGroup')}</dt>
                  <dd className="font-mono text-foreground">{result.granted_group}</dd>
                </>
              )}
              {result.balance_valid_days != null && (
                <>
                  <dt>{t('portal:redeemValidDaysLabel')}</dt>
                  <dd className="text-foreground">
                    {t('portal:redeemValidDays', { days: result.balance_valid_days })}
                  </dd>
                </>
              )}
            </dl>
          </Alert>
        )}
      </CardContent>
    </Card>
  )
}

function RechargeCard({ initialAmount }: { initialAmount?: string }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const me = useMe()
  const availableGateways = resolveOnlineGateways(me.data?.payment_gateways)
  const [usd, setUsd] = useState(initialAmount ?? '10')
  const [selectedGateway, setSelectedGateway] = useState<OnlineGateway>('epay')
  const gateway: OnlineGateway = availableGateways.includes(selectedGateway)
    ? selectedGateway
    : availableGateways[0]
  const [error, setError] = useState<string | null>(null)
  const [qrOrder, setQrOrder] = useState<QrOrderSession | null>(null)

  // 写不成金额的（`1e3`、`abc`）记 0，按低于起充额处理
  const amountMicro = usdToMicro(usd) ?? 0
  const belowMin = amountMicro < MIN_TOPUP_USD * 1_000_000
  const presetHit = PRESETS.find((v) => String(v) === usd)

  const gatewayLabel = (gw: OnlineGateway) => {
    switch (gw) {
      case 'alipay': return t('portal:payGatewayAlipay')
      case 'wechat': return t('portal:payGatewayWechat')
      case 'stripe': return 'Stripe'
      default: return 'epay'
    }
  }

  const topup = useMutation({
    mutationFn: () =>
      apiFetch<TopupResp>('/api/me/topup', {
        method: 'POST',
        body: { amount_micro: amountMicro, gateway },
      }),
    onSuccess: (data) => {
      setError(null)
      if (typeof data.qr_code === 'string' && data.qr_code !== '') {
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
      if (data.pay_url === null) {
        setError(t('portal:topupNoUrl'))
        return
      }
      if (!gotoPayment(data)) setError(t('portal:topupNoUrl'))
    },
    onError: (err) => setError(describeError(err)),
  })

  return (
    <Card>
      <PaymentQrModal order={qrOrder} kind="topup" onClose={() => setQrOrder(null)} />
      <CardHeader className="border-b border-border/60 p-4 sm:px-5">
        <CardTitle className="flex items-center gap-2">
          <CreditCard className="h-4 w-4 text-primary" />
          {t('portal:topupTitle')}
        </CardTitle>
        <CardDescription>{t('portal:topupHint', { min: MIN_TOPUP_USD })}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 p-4 sm:p-5">
        <form
          className="flex flex-col gap-3 sm:gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (!belowMin) topup.mutate()
          }}
        >
          {/* 快捷档（new-api / Sub2API 充值页同有）：多数人充的就是这几个整数，少敲一次键盘 */}
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('portal:topupQuick')}</span>
            <div className="grid grid-cols-3 gap-2 min-[380px]:grid-cols-5">
              {PRESETS.map((v) => {
                const on = presetHit === v
                return (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setUsd(String(v))}
                    className={cn(
                      'flex h-11 items-center justify-center rounded-lg border text-sm font-semibold tabular-nums transition-[color,background-color,border-color] outline-none',
                      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
                      on
                        ? 'border-primary/50 bg-primary-subtle text-primary-ink shadow-xs'
                        : 'border-border bg-card text-foreground hover:border-muted-foreground/40 hover:bg-accent/45',
                    )}
                  >
                    ${v}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={t('portal:topupAmount')}
              htmlFor="usd"
              error={belowMin ? t('portal:topupBelowMin', { min: MIN_TOPUP_USD }) : null}
            >
              <div className="relative">
                <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">
                  $
                </span>
                <Input
                  id="usd"
                  className="pl-7 text-base font-semibold tabular-nums max-md:h-11"
                  inputMode="decimal"
                  value={usd}
                  onChange={(e) => setUsd(e.target.value)}
                />
              </div>
            </Field>
            <Field label={t('portal:topupGateway')}>
              <Segmented
                size="field"
                className="w-full [&>button]:flex-1"
                ariaLabel={t('portal:topupGateway')}
                value={gateway}
                onChange={(v) => setSelectedGateway(v as OnlineGateway)}
                options={availableGateways.map((gw) => ({ value: gw, label: gatewayLabel(gw) }))}
              />
            </Field>
          </div>

          {error !== null && <Alert tone="destructive">{error}</Alert>}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 px-4 py-3.5">
            <div className="flex flex-col">
              <span className="text-xs text-muted-foreground">{t('portal:topupWillCredit')}</span>
              <span className="text-lg font-semibold tabular-nums">
                {formatMoney(belowMin ? 0 : amountMicro, locale)}
              </span>
            </div>
            <Button type="submit" size="lg" className="max-md:min-h-11" loading={topup.isPending} disabled={belowMin}>
              {t('portal:topupSubmit')}
              <ArrowRight className="h-4 w-4" />
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
