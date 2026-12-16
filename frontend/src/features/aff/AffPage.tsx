import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, Check, Coins, Gift, Link2, Sparkles, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { CopyButton, useCopy } from '@/components/ui/copy-button'
import { ErrorState } from '@/components/ui/state'
import { PageHeader } from '@/components/ui/page'
import { Skeleton } from '@/components/ui/skeleton'
import { Stat } from '@/components/ui/stat'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { formatMoney } from '@/lib/money'

interface AffInfo {
  aff_code: string
  invitees: number
  reward_sum_micro: number
}

/// 邀请人数、累计返利和分享入口。
export function AffPage() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const { copy, copied } = useCopy()
  const aff = useQuery({
    queryKey: qk.meAff,
    queryFn: () => apiFetch<AffInfo>('/api/me/aff'),
  })

  const link = aff.data ? `${window.location.origin}/?aff=${aff.data.aff_code}` : ''

  const steps = [
    { n: 1, title: t('portal:affHowStep1Title'), desc: t('portal:affHowStep1Desc') },
    { n: 2, title: t('portal:affHowStep2Title'), desc: t('portal:affHowStep2Desc') },
    { n: 3, title: t('portal:affHowStep3Title'), desc: t('portal:affHowStep3Desc') },
  ]

  return (
    <div className="flex min-w-0 flex-col gap-3 md:gap-4">
      <PageHeader compact className="max-sm:[&>div:first-child]:contents max-sm:[&_p]:order-last max-sm:[&_p]:w-full"
        title={t('portal:affTitle')}
        description={t('portal:affHint')}
        action={
          <Link to="/portal/ledger" className={buttonVariants({ variant: 'outline' })}>
            {t('portal:affSeeLedger')}
            <ArrowUpRight className="h-4 w-4" />
          </Link>
        }
      />

      {aff.isError && <ErrorState message={describeError(aff.error)} onRetry={() => void aff.refetch()} />}

      <div className="grid min-w-0 grid-cols-2 gap-2.5 [&>div]:min-w-0">
        <Stat compact layout="stacked"
          icon={Users}
          label={t('portal:affInvitees')}
          loading={aff.isPending}
          value={aff.isSuccess ? aff.data.invitees : '—'}
        />
        <Stat compact layout="stacked"
          icon={Coins}
          label={t('portal:affReward')}
          loading={aff.isPending}
          value={aff.isSuccess ? formatMoney(aff.data.reward_sum_micro, locale) : '—'}
          tone={aff.isSuccess && aff.data.reward_sum_micro > 0 ? 'good' : 'default'}
        />
      </div>

      <div className="grid items-stretch gap-3 sm:gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        <Card className="flex min-w-0 flex-col">
          <CardHeader className="p-4 pb-0 sm:px-5">
            <CardTitle className="flex items-center gap-2">
              <Link2 className="h-4 w-4 text-primary" />
              {t('portal:affLinkTitle')}
            </CardTitle>
            <CardDescription>{t('portal:affLinkHint')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col justify-between gap-3 p-4 sm:p-5">
            {aff.isPending ? (
              <div className="flex flex-col gap-4">
                <Skeleton className="h-11 w-full" />
                <Skeleton className="h-9 w-40" />
              </div>
            ) : aff.data ? (
              <>
                <code className="min-w-0 rounded-lg border border-border/80 bg-muted/35 px-3 py-2.5 font-mono text-sm break-all">{link}</code>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                  <span className="inline-flex min-w-0 items-center gap-1 text-sm text-muted-foreground">
                    <Gift aria-hidden className="mr-1 size-4" />
                    <span>{t('portal:affCodeLabel')}{' '}<code className="font-semibold break-all text-foreground">{aff.data.aff_code}</code></span>
                    <CopyButton value={aff.data.aff_code} label={t('portal:affCopyCode')} />
                  </span>
                  <Button className="max-md:min-h-11" aria-label={t('portal:affCopyLink')} onClick={() => void copy(link)}>
                    {copied ? <Check aria-hidden className="size-4" /> : <Link2 aria-hidden className="size-4" />}
                    {copied ? t('common:copied') : t('portal:affCopyLink')}
                  </Button>
                  <span role="status" className="sr-only">{copied ? t('common:copied') : ''}</span>
                </div>
              </>
            ) : null}
          </CardContent>
        </Card>

        <Card className="min-w-0 border-border/80 bg-muted/25 shadow-none">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-primary" />
              {t('portal:affHowTitle')}
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3.5 pt-1">
            {steps.map((step) => (
              <div key={step.n} className="flex items-start gap-3">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-primary-soft-border bg-primary-soft text-xs font-semibold text-primary-ink tabular-nums">
                  {step.n}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">{step.title}</p>
                  <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{step.desc}</p>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
