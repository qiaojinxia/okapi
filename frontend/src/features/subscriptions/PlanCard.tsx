import { Link } from '@tanstack/react-router'
import { ArrowRight, Check, Ticket } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import type { OnlineGateway } from '@/features/topup/payment'
import { formatMoney } from '@/lib/money'
import { cn } from '@/lib/utils'
import type { PublicPlan, SubscriptionView } from './types'

export function PlanGuideCard({ horizontal = false }: { horizontal?: boolean }) {
  const { t } = useTranslation()
  const items = [
    { n: 1, title: t('portal:planGuideItem1Title'), desc: t('portal:planGuideItem1Desc') },
    { n: 2, title: t('portal:planGuideItem2Title'), desc: t('portal:planGuideItem2Desc') },
    { n: 3, title: t('portal:planGuideItem3Title'), desc: t('portal:planGuideItem3Desc') },
  ]
  return (
    <details className="config-disclosure w-full self-start border-b border-border">
      <summary>{t('portal:planGuideTitle')}</summary>
      <div className={horizontal ? 'grid gap-4 md:grid-cols-3' : 'flex flex-col gap-3.5'}>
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

interface PlanCardProps {
  plan: PublicPlan
  current: SubscriptionView | null
  renewal: boolean
  gateway: 'wallet' | OnlineGateway
  walletBalanceMicro: number | null
  busy: boolean
  anyBusy: boolean
  onBuy: (plan: PublicPlan) => void
  locale: string
}

export const PlanCard = memo(function PlanCard({
  plan,
  current,
  renewal,
  gateway,
  walletBalanceMicro,
  busy,
  anyBusy,
  onBuy,
  locale,
}: PlanCardProps) {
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

  const checkoutRow = (
    <>
      <div className={cn('flex flex-wrap items-center justify-between gap-2', !renewal && 'mt-auto border-t border-border pt-3')}>
        {plan.purchasable ? (
          <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className="text-xs text-muted-foreground">{t(renewal ? 'portal:planCurrent' : 'portal:planPriceLabel')}</span>
            <strong className="text-xl font-semibold tabular-nums [overflow-wrap:anywhere]">{formatMoney(plan.price_micro, locale)}</strong>
            {renewal && <span className="text-xs text-muted-foreground">{t('portal:planValidFor', { days: plan.duration_days })}</span>}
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
            loading={busy}
            disabled={blocked || walletShortfall > 0 || anyBusy}
            title={blocked ? t('portal:planOtherActive') : walletShortfall > 0 ? t('portal:planWalletInsufficient', { amount: formatMoney(walletShortfall, locale) }) : undefined}
            onClick={() => onBuy(plan)}
          >
            {isCurrent ? t('portal:planRenew') : t('portal:planBuy')}<ArrowRight aria-hidden className="size-4" />
          </Button>
        ) : (
          <Link to="/portal/topup" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
            <Ticket className="h-3.5 w-3.5" />{t('portal:planRedeemLink')}
          </Link>
        )}
      </div>
      {blocked && plan.purchasable && <p className="text-xs text-muted-foreground">{t('portal:planOtherActive')}</p>}
      {!blocked && walletShortfall > 0 && (
        <p className="text-xs text-muted-foreground">
          {t('portal:planWalletInsufficient', { amount: formatMoney(walletShortfall, locale) })}{' '}
          <Link
            to="/portal/topup"
            search={{ amount: Math.max(1, Math.ceil(walletShortfall / 10_000) / 100) }}
            className="rounded-sm text-primary-ink outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
          >
            {t('portal:planWalletTopupLink')}
          </Link>
        </p>
      )}
    </>
  )
  if (renewal) return checkoutRow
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
        {checkoutRow}
        {plan.description && <p className="text-sm leading-5 text-muted-foreground [overflow-wrap:anywhere]">{plan.description}</p>}
      </CardContent>
    </Card>
  )
})
