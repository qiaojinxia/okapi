import { Link } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { CalendarClock, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { TableSkeleton } from '@/components/ui/skeleton'
import { ErrorState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { formatMoney } from '@/lib/money'
import { cn } from '@/lib/utils'
import type { MySubscription } from './types'

interface CurrentSubscriptionCardProps {
  renewal?: React.ReactNode
  data: MySubscription | null
  pending: boolean
  error: string | null
  onRefresh: () => void
}

export function CurrentSubscriptionCard({
  data,
  pending,
  error,
  onRefresh,
  renewal,
}: CurrentSubscriptionCardProps) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  if (error !== null) return <ErrorState message={error} onRetry={onRefresh} />
  if (pending || data === null) return <TableSkeleton rows={2} cols={3} />
  const sub = data.subscription
  const past = data.history.filter((item) => item.status !== 1)
  const fmt = (iso: string) => dayjs(iso).format('YYYY-MM-DD HH:mm')

  return (
    <Card>
      <CardHeader className={cn('flex flex-row items-center justify-between gap-3', sub !== null ? 'border-b border-border/60 pb-4' : 'px-4 py-2')}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <CardTitle className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-primary" />
            {t('portal:subCurrentTitle')}
          </CardTitle>
          {sub === null && <CardDescription>{t('portal:subNone')}</CardDescription>}
        </div>
        <Button variant="outline" size="icon" className="max-md:size-11" onClick={onRefresh} aria-label={t('common:refresh')}>
          <RefreshCw className="h-4 w-4" />
        </Button>
      </CardHeader>
      {sub !== null && (
        <CardContent className="flex flex-col gap-4 pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-semibold">{sub.display_name}</span>
            <Badge variant="muted" className="font-mono">{sub.plan_code}</Badge>
            <Badge variant="success" dot>{t('portal:subStatus_1')}</Badge>
            {sub.group_code !== null && (
              <Link
                to="/portal/models"
                search={{ group: sub.group_code, available: true }}
                title={t('portal:planGroupViewModels', { group: sub.group_code })}
                className="inline-flex max-w-full rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                <Badge variant="info" className="max-w-full whitespace-normal [overflow-wrap:anywhere] hover:opacity-85">
                  {t('portal:planWithGroup', { group: sub.group_code })}
                </Badge>
              </Link>
            )}
          </div>
          <div className={cn('grid gap-4', sub.weekly_quota_micro != null && 'md:grid-cols-2')}>
            <QuotaBar
              label={
                sub.period === 4
                  ? t('portal:subWindowRemainingHours', { hours: sub.window_hours ?? 5 })
                  : t('portal:subRemaining')
              }
              remaining={sub.remaining_micro}
              quota={sub.quota_micro}
              footer={t('portal:subResetsAt', { at: fmt(sub.window_end) })}
              locale={locale}
            />
            {sub.weekly_quota_micro != null && (
              <QuotaBar
                label={t('portal:subWeeklyRemaining')}
                remaining={sub.weekly_remaining_micro ?? 0}
                quota={sub.weekly_quota_micro}
                footer={
                  sub.week_window_end
                    ? t('portal:subWeeklyResetsAt', { at: fmt(sub.week_window_end) })
                    : undefined
                }
                locale={locale}
              />
            )}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
            <span className={cn(dayjs(sub.expires_at).diff(dayjs(), 'hour') <= 72 && 'font-semibold text-warning-ink')}>
              {t('portal:subExpiresAt', { at: fmt(sub.expires_at) })}
            </span>
            {sub.pool_until_unix === 0 && <span className="text-warning-ink">{t('portal:subPoolGap')}</span>}
          </div>
          {renewal}
        </CardContent>
      )}
      {past.length > 0 && (
        <CardContent className="pt-0">
          <details className="config-disclosure">
            <summary>
              <span>{t('portal:subHistory')}</span>
              <span className="text-xs font-normal text-muted-foreground tabular-nums">{past.length}</span>
            </summary>
            <Table className="mt-2">
              <THead>
                <Tr>
                  <Th>{t('portal:planName')}</Th>
                  <Th numeric>{t('portal:planQuota')}</Th>
                  <Th>{t('common:status')}</Th>
                  <Th>{t('portal:subEnded')}</Th>
                </Tr>
              </THead>
              <TBody>
                {past.map((h) => (
                  <Tr key={h.id}>
                    <Td>
                      {h.display_name}{' '}
                      <span className="font-mono text-xs text-muted-foreground">{h.plan_code}</span>
                    </Td>
                    <Td numeric>{formatMoney(h.quota_micro, locale)}</Td>
                    <Td>
                      <Badge variant="muted">{t(`portal:subStatus_${h.status}`)}</Badge>
                    </Td>
                    <Td className="text-xs">{fmt(h.expires_at)}</Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
          </details>
        </CardContent>
      )}
    </Card>
  )
}

/// 本窗剩余进度条：越界为负已由后端钳 0。
function QuotaBar({
  label,
  remaining,
  quota,
  footer,
  locale,
}: {
  label: string
  remaining: number
  quota: number
  footer?: string
  locale: string
}) {
  const pct = quota > 0 ? Math.min(100, Math.max(0, (remaining / quota) * 100)) : 0
  const tone = pct <= 10 ? 'bg-destructive' : pct <= 30 ? 'bg-warning' : 'bg-primary'
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-sm font-semibold tabular-nums">
          {formatMoney(remaining, locale)}
          <span className="text-xs font-normal text-muted-foreground"> / {formatMoney(quota, locale)}</span>
        </span>
      </div>
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label={label}
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={cn('h-full w-full origin-left rounded-full transition-transform duration-300', tone)}
          style={{ transform: `scaleX(${pct / 100})` }}
        />
      </div>
      {footer && <span className="text-xs text-muted-foreground">{footer}</span>}
    </div>
  )
}
