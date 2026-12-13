import { useMutation, useQueryClient } from '@tanstack/react-query'
import { CalendarCheck2, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { ErrorState, LoadingState } from '@/components/ui/state'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { commitSetting, invalidateSettingViews } from '@/lib/invalidate'
import { formatMoney } from '@/lib/money'
import { useAdminSetting } from './use-setting'
import { scaledInteger } from './setting-catalog'

export interface CheckinPolicyValue {
  enabled: boolean
  min_reward_micro: number
  max_reward_micro: number
  streak_bonus_micro: number
  max_streak_days: number
}

const DEFAULT_POLICY: CheckinPolicyValue = {
  enabled: false,
  min_reward_micro: 100_000,
  max_reward_micro: 500_000,
  streak_bonus_micro: 0,
  max_streak_days: 7,
}

const MAX_REWARD_MICRO = 100_000_000
const MAX_BONUS_MICRO = 50_000_000

interface Draft {
  enabled: boolean
  minUsd: string
  maxUsd: string
  bonusUsd: string
  maxStreakDays: string
}

function microToUsd(micro: number): string {
  if (micro === 0) return '0'
  if (!Number.isSafeInteger(micro)) return String(micro / 1_000_000)
  const digits = Math.abs(micro).toString().padStart(7, '0')
  const fraction = digits.slice(-6).replace(/0+$/, '')
  return `${micro < 0 ? '-' : ''}${digits.slice(0, -6)}${fraction ? `.${fraction}` : ''}`
}

function draftFromPolicy(p: CheckinPolicyValue): Draft {
  return {
    enabled: p.enabled,
    minUsd: microToUsd(p.min_reward_micro),
    maxUsd: microToUsd(p.max_reward_micro),
    bonusUsd: microToUsd(p.streak_bonus_micro),
    maxStreakDays: String(p.max_streak_days),
  }
}

function parseUsd(raw: string, { allowZero }: { allowZero: boolean }): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return allowZero ? 0 : null
  const text = /^\d+\.$/.test(trimmed) ? trimmed.slice(0, -1) : trimmed.replace(/^\.(?=\d)/, '0.')
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) return null
  const micro = scaledInteger(text, 6)
  if (micro === null) return null
  return allowZero ? (micro >= 0 ? micro : null) : micro > 0 ? micro : null
}

function parseDays(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null
  const n = Number(raw.trim())
  return Number.isSafeInteger(n) && n >= 1 && n <= 365 ? n : null
}

function formatRange(minMicro: number, maxMicro: number, locale: string): string {
  return minMicro === maxMicro
    ? formatMoney(minMicro, locale, 6)
    : `${formatMoney(minMicro, locale, 6)} – ${formatMoney(maxMicro, locale, 6)}`
}

