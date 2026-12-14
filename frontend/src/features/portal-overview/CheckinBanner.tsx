import dayjs from 'dayjs'
import { CalendarDays, Check, ChevronDown, CircleCheck, Clock3, Flame, Gift, Loader2, Minus, X } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/dialog'
import { formatMoney } from '@/lib/money'
import { cn } from '@/lib/utils'
import { useCheckin, type CheckinStatusResp } from './use-checkin'

function CheckinWeek({ today, recent, signed, pending }: Pick<CheckinStatusResp, 'today' | 'recent'> & { signed: boolean; pending: boolean }) {
  const { t } = useTranslation()
  const end = dayjs(today)
  return (
    <div role="group" aria-label={t('portal:checkinLastWeek')} className="grid grid-cols-7 gap-1 sm:gap-2">
      {Array.from({ length: 7 }, (_, index) => {
        const day = end.subtract(6 - index, 'day')
        const date = day.format('YYYY-MM-DD')
        const current = date === today
        const checked = current ? signed : recent.some(record => record.checkin_date === date)
        const syncing = current && pending
        const Mark = syncing ? Clock3 : checked ? Check : current ? Gift : Minus
        return (
          <time key={date} dateTime={date} aria-current={current ? 'date' : undefined}
            className={cn('flex min-w-0 flex-col items-center gap-1.5 rounded-lg py-2 text-[11px] leading-4 font-medium tabular-nums max-[360px]:text-[10px]',
              syncing ? 'bg-warning-soft text-warning-ink' : checked ? 'bg-success-soft text-success-ink'
                : current ? 'bg-primary-soft text-primary-ink' : 'bg-muted/60 text-muted-foreground',
              current && 'ring-1 ring-current ring-inset')}>
            {current ? t('charts:today') : day.format('M/D')}
            <Mark aria-hidden className="size-4" strokeWidth={checked ? 2.5 : 2} />
            <span className="sr-only">{t(checked ? 'portal:checkinStamped' : 'portal:checkinMissed')}</span>
          </time>
        )
      })}
    </div>
  )
}

