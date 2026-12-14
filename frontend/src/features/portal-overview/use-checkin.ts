import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/components/ui/toast'
import type { Me } from '@/hooks/use-auth'
import { ApiError, apiFetch } from '@/lib/api'
import { todayInTimezone } from '@/lib/calendar-range'
import { describeError } from '@/lib/i18n'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'

interface CheckinRecord {
  checkin_date: string
  reward_micro: number
  streak_days: number
  created_at: string
}

export interface CheckinStatusResp {
  enabled: boolean
  today: string | null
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
  recent: CheckinRecord[]
}

interface CheckinReceipt extends CheckinRecord {
  base_reward_micro: number
  bonus_reward_micro: number
  balance_after_micro: number | null
  pending: boolean
}

export function useCheckin({ notify }: { notify: boolean }) {
  const client = useQueryClient()
  const { t, i18n } = useTranslation()
  const status = useQuery({
    queryKey: qk.myCheckin,
    queryFn: ({ signal }) => apiFetch<CheckinStatusResp>('/api/me/checkin', { signal }),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  })
  const zone = status.data?.enabled ? status.data.timezone : undefined
  const { refetch } = status
  useEffect(() => {
    if (!zone) return
    let day = todayInTimezone(zone)
    const checkDate = () => {
      if (document.hidden) return
      const now = todayInTimezone(zone)
      if (now === day) return
      day = now
      void refetch({ cancelRefetch: false })
    }
    const timer = window.setInterval(checkDate, 60_000)
    document.addEventListener('visibilitychange', checkDate)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', checkDate)
    }
  }, [zone, refetch])

  const owner = () => client.getQueryData<Me>(qk.me)?.user_id
  const refresh = () => {
    void client.invalidateQueries({ queryKey: qk.myCheckin, exact: true })
    void client.invalidateQueries({ queryKey: qk.me, exact: true })
    void client.invalidateQueries({ queryKey: qk.myLedger })
  }
  const claiming = useIsMutating({ mutationKey: qk.myCheckin }) > 0
  const claim = useMutation({
    mutationKey: qk.myCheckin,
    mutationFn: (_userId: number) => apiFetch<CheckinReceipt>('/api/me/checkin', { method: 'POST' }),
    onSuccess: (receipt, userId) => {
      if (owner() !== userId) return
      // POST 已确认今日记录；余额同步和列表刷新都不应重新开放领取入口。
      client.setQueryData<CheckinStatusResp>(qk.myCheckin, (old) => {
        if (!old || old.checked_in_today && old.today === receipt.checkin_date) return old
        return {
          ...old, today: receipt.checkin_date, checked_in_today: true,
          today_reward_micro: receipt.reward_micro, streak_days: receipt.streak_days,
          total_days: old.total_days + 1, total_reward_micro: old.total_reward_micro + receipt.reward_micro,
          recent: [receipt, ...old.recent].slice(0, 14),
        }
      })
      refresh()
      if (!notify) return
      if (receipt.pending) toast(t('portal:checkinPending'), { tone: 'pending' })
      else toast.success(t(receipt.bonus_reward_micro > 0 ? 'portal:checkinSuccessWithBonus' : 'portal:checkinSuccess', {
        amount: formatMoney(receipt.reward_micro, i18n.language, 6),
        bonus: formatMoney(receipt.bonus_reward_micro, i18n.language, 6), days: receipt.streak_days,
      }))
    },
    onError: (error, userId) => {
      if (owner() !== userId) return
      if (error instanceof ApiError && error.code === 'already_checked_in') {
        client.setQueryData<CheckinStatusResp>(qk.myCheckin, (old) => old && { ...old, checked_in_today: true })
        refresh()
      } else if (error instanceof ApiError && error.code === 'checkin_disabled') {
        client.setQueryData<CheckinStatusResp>(qk.myCheckin, (old) => old && { ...old, enabled: false })
      }
      toast.error(describeError(error))
    },
  })
  const receipt = claim.data?.checkin_date === status.data?.today ? claim.data : undefined
  const submit = () => {
    const userId = owner()
    if (userId == null || client.isMutating({ mutationKey: qk.myCheckin }) || status.data?.checked_in_today || receipt) return
    claim.mutate(userId)
  }
  return { data: status.data, claiming, submit, receipt }
}
