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

/// 邀请返利：全宽三栏概览指标 + 下方左链右说明，铺满主画布不留右侧空白带。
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
      <PageHeader compact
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

      <div className="grid min-w-0 grid-cols-2 gap-2.5 md:grid-cols-3 [&>div]:min-w-0">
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
        <Stat compact className="max-md:col-span-2"
          icon={Gift}
          label={t('portal:affCodeLabel')}
          loading={aff.isPending}
          value={aff.data ? <span className="font-mono text-xl">{aff.data.aff_code}</span> : '—'}
          sub={t('portal:affCodeCardHint')}
        />
      </div>

      <div className="grid items-stretch gap-5 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        <Card className="flex min-w-0 flex-col">
          <CardHeader className="border-b border-border/60 pb-4">
            <CardTitle className="flex items-center gap-2">
              <Link2 className="h-4 w-4 text-primary" />
              {t('portal:affLinkTitle')}
            </CardTitle>
            <CardDescription>{t('portal:affLinkHint')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col justify-between gap-5 pt-5">
            {aff.isPending ? (
              <div className="flex flex-col gap-4">
                <Skeleton className="h-11 w-full" />
                <Skeleton className="h-9 w-40" />
              </div>
            ) : aff.data ? (
              <>
                <div className="flex items-center gap-2 rounded-xl border border-border/80 bg-muted/35 px-4 py-3">
                  <code className="min-w-0 flex-1 font-mono text-xs break-all sm:text-sm">{link}</code>
                  <CopyButton value={link} label={t('portal:affCopyLink')} />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <Button onClick={() => void copy(link)}>
                      {copied ? <Check className="h-4 w-4" /> : <Link2 className="h-4 w-4" />}
                      {copied ? t('common:copied') : t('portal:affCopyLink')}
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      {t('portal:affCodeLabel')}{' '}
                      <code className="rounded-md border border-border/60 bg-muted/60 px-2 py-0.5 font-mono text-foreground">
                        {aff.data.aff_code}
                      </code>
                    </span>
                  </div>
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
