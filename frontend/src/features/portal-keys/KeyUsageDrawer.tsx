import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowUpRight, RotateCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Drawer } from '@/components/ui/drawer'
import { KeyUsageSeries, useKeyUsageSeries } from './KeyUsageSeries'
import { LogSummary } from '@/features/logs/LogSummary'
import type { LogStats } from '@/features/logs/types'
import { apiFetch } from '@/lib/api'
import { formatCount } from '@/lib/money'
import { qk } from '@/lib/query-keys'

interface UsageKey {
  id: number
  name: string
  key_prefix: string
  status: number
  requests: number
  rpm_limit: number | null
  expires_at: string | null
  created_at?: string
  last_used_at?: string | null
}

// Only mounted after opening a key: no per-row summary requests or account-wide fallback.
export function KeyUsageDrawer({ apiKey, unconfirmed, onClose }: { apiKey: UsageKey; unconfirmed: boolean; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const date = (value: string | null | undefined) => {
    const time = value ? Date.parse(value) : NaN
    return Number.isNaN(time) ? null : new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' }).format(time)
  }
  const created = date(apiKey.created_at)
  const expired = apiKey.status === 3 || (!!apiKey.expires_at && Date.parse(apiKey.expires_at) <= Date.now())
  const lastUsed = date(apiKey.last_used_at)
  const trend = useKeyUsageSeries(apiKey.id)
  const stats = useQuery({
    queryKey: qk.keyUsage(apiKey.id),
    queryFn: () => apiFetch<LogStats>(`/api/me/logs/stat?scope=user&api_key_id=${apiKey.id}`),
    retry: false,
  })
  const openDetails = () => void navigate({
    to: '/portal/logs',
    search: { scope: 'user', api_key_id: apiKey.id },
  })

  return <Drawer
    open
    onClose={onClose}
    title={t('portal:keyUsageTitle')}
    footer={<>
      <Button variant="outline" onClick={onClose}>{t('common:close')}</Button>
      <Link to="/portal/logs" disabled={!trend.window} data-slot="key-usage-details"
        search={trend.window && { scope: 'user', api_key_id: apiKey.id, start_date: trend.window.start_date, end_date: trend.window.end_date, timezone: trend.window.timezone }}
        className={buttonVariants({ className: 'max-md:min-h-11 max-sm:px-3 aria-disabled:pointer-events-none aria-disabled:opacity-50' })}>
        {t('portal:keySeriesDetails', { n: trend.days })}<ArrowUpRight aria-hidden className="size-4" />
      </Link>
    </>}
  >
    <div className="min-w-0 space-y-4">
      <div className="min-w-0 space-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">{apiKey.name}</span>
          {unconfirmed ? <Badge variant="muted">{t('portal:keyUsageUnconfirmed')}</Badge> : (
            <Badge dot variant={expired ? 'destructive' : apiKey.status === 1 ? 'success' : 'muted'}>
              {expired ? t('portal:keyExpired') : apiKey.status === 1 ? t('common:enabled') : t('common:disabled')}
            </Badge>
          )}
          <span className="font-mono text-xs text-muted-foreground">#{apiKey.id}</span>
          <code className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{apiKey.key_prefix}…</code>
        </div>
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
          {lastUsed ? <span>{t('portal:keyUsageLastUsed', { date: lastUsed })}</span> : apiKey.last_used_at === null && <span>{t('portal:keyUsageNeverUsed')}</span>}
          {created && <span>{t('portal:keyUsageCreated', { date: created })}</span>}
        </p>
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums md:hidden">
          <span>{t('portal:keyTotalRequestsColumn')} {formatCount(apiKey.requests, i18n.language)}</span>
          <span>{t('portal:keyRpm')} {apiKey.rpm_limit ?? '—'}</span>
        </p>
      </div>

      <KeyUsageSeries trend={trend} name={apiKey.name} />

      <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
        <h3 className="text-sm font-semibold">{t('portal:keyUsageScope')}</h3>
        <Button size="sm" variant="ghost" className="max-md:min-h-11" loading={stats.isFetching} onClick={() => void stats.refetch()}>
          {!stats.isFetching && <RotateCw aria-hidden className="h-3.5 w-3.5" />}{t('common:refresh')}
        </Button>
      </div>
      {stats.isSuccess && stats.data.records === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">{t('portal:keyUsageEmpty')}</p>
      ) : (
        <LogSummary
          data={stats.isSuccess ? stats.data : undefined}
          loading={stats.isPending}
          error={stats.isError}
          onRetry={() => void stats.refetch()}
          layout="panel"
          onOpenDetails={openDetails}
        />
      )}
    </div>
  </Drawer>
}