/// 每日签到激励配置（`settings.checkin_policy`）：控制开关、单次随机区间与连签递增奖励。
export function CheckinCard() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Draft | null>(null)

  const current = useAdminSetting<{ value: Partial<CheckinPolicyValue> | null }>('checkin_policy', {
    retry: false,
  })
  const canWrite = current.canWrite

  const loaded: CheckinPolicyValue = { ...DEFAULT_POLICY, ...current.data?.value }
  const form = draft ?? draftFromPolicy(loaded)
  const patch = (next: Partial<Draft>) => setDraft({ ...form, ...next })

  const minMicro = parseUsd(form.minUsd, { allowZero: false })
  const maxMicro = parseUsd(form.maxUsd, { allowZero: false })
  const bonusMicro = parseUsd(form.bonusUsd, { allowZero: true })
  const streakDays = parseDays(form.maxStreakDays)

  const minError =
    minMicro === null || minMicro > MAX_REWARD_MICRO ? t('admin:checkinRewardRangeErr') : undefined
  const maxError =
    maxMicro === null || maxMicro > MAX_REWARD_MICRO
      ? t('admin:checkinRewardRangeErr')
      : minMicro !== null && maxMicro < minMicro
        ? t('admin:checkinMaxLessThanMin')
        : undefined
  const bonusError =
    bonusMicro === null || bonusMicro > MAX_BONUS_MICRO ? t('admin:checkinBonusRangeErr') : undefined
  const streakError = streakDays === null ? t('admin:checkinStreakDaysErr') : undefined
  const invalid = Boolean(minError || maxError || bonusError || streakError)

  const save = useMutation({
    mutationFn: (value: CheckinPolicyValue) =>
      apiFetch('/admin/settings', {
        method: 'POST',
        body: { key: 'checkin_policy', value },
      }),
    onSuccess: async (_response, value) => {
      await commitSetting(queryClient, 'checkin_policy', value)
      toast.success(t('admin:checkinSaved'))
      setDraft(null)
      void invalidateSettingViews(queryClient, 'checkin_policy')
    },
  })

  const submit = () => {
    if (draft === null || save.isPending || current.isPending || current.isError) return
    if (minMicro === null || maxMicro === null || bonusMicro === null || streakDays === null || invalid) return
    save.mutate({
      enabled: form.enabled,
      min_reward_micro: minMicro,
      max_reward_micro: maxMicro,
      streak_bonus_micro: bonusMicro,
      max_streak_days: streakDays,
    })
  }

  const maxStepBonus =
    bonusMicro !== null && streakDays !== null ? bonusMicro * Math.max(0, streakDays - 1) : 0

  return (
    <Card role="region" aria-label={t('admin:checkinTitle')}>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <CardTitle className="flex items-center gap-2">
            <CalendarCheck2 className="h-4 w-4 text-primary" />
            {t('admin:checkinTitle')}
            <Badge variant={form.enabled ? 'success' : 'muted'} dot>
              {form.enabled ? t('common:enabled') : t('common:disabled')}
            </Badge>
          </CardTitle>
          <CardDescription>{t('admin:checkinDesc')}</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {current.isError ? (
          <ErrorState message={describeError(current.error)} onRetry={() => void current.refetch()} />
        ) : current.isPending ? (
          <LoadingState />
        ) : (
          <fieldset disabled={save.isPending || !canWrite} aria-busy={save.isPending} className="flex min-w-0 flex-col gap-5">
            <Switch
              label={t('admin:checkinEnabled')}
              description={t('admin:checkinEnabledHint')}
              checked={form.enabled}
              disabled={save.isPending || !canWrite}
              onChange={(enabled) => patch({ enabled })}
            />

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={t('admin:checkinMinReward')}
                htmlFor="checkin-min"
                hint={t('admin:checkinMinRewardHint')}
                error={minError}
              >
                <Input
                  id="checkin-min"
                  inputMode="decimal"
                  value={form.minUsd}
                  aria-invalid={minError ? true : undefined}
                  onChange={(e) => patch({ minUsd: e.target.value })}
                />
              </Field>
              <Field
                label={t('admin:checkinMaxReward')}
                htmlFor="checkin-max"
                hint={t('admin:checkinMaxRewardHint')}
                error={maxError}
              >
                <Input
                  id="checkin-max"
                  inputMode="decimal"
                  value={form.maxUsd}
                  aria-invalid={maxError ? true : undefined}
                  onChange={(e) => patch({ maxUsd: e.target.value })}
                />
              </Field>
              <Field
                label={t('admin:checkinStreakBonus')}
                htmlFor="checkin-bonus"
                hint={t('admin:checkinStreakBonusHint')}
                error={bonusError}
              >
                <Input
                  id="checkin-bonus"
                  inputMode="decimal"
                  value={form.bonusUsd}
                  aria-invalid={bonusError ? true : undefined}
                  onChange={(e) => patch({ bonusUsd: e.target.value })}
                />
              </Field>
              <Field
                label={t('admin:checkinMaxStreakDays')}
                htmlFor="checkin-days"
                hint={t('admin:checkinMaxStreakDaysHint')}
                error={streakError}
              >
                <Input
                  id="checkin-days"
                  inputMode="numeric"
                  value={form.maxStreakDays}
                  aria-invalid={streakError ? true : undefined}
                  onChange={(e) => patch({ maxStreakDays: e.target.value })}
                />
              </Field>
            </div>

            {minMicro !== null && maxMicro !== null && bonusMicro !== null && streakDays !== null && !invalid && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary" />
                  {t('admin:checkinPreviewDay1', { range: formatRange(minMicro, maxMicro, locale) })}
                </span>
                {bonusMicro > 0 && streakDays > 1 && (
                  <span>
                    {t('admin:checkinPreviewMaxStreak', {
                      days: streakDays,
                      range: formatRange(minMicro + maxStepBonus, maxMicro + maxStepBonus, locale),
                    })}
                  </span>
                )}
                <span className="sm:ml-auto">{t('admin:checkinTimezoneNote')}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
              <Button
                className="min-h-11 md:min-h-9"
                disabled={!canWrite || draft === null || invalid || save.isPending}
                loading={save.isPending}
                onClick={submit}
              >
                {t('admin:checkinSave')}
              </Button>
              {draft !== null && <>
                <Button variant="ghost" className="min-h-11 md:min-h-9" disabled={save.isPending} onClick={() => setDraft(null)}>
                  {t('common:cancel')}
                </Button>
                <span className="text-xs text-warning-ink">{t('admin:regUnsaved')}</span>
              </>}
            </div>
          </fieldset>
        )}
      </CardContent>
    </Card>
  )
}
