import { CalendarCheck2, Check, ChevronRight, Clock3, Flame, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/dialog'
import { formatMoney } from '@/lib/money'
import { cn } from '@/lib/utils'
import { useCheckin } from './use-checkin'

export function CheckinBanner({ quiet = false }: { quiet?: boolean }) {
  const { t, i18n } = useTranslation()
  const { data: d, claiming, submit, receipt } = useCheckin()
  const [open, setOpen] = useState(false)
  if (!d?.enabled) return null

  const money = (micro: number) => formatMoney(micro, i18n.language, 6)
  const range = (bonus: number) => d.min_reward_micro === d.max_reward_micro
    ? money(d.min_reward_micro + bonus)
    : `${money(d.min_reward_micro + bonus)} – ${money(d.max_reward_micro + bonus)}`
  const signed = d.checked_in_today || !!receipt
  const reward = receipt?.reward_micro ?? d.today_reward_micro
  const streak = receipt?.streak_days ?? d.streak_days
  const cap = d.max_streak_days
  const hasBonus = d.streak_bonus_micro > 0 && cap > 1
  const nextBonus = Math.min(streak, cap - 1) * d.streak_bonus_micro
  const summary = receipt?.pending ? t('portal:checkinPending')
    : !signed ? t('portal:checkinEstimate', { range: range(nextBonus) })
      : reward == null ? t('portal:checkinDone') : t('portal:checkinDoneWithAmount', { amount: money(reward) })
  const { Icon, ink, iconBg, panel } = receipt?.pending
    ? { Icon: Clock3, ink: 'text-warning-ink', iconBg: 'bg-warning-soft', panel: 'bg-warning-subtle ring-warning-subtle-border' }
    : signed
      ? { Icon: Check, ink: 'text-success-ink', iconBg: 'bg-success-soft', panel: 'bg-success-subtle ring-success-subtle-border' }
      : { Icon: CalendarCheck2, ink: 'text-primary-ink', iconBg: 'bg-primary-soft', panel: 'bg-primary-subtle ring-primary-subtle-border' }
  const details = t('portal:checkinDetails')

  return (
    <section data-slot="portal-checkin" aria-label={t('portal:checkinTitle')}
      className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card sm:px-5 sm:py-3">
      <div className="flex min-w-0 items-center gap-3">
        <span className={cn('hidden size-10 shrink-0 place-items-center rounded-xl sm:grid', iconBg, ink)}>
          <Icon aria-hidden className="size-5" />
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h2 className="text-sm font-semibold">{t('portal:checkinTitle')}</h2>
            {streak > 0 && <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground tabular-nums">
              <Flame aria-hidden className="size-3.5 text-warning-ink" />{t('portal:checkinStreakBadge', { days: streak })}
            </span>}
          </div>
          <p role="status" className={cn('mt-0.5 flex items-center gap-1.5 text-sm font-semibold tabular-nums [overflow-wrap:anywhere]', ink)}>
            {signed && <Icon aria-hidden className="size-4 shrink-0 sm:hidden" />}{summary}
          </p>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 max-sm:w-full">
        <Button variant="ghost" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}
          className="-ms-2 h-11 gap-1 px-2 text-xs text-muted-foreground md:h-9">
          {details}<ChevronRight aria-hidden className="size-3.5" />
        </Button>
        {!signed && <Button variant={quiet ? 'outline' : 'default'} loading={claiming} onClick={submit} className="h-11 px-4 md:h-9">
          {t('portal:checkinAction')}
        </Button>}
      </div>
      <ModalDialog open={open} onClose={() => setOpen(false)} ariaLabel={details} dataSlot="checkin-details" className="max-w-md overflow-hidden">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2.5 sm:px-5">
          <h2 className="text-base font-semibold">{details}</h2>
          <Button size="icon" variant="ghost" aria-label={t('common:close')} onClick={() => setOpen(false)} className="-me-2 size-11 md:size-9">
            <X aria-hidden className="size-4" />
          </Button>
        </header>
        <div tabIndex={0} role="region" aria-label={t('portal:checkinTitle')}
          className="min-h-0 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:p-5">
          <div className={cn('space-y-2 rounded-xl p-3.5 text-sm tabular-nums ring-1 ring-inset [overflow-wrap:anywhere]', panel)}>
            <div className={cn('flex items-center gap-2 text-base font-semibold', ink)}>
              <Icon aria-hidden className="size-4.5 shrink-0" />{summary}
            </div>
            {receipt?.pending && <p className="text-xs leading-5 text-warning-ink">{t('portal:checkinPendingHint', { amount: money(receipt.reward_micro) })}</p>}
            {receipt && receipt.bonus_reward_micro > 0 && <p className="text-xs text-muted-foreground">{t('portal:checkinBreakdown', {
              base: money(receipt.base_reward_micro), bonus: money(receipt.bonus_reward_micro),
            })}</p>}
            <p className="text-xs text-muted-foreground">{t('portal:checkinCumulative', { days: d.total_days, amount: money(d.total_reward_micro) })}</p>
            {hasBonus && <div className="space-y-1.5 pt-1">
              <p className="text-xs font-medium">{t('portal:checkinStreakProgress', { current: streak, max: cap })}</p>
              <div aria-hidden className={cn('h-1.5 overflow-hidden rounded-full bg-current/15', ink)}>
                <div className="h-full rounded-full bg-current" style={{ width: `${Math.min(streak / cap, 1) * 100}%` }} />
              </div>
            </div>}
          </div>
          <div className="space-y-1.5 text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
            <p>{hasBonus ? t('portal:checkinDescWithBonus', { range: range(0), bonus: money(d.streak_bonus_micro), maxDays: cap })
              : t('portal:checkinDesc', { range: range(0) })}</p>
            <p>{t('portal:checkinTimezone', { zone: d.timezone })}</p>
          </div>
          <section className="border-t border-border pt-4">
            <h3 className="text-sm font-semibold">{t('portal:checkinRecent')}</h3>
            {d.recent.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">{t('portal:checkinEmpty')}</p> : (
              <ul className="mt-1 divide-y divide-border/70 text-xs tabular-nums">
                {d.recent.map(record => <li key={record.checkin_date} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 py-2.5">
                  <time dateTime={record.checkin_date}>{record.checkin_date}</time>
                  <span className="text-muted-foreground">{t('portal:checkinDayN', { day: record.streak_days })}</span>
                  <span className="ms-auto font-semibold [overflow-wrap:anywhere]">+{money(record.reward_micro)}</span>
                </li>)}
              </ul>
            )}
          </section>
        </div>
      </ModalDialog>
    </section>
  )
}