export function CheckinBanner({ quiet = false }: { quiet?: boolean }) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const { data: d, claiming, submit, receipt } = useCheckin({ notify: !open })
  const trigger = useRef<HTMLButtonElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const summaryId = useId()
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
  const bonus = Math.min(streak, cap - 1) * d.streak_bonus_micro
  const amount = signed ? reward == null ? null : money(reward) : range(bonus)
  const title = t('portal:checkinTitle')
  const summary = receipt?.pending ? t('portal:checkinPending')
    : !signed ? t('portal:checkinEstimate', { range: amount })
      : reward == null ? t('portal:checkinDone') : t('portal:checkinDoneWithAmount', { amount })
  const tone = receipt?.pending ? 'pending' : signed ? 'signed' : 'ready'
  const caption = receipt?.pending ? summary : receipt ? t('portal:checkinCredited')
    : signed ? t('portal:checkinDone') : t('portal:checkinAvailable')
  const hint = receipt?.pending ? t('portal:checkinPendingHint')
    : receipt && receipt.bonus_reward_micro > 0 ? t('portal:checkinBreakdown', {
        base: money(receipt.base_reward_micro), bonus: money(receipt.bonus_reward_micro),
      })
      : !signed && bonus > 0 ? t('portal:checkinBonusToday', { bonus: money(bonus) }) : null
  const { Icon, ink, panel } = {
    ready: { Icon: Gift, ink: 'text-primary-ink', panel: 'from-primary-soft to-primary-subtle ring-primary-soft-border' },
    signed: { Icon: CircleCheck, ink: 'text-success-ink', panel: 'from-success-soft to-success-subtle ring-success-soft-border' },
    pending: { Icon: Clock3, ink: 'text-warning-ink', panel: 'from-warning-soft to-warning-subtle ring-warning-soft-border' },
  }[tone]
  const close = () => setOpen(false)

  return (
    <div data-slot="portal-checkin" className="inline-flex min-w-0 max-w-full items-center rounded-lg border border-control-border bg-card shadow-control">
      <button type="button" ref={trigger} aria-haspopup="dialog" aria-expanded={open} aria-describedby={summaryId}
        className={cn('inline-flex min-h-[42px] min-w-0 items-center gap-1.5 rounded-lg px-2 text-sm font-medium transition-[background-color] hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none sm:px-3 md:min-h-[34px]', quiet && !signed ? 'text-foreground' : ink)}
        onClick={() => setOpen(true)}>
        <Icon aria-hidden className="size-4 shrink-0" />
        <span className="[overflow-wrap:anywhere]">{signed ? summary : title}</span>
        <ChevronDown aria-hidden className="size-3.5 shrink-0" />
      </button>
      <span id={summaryId} className="sr-only">
        {!signed && summary} {streak > 0 && t('portal:checkinStreakBadge', { days: streak })}
      </span>
      {!signed && <>
        <span aria-hidden className="h-4 w-px bg-border" />
        <Button variant="ghost" loading={claiming} className="h-[42px] shrink-0 px-2 text-xs font-semibold text-primary-ink hover:bg-primary-soft sm:px-3 md:h-[34px]"
          onClick={() => { trigger.current?.focus({ preventScroll: true }); submit() }}>
          {t('portal:checkinQuick')}
        </Button>
      </>}
      <ModalDialog open={open} onClose={close} ariaLabel={title} dataSlot="checkin-details"
        className="max-h-[min(40rem,calc(100dvh-2rem))] max-w-md overflow-hidden md:max-w-[32.5rem]">
        <header className="flex shrink-0 items-center gap-2 px-4 py-2 sm:px-5 sm:py-3">
          <CalendarDays aria-hidden className="hidden size-4.5 shrink-0 text-primary-ink min-[360px]:block" />
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <h2 className="text-base font-semibold">{title}</h2>
            <time className="text-xs whitespace-nowrap text-muted-foreground tabular-nums" dateTime={d.today ?? undefined}>{d.today}</time>
          </div>
          <Button size="icon" variant="ghost" aria-label={t('common:close')} onClick={close} className="-me-2 ms-auto size-11 shrink-0 text-muted-foreground hover:text-foreground md:size-9">
            <X aria-hidden className="size-4" />
          </Button>
        </header>
        <div ref={body} tabIndex={0} role="region" aria-label={t('portal:checkinDetails')}
          className="min-h-0 space-y-4 overflow-y-auto overscroll-contain px-4 pb-1 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-5">
          <div role="status" aria-atomic="true" data-slot="checkin-reward" data-state={tone}
            className={cn('rounded-xl bg-linear-to-br px-3 py-5 text-center tabular-nums ring-1 ring-inset sm:py-6', panel)}>
            <div key={tone} className={cn('space-y-1.5 motion-safe:animate-panel-enter', ink)}>
              <div className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Icon aria-hidden className="size-4.5" />{caption}
              </div>
              {amount && <p className="text-xl leading-tight font-semibold tracking-tight text-balance sm:text-[28px]">
                {signed && !receipt?.pending && '+'}{amount}
              </p>}
              {hint && <p className="text-xs leading-5">{hint}</p>}
            </div>
          </div>
          <section className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 tabular-nums">
              <h3 className="inline-flex items-center gap-1 text-sm font-semibold">
                <Flame aria-hidden className="size-4 text-warning-ink" />
                {streak > 0 ? t('portal:checkinStreakBadge', { days: streak }) : t('portal:checkinLastWeek')}
              </h3>
              <span className="text-xs text-muted-foreground">{t('portal:checkinCumulative', { days: d.total_days, amount: money(d.total_reward_micro) })}</span>
            </div>
            <CheckinWeek today={d.today} recent={d.recent} signed={signed} pending={!!receipt?.pending} />
          </section>
          <details className="group border-t border-border" onToggle={({ currentTarget }) => {
            const scroll = body.current
            if (!currentTarget.open || !scroll) return
            const bounds = scroll.getBoundingClientRect()
            const section = currentTarget.getBoundingClientRect()
            if (section.bottom > bounds.bottom) scroll.scrollTop += section.top - bounds.top
          }}>
            <summary tabIndex={0} className="flex min-h-11 list-none items-center justify-between rounded-md text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
              {t('portal:checkinDetails')}
              <ChevronDown aria-hidden className="size-4 group-open:rotate-180 motion-safe:transition-transform" />
            </summary>
            <div className="space-y-3 pb-3 text-[13px] leading-5 text-muted-foreground motion-safe:animate-panel-enter">
              <p>{hasBonus ? t('portal:checkinDescWithBonus', { range: range(0), bonus: money(d.streak_bonus_micro), maxDays: cap })
                : t('portal:checkinDesc', { range: range(0) })}</p>
              {hasBonus && streak > 0 && <div className="space-y-1.5 text-xs tabular-nums">
                <p>{t('portal:checkinStreakProgress', { current: streak, max: cap })}</p>
                <div aria-hidden className={cn('h-1.5 overflow-hidden rounded-full bg-current/15', ink)}>
                  <div className="h-full rounded-full bg-current" style={{ width: `${Math.min(streak / cap, 1) * 100}%` }} />
                </div>
              </div>}
              <h3 className="font-semibold text-foreground">{t('portal:checkinRecent')}</h3>
              {d.recent.length === 0 ? <p>{t('portal:checkinEmpty')}</p> : (
                <ul className="divide-y divide-border/70 tabular-nums">
                  {d.recent.map(record => <li key={record.checkin_date} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 py-2">
                    <time dateTime={record.checkin_date} className="text-foreground">{record.checkin_date}</time>
                    <span>{t('portal:checkinDayN', { day: record.streak_days })}</span>
                    {receipt?.pending && record.checkin_date === receipt.checkin_date
                      ? <span className="ms-auto inline-flex items-center gap-1 font-semibold text-warning-ink">
                          <Clock3 aria-hidden className="size-3.5" />{money(record.reward_micro)}
                        </span>
                      : <span className="ms-auto font-semibold text-foreground">+{money(record.reward_micro)}</span>}
                  </li>)}
                </ul>
              )}
            </div>
          </details>
        </div>
        <footer className="shrink-0 space-y-2 border-t border-border/70 px-4 py-3 sm:px-5 sm:py-4">
          <Button className="h-11 w-full" variant={signed ? 'secondary' : 'default'}
            aria-busy={claiming || undefined} aria-disabled={claiming || undefined}
            onClick={() => {
              if (claiming) return
              if (signed) return close()
              body.current?.scrollTo({ top: 0 })
              submit()
            }}>
            {claiming && <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />}
            {t(claiming ? 'common:loading' : signed ? 'portal:checkinComplete' : 'portal:checkinAction')}
          </Button>
          <p className="text-center text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">{t('portal:checkinTimezone', { zone: d.timezone })}</p>
        </footer>
      </ModalDialog>
    </div>
  )
}
