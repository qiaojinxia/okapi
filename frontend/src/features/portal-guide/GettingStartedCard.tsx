import { Link } from '@tanstack/react-router'
import { Check, Rocket, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { GUIDE_STEPS, dismissGuide, useGuide, useGuideDismissed, useGuideProgress } from './guide-state'
import type { GuideStep } from './guide-state'
import { Button, buttonVariants } from '@/components/ui/button'
import { useMe } from '@/hooks/use-auth'
import { cn } from '@/lib/utils'

/// 总览页顶部的"快速开始"卡：只在还有步骤没完成、且没被关掉时出现。
///
/// 新用户登录后看到的总览是六张全零的 KPI——他需要的不是数据而是"下一步做什么"。
/// 全部完成的老用户从不看到它（不必再点一次关闭）；关闭按用户记忆。
export function GettingStartedCard() {
  const { t } = useTranslation()
  const me = useMe()
  const guide = useGuide()
  const dismissed = useGuideDismissed()
  const progress = useGuideProgress()
  if (dismissed || progress.loading || progress.completed >= GUIDE_STEPS.length) return null

  const labels: Record<GuideStep, string> = {
    key: t('portal:guideStepKeyTitle'),
    model: t('portal:guideStepModelTitle'),
    connect: t('portal:guideStepConnectTitle'),
    call: t('portal:guideStepCallTitle'),
  }
  const current = GUIDE_STEPS.find((step) => !progress.done[step])

  return (
    <section
      aria-label={t('portal:guideTitle')}
      className="relative overflow-hidden rounded-xl border border-primary-subtle-border bg-linear-to-br from-primary-subtle via-card to-card p-5 shadow-card animate-fade-in"
    >
      <button
        type="button"
        aria-label={t('portal:guideSkip')}
        className="absolute top-2.5 right-2.5 inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground outline-none transition-[color,background-color] hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
        onClick={() => me.data && dismissGuide(me.data.user_id)}
      >
        <X aria-hidden className="h-4 w-4" />
      </button>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pr-7">
        <div className="flex min-w-0 items-center gap-3">
          <Rocket aria-hidden className="size-5 shrink-0 text-primary-ink" />
          <div>
            <h2 className="font-semibold">{t('portal:guideTitle')}</h2>
            <p className="text-sm text-muted-foreground">{t(progress.done.key ? 'portal:guideCardDesc' : me.data?.has_web_session ? 'portal:guideFirstKey' : 'portal:keysSessionRequired')}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {progress.done.key ? <Button className="max-md:min-h-11" onClick={() => guide.open({ step: 'connect' })}>{t('portal:guideStepConnectTitle')}</Button>
            : me.data?.has_web_session && <Link to="/portal/keys" search={{ create: true }} className={buttonVariants({ className: 'max-md:min-h-11' })}>{t('portal:keyCreate')}</Link>}
          <Button className="max-md:min-h-11" variant="ghost" onClick={() => guide.open()}>{t('portal:guideOpen')}</Button>
        </div>
      </div>

      <ol className="mt-3 hidden gap-2 sm:grid sm:grid-cols-2 xl:grid-cols-4" aria-label={t('portal:guideSteps')}>
        {GUIDE_STEPS.map((step, index) => {
          const done = progress.done[step]
          return (
            <li key={step}>
              <button
                type="button"
                onClick={() => guide.open({ step })}
                className={cn(
                  'flex min-h-11 w-full items-center gap-2.5 rounded-lg border px-3 text-left text-sm outline-none transition-[color,background-color,border-color] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
                  done ? 'border-success-subtle-border bg-success-subtle text-muted-foreground'
                    : current === step ? 'border-primary-subtle-border bg-card font-medium hover:border-primary/60'
                    : 'border-border/80 bg-card/60 text-muted-foreground hover:bg-card',
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold',
                    done ? 'bg-success-soft text-success-ink' : current === step ? 'bg-primary-soft text-primary-ink' : 'bg-muted',
                  )}
                >
                  {done ? <Check className="h-3.5 w-3.5" /> : index + 1}
                </span>
                <span className="truncate" title={labels[step]}>{labels[step]}</span>
              </button>
            </li>
          )
        })}
      </ol>

      <div className="mt-3 flex items-center gap-3">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={GUIDE_STEPS.length} aria-valuenow={progress.completed} aria-label={t('portal:guideProgress', { done: progress.completed, total: GUIDE_STEPS.length })}>
          <div className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-300" style={{ transform: `scaleX(${progress.completed / GUIDE_STEPS.length})` }} />
        </div>
        <span className="text-xs tabular-nums text-muted-foreground">{t('portal:guideProgress', { done: progress.completed, total: GUIDE_STEPS.length })}</span>
      </div>
    </section>
  )
}
