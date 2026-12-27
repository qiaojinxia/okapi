import { useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { FieldGroup } from '@/components/ui/drawer'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatCount, formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'

interface UsageResp {
  days: number
  stats_available: boolean
  daily: { day: string; requests: number; amount_micro: number }[]
  by_model: { model: string; requests: number; amount_micro: number; tokens: number }[]
  ledger: {
    event_id: number
    event_type: string
    delta_micro: number
    balance_after_micro: number | null
    actor: string
    tags: string[]
    reason: string | null
    created_at: string
  }[]
}

/// 代客用量视图（老 ok-api 用户详情 UsageOverviewTab 的吸收）。
///
/// 调余额、判退款之前先看两件事：他平时花多少（近 7 天按日柱 + Top 模型）、
/// 上次动过什么账（最近 10 条余额变动，含操作者——管理面要看得见谁调的）。
/// 三块都是"看"，没有一个提交按钮：这个页签的意义是让下一个动作有依据。
export function UsageSection({ userId }: { userId: number }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const q = useQuery({
    queryKey: qk.userUsage(userId),
    queryFn: () => apiFetch<UsageResp>(`/admin/users/${userId}/usage?days=7`),
  })
  if (q.isError) return <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
  if (q.isPending) return <LoadingState />
  const d = q.data
  const total = d.daily.reduce((s, x) => s + x.amount_micro, 0)

  return (
    <div className="form-sections">
      <FieldGroup
        title={t('admin:userUsage7d', { amount: formatMoney(total, locale) })}
        hint={d.stats_available ? undefined : t('errors:stats_disabled')}
      >
        {d.stats_available && d.daily.length > 0 ? (
          <DailyMiniBars daily={d.daily} locale={locale} />
        ) : (
          d.stats_available && <EmptyState className="py-4" hint={t('admin:userUsage7dEmpty')} />
        )}
        {d.by_model.length > 0 && (
          <ul className="@container/usage divide-y divide-border/60 rounded-lg border border-border/75 bg-card/70 text-xs tabular-nums">
            {d.by_model.slice(0, 6).map((m) => (
              <li key={m.model} className="flex items-center justify-between gap-3 px-2.5 py-1.5 @max-[23rem]/usage:flex-col @max-[23rem]/usage:items-stretch @max-[23rem]/usage:gap-1" title={`${formatCount(m.tokens, locale)} tokens`}>
                <span className="min-w-0 truncate font-mono text-[11.5px] font-medium text-foreground" title={m.model}>{m.model}</span>
                <span className="flex shrink-0 items-baseline justify-between gap-3">
                  <span className="text-[11px] text-muted-foreground">{formatCount(m.requests, locale)} · {formatCount(m.tokens, locale)}</span>
                  <span className="min-w-16 text-right font-semibold text-foreground">{formatMoney(m.amount_micro, locale)}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </FieldGroup>

      <FieldGroup title={t('admin:userLedgerRecent')}>
        {d.ledger.length === 0 ? (
          <EmptyState className="py-4" hint={t('admin:userLedgerRecentEmpty')} />
        ) : (
          <ul className="flex flex-col divide-y divide-border text-xs">
            {d.ledger.map((e) => (
              <li key={e.event_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                <span className="w-24 shrink-0 text-muted-foreground">
                  {dayjs(e.created_at).format('MM-DD HH:mm')}
                </span>
                <span className={e.delta_micro > 0 ? 'w-24 font-medium text-success-ink' : 'w-24 font-medium'}>
                  {e.delta_micro > 0 ? '+' : ''}
                  {formatMoney(e.delta_micro, locale)}
                </span>
                <Badge variant="muted">{t(`portal:ledgerType_${e.event_type}`)}</Badge>
                {e.tags.map((tag) => (
                  <Badge key={tag} variant="muted">
                    {t(`portal:ledgerTag_${tag}`, { defaultValue: tag })}
                  </Badge>
                ))}
                {e.reason && <span className="text-muted-foreground">“{e.reason}”</span>}
                <span className="ml-auto font-mono text-muted-foreground">{e.actor}</span>
              </li>
            ))}
          </ul>
        )}
      </FieldGroup>
    </div>
  )
}

/// 7 日轻量内联柱图：替代为 7 根柱子拉入 412 KB Recharts 的依赖，零外库开销且保留金额标注与悬浮详情。
function DailyMiniBars({
  daily,
  locale,
}: {
  daily: { day: string; requests: number; amount_micro: number }[]
  locale: string
}) {
  const { t } = useTranslation()
  const [hovered, setHovered] = useState<number | null>(null)
  const maxMicro = Math.max(1, ...daily.map((d) => d.amount_micro))
  const active = hovered !== null ? daily[hovered] : null

  return (
    <div className="relative" onMouseLeave={() => setHovered(null)}>
      <div className="grid h-24 items-end gap-1.5 pt-4" style={{ gridTemplateColumns: `repeat(${daily.length}, minmax(0, 1fr))` }}>
        {daily.map((row, idx) => {
          const pct = row.amount_micro > 0 ? Math.max(8, Math.round((row.amount_micro / maxMicro) * 100)) : 0
          const dayLabel = row.day.slice(5)
          const amountLabel = row.amount_micro > 0 ? formatMoney(row.amount_micro, locale) : ''
          return (
            <div
              key={row.day}
              onMouseEnter={() => setHovered(idx)}
              className="group flex h-full min-w-0 flex-col items-center justify-end gap-1 rounded px-0.5 transition-colors hover:bg-primary/8"
            >
              <div className="flex w-full flex-1 flex-col items-center justify-end gap-0.5">
                {amountLabel && (
                  <span className="max-w-full shrink-0 truncate text-[9px] leading-none text-muted-foreground tabular-nums">
                    {amountLabel}
                  </span>
                )}
                <div className="flex w-full flex-1 items-end justify-center">
                  <div
                    className="w-full max-w-8 rounded-t-[3px] bg-primary transition-opacity"
                    style={{ height: `${pct}%`, minHeight: row.amount_micro > 0 ? '3px' : '0px', opacity: hovered !== null && hovered !== idx ? 0.55 : 1 }}
                  />
                </div>
              </div>
              <span className="text-[10px] leading-none text-muted-foreground tabular-nums">{dayLabel}</span>
            </div>
          )
        })}
      </div>
      {active && (
        <div className="note-body pointer-events-none absolute -top-2 right-0 z-10 min-w-36 px-3 py-2 text-xs tabular-nums">
          <p className="mb-1 border-b border-border/60 pb-1 font-mono text-[11px] font-medium text-muted-foreground">
            {active.day.slice(5)}
          </p>
          <div className="space-y-0.5">
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-muted-foreground">{t('common:amount')}</span>
              <span className="font-semibold text-foreground">{formatMoney(active.amount_micro, locale)}</span>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-muted-foreground">{t('common:requests')}</span>
              <span className="font-medium text-foreground/90">{formatCount(active.requests, locale)}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
