import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CalendarCheck2, Check, Flame, Sparkles } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

export interface CheckinStatusResp {
  enabled: boolean
  today: string
  timezone: string
  checked_in_today: boolean
  today_reward_micro: number | null
  streak_days: number
  total_days: number
  total_reward_micro: number
  min_reward_micro: number
  max_reward_micro: number
  streak_bonus_micro: number
  max_streak_days: number
  recent: Array<{
    checkin_date: string
    reward_micro: number
    streak_days: number
    created_at: string
  }>
}

interface CheckinClaimResp {
  checkin_date: string
  reward_micro: number
  base_reward_micro: number
  bonus_reward_micro: number
  streak_days: number
  balance_after_micro: number | null
  pending: boolean
  created_at: string
}

/// 门户每日签到激励横幅：站点未启用时静默不占版面；启用后提供一键签到、连签进度与累计收益。
/// `quiet`：页面另有主操作（新用户入门卡）时签到按钮降为描边样式，保证首屏只有一个实心主按钮。
export function CheckinBanner({ quiet = false }: { quiet?: boolean }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const queryClient = useQueryClient()

  const status = useQuery({
    queryKey: qk.myCheckin,
    queryFn: () => apiFetch<CheckinStatusResp>('/api/me/checkin'),
    retry: false,
    staleTime: 60_000,
  })

  const claim = useMutation({
    mutationFn: () => apiFetch<CheckinClaimResp>('/api/me/checkin', { method: 'POST' }),
    onSuccess: (res) => {
      toast.success(
        res.bonus_reward_micro > 0
          ? t('portal:checkinSuccessWithBonus', {
              amount: formatMoney(res.reward_micro, locale),
              bonus: formatMoney(res.bonus_reward_micro, locale),
              days: res.streak_days,
            })
          : t('portal:checkinSuccess', {
              amount: formatMoney(res.reward_micro, locale),
              days: res.streak_days,
            }),
      )
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.myCheckin }),
        queryClient.invalidateQueries({ queryKey: qk.me }),
        queryClient.invalidateQueries({ queryKey: qk.myLedger }),
      ])
    },
    onError: (err) => toast.error(describeError(err)),
  })

  if (status.isPending || status.isError || !status.data?.enabled) return null

  const d = status.data
  const rangeText =
    d.min_reward_micro === d.max_reward_micro
      ? formatMoney(d.min_reward_micro, locale)
      : `${formatMoney(d.min_reward_micro, locale)} – ${formatMoney(d.max_reward_micro, locale)}`
  const nextStreakDay = d.checked_in_today ? d.streak_days : d.streak_days + 1
  const dotsCount = Math.min(Math.max(d.max_streak_days, 1), 7)
  const filledDots = Math.min(d.streak_days, dotsCount)

  return (
    <section
      data-slot="portal-checkin"
      aria-label={t('portal:checkinTitle')}
      className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3.5 shadow-card md:flex-row md:items-center md:justify-between"
    >
      <div className="flex min-w-0 items-start gap-3">
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-primary-soft-border bg-primary-soft text-primary-ink">
          <CalendarCheck2 className="h-4.5 w-4.5" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">{t('portal:checkinTitle')}</h2>
            {d.streak_days > 0 && (
              <Badge variant="info" className="gap-1">
                <Flame className="h-3 w-3" />
                {t('portal:checkinStreakBadge', { days: d.streak_days })}
              </Badge>
            )}
            {d.total_days > 0 && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('portal:checkinCumulative', {
                  days: d.total_days,
                  amount: formatMoney(d.total_reward_micro, locale),
                })}
              </span>
            )}
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            {d.streak_bonus_micro > 0 && d.max_streak_days > 1
              ? t('portal:checkinDescWithBonus', {
                  range: rangeText,
                  bonus: formatMoney(d.streak_bonus_micro, locale),
                  maxDays: d.max_streak_days,
                })
              : t('portal:checkinDesc', { range: rangeText })}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 md:justify-end">
        {dotsCount > 1 && (
          <div
            className="flex items-center gap-1"
            aria-label={t('portal:checkinStreakProgress', { current: d.streak_days, max: d.max_streak_days })}
          >
            {Array.from({ length: dotsCount }, (_, idx) => {
              const dayNum = idx + 1
              const done = dayNum <= filledDots
              const isNext = !d.checked_in_today && dayNum === Math.min(nextStreakDay, dotsCount)
              return (
                <span
                  key={dayNum}
                  className={cn(
                    'flex h-6 w-6 items-center justify-center rounded-md border text-[11px] font-medium tabular-nums transition-[color,background-color,border-color]',
                    done
                      ? 'border-primary-soft-border bg-primary-soft text-primary-ink'
                      : isNext
                        ? 'border-dashed border-primary/50 bg-background text-foreground'
                        : 'border-border bg-muted/40 text-muted-foreground',
                  )}
                  title={t('portal:checkinDayN', { day: dayNum })}
                >
                  {done ? <Check className="h-3 w-3" /> : dayNum}
                </span>
              )
            })}
          </div>
        )}

        {d.checked_in_today ? (
          <Badge variant="success" className="h-8 gap-1.5 px-3 tabular-nums">
            <Check aria-hidden className="h-3.5 w-3.5" />
            {d.today_reward_micro != null
              ? t('portal:checkinDoneWithAmount', { amount: formatMoney(d.today_reward_micro, locale) })
              : t('portal:checkinDone')}
          </Badge>
        ) : (
          <Button
            size="sm"
            variant={quiet ? 'outline' : 'default'}
            loading={claim.isPending}
            onClick={() => claim.mutate()}
            className="gap-1.5"
          >
            <Sparkles aria-hidden className="h-3.5 w-3.5" />
            {t('portal:checkinAction')}
          </Button>
        )}
      </div>
    </section>
  )
}
