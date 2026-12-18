import { Link } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'
import { useCopy } from '@/components/ui/copy-button'
import { logTime, logInstant } from './log-time'
import { routeApi } from './search'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, Check, Clipboard, Filter, Fingerprint, KeyRound, Route, Server, User, Wallet } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { LogPerformanceDetails } from '@/features/logs/LogPerformance'
import { formatClientLabel } from '@/features/channels/AllowedClientsEditor'
import { LogErrorDetails } from '@/features/logs/LogErrorDetails'
import { DetailAmount, DetailBody, DetailSection, IdRow, InfoGrid, InfoItem } from '@/features/logs/detail-ui'
import { LogRequestDetails } from '@/features/logs/LogRequestDetails'
import { LogBillingDetails } from '@/features/logs/LogBillingDetails'
import { billingStatus } from '@/features/logs/types'
import { formatCount, formatMoney } from '@/lib/money'
import { TokenBreakdown } from '@/features/logs/TokenBreakdown'
import { ConversationArchiveSection } from '@/features/logs/ConversationArchiveSection'
import { usePermission } from '@/hooks/use-auth'
import type { Snapshot } from '@/features/logs/types'
import { maskEmails } from '@/lib/mask'
import { RefundInline } from './RefundInline'
import type { LogRow } from './types'

/// 详情抽屉：排障字段全集。分区——标识（工单锚点）/ 调度（哪条链路怎么走的）/
/// 金额构成。ratio_snapshot 原样给出，倍率争议时直接对着快照讲。
function parseSnapshot(raw: string): Snapshot | null {
  try { const value = JSON.parse(raw); return value && typeof value === 'object' && typeof value.mode === 'string' ? value as Snapshot : null }
  catch { return null }
}

export function RowDetail({ row }: { row: LogRow }) {
  const { t, i18n } = useTranslation()
  const canReadConversations = usePermission()('conversation.read')
  const locale = i18n.language
  const current = routeApi.useSearch()
  const { copied, copy } = useCopy()
  const idFilter = current.request_id || current.upstream_request_id
  const safeField = (text: string) => /^[a-z\d_.:-]{1,96}$/i.test(text)
    && !/(?:sk-|bearer|key-|token-|AIza|gh[pousr]_|github_pat_|AKIA|\d{1,3}(?:\.\d{1,3}){3}|:.*:)/i.test(text)
    && ![row.username, row.key_name, row.key_prefix, row.client_ip].some(value => value && text === value)
  const copyDiagnostics = () => {
    const channel = row.channel_id > 0 ? `#${row.channel_id}` : '—'
    const fields = [
      [t('logs:requestId'), safeField(row.request_id) ? row.request_id : '—'],
      [t('pricing:model'), safeField(row.model) ? row.model : '—'],
      [t('admin:logsChannel'), channel],
      [t('logs:errorCode'), row.error_code && safeField(row.error_code) ? row.error_code : '—'],
      [t('logs:upstreamStatus'), row.upstream_status > 0 ? row.upstream_status : '—'],
      [t('logs:time'), logInstant(row.ts)],
    ]
    void copy(fields.map(([label, value]) => `${label}: ${value}`).join('\n'))
  }
  const item = (label: string, value: React.ReactNode) => <InfoItem label={label}>{value}</InfoItem>
  const section = (title: string, icon: LucideIcon, children: React.ReactNode) => (
    <DetailSection icon={icon} title={title}><InfoGrid cols={3}>{children}</InfoGrid></DetailSection>
  )
  return (
    <DetailBody>
      <div data-slot="admin-triage" className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <time dateTime={logInstant(row.ts)} className="text-xs text-muted-foreground tabular-nums">{logTime(row.ts, locale, true)}</time>
        <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={copyDiagnostics}>
          {copied ? <Check className="size-4" /> : <Clipboard className="size-4" />}
          {t(copied ? 'common:copied' : 'admin:logsDiagnostics')}
        </Button>
      </div>
      <LogErrorDetails failed={row.is_error} code={row.error_code} upstreamStatus={row.upstream_status} diagnostics={row.diagnostics} />
      <dl><IdRow label={t('logs:requestId')} value={row.request_id} /></dl>
      {/* 实扣：详情里最先要看的数。成本与毛利只在有成本数据时出现；负毛利标红——这一笔在亏钱 */}
      <DetailAmount label={t('logs:final')} value={formatMoney(row.amount_micro, locale)}>
        {(row.upstream_cost_known === true || row.upstream_cost_micro > 0) && <dl className="min-w-32 rounded-lg border border-border/60 bg-card/75 px-3 py-2">
          <dt className="text-xs leading-5 text-muted-foreground">{t('admin:statMargin')}</dt>
          <dd className={`mt-0.5 text-[13px] leading-5 font-medium tabular-nums ${row.amount_micro < row.upstream_cost_micro ? 'text-destructive-ink' : 'text-success-ink'}`}>{formatMoney(row.amount_micro - row.upstream_cost_micro, locale)}</dd>
        </dl>}
      </DetailAmount>
      {idFilter && <p className="text-xs text-muted-foreground">{t('admin:logsClearRequest')}</p>}
      <dl aria-label={t('admin:logsObjects')} className="grid gap-2.5 md:grid-cols-3">
        {[
          {
            label: t('analytics:dimUser'),
            icon: User,
            name: row.username,
            id: row.user_id,
            filterSearch: row.user_id > 0 ? { user_id: row.user_id } : undefined,
            openTo: row.user_id > 0 ? ('/admin/users' as const) : undefined,
            openSearch: row.user_id > 0 ? { q: row.username || String(row.user_id) } : undefined,
          },
          {
            label: t('analytics:dimApiKey'),
            icon: KeyRound,
            name: row.key_name || (row.key_prefix ? t('flow:unnamed_api_key') : undefined),
            id: row.api_key_id,
            prefix: row.key_prefix,
            filterSearch: row.api_key_id > 0 ? { api_key_id: row.api_key_id } : undefined,
            openTo: row.api_key_id > 0 ? ('/admin/keys' as const) : undefined,
            openSearch: row.user_id > 0 ? { user_id: row.user_id } : undefined,
          },
          {
            label: t('analytics:dimChannel'),
            icon: Server,
            name: row.channel_name ? maskEmails(row.channel_name) : (row.channel_id <= 0 ? t('admin:dashboardUnassignedChannel') : undefined),
            id: row.channel_id,
            filterSearch: row.channel_id > 0 ? { channel_id: row.channel_id } : undefined,
            openTo: row.channel_id > 0 ? ('/admin/channels' as const) : undefined,
            openSearch: row.channel_name ? { q: row.channel_name } : undefined,
          },
        ].map((object) => <div data-slot="detail-object" key={object.label} className="min-w-0 space-y-1 rounded-xl border border-border bg-card p-3">
          <dt className="flex flex-wrap items-center justify-between gap-1.5 text-xs leading-5 text-muted-foreground">
            <span className="flex min-w-0 items-center gap-1.5">
              <span aria-hidden className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary-ink"><object.icon className="h-3 w-3" /></span>
              {object.label}
            </span>
            {(object.filterSearch || object.openTo) && (
              <span className="flex shrink-0 items-center gap-1">
                {object.filterSearch && <>
                  <Link
                    to="/admin/logs"
                    search={{ ...current, ...object.filterSearch, request_id: undefined, upstream_request_id: undefined, page: undefined }}
                    title={t('admin:logsRefine')}
                    aria-label={`${t('admin:logsRefine')}: ${object.label}`}
                    className="inline-flex size-8 items-center justify-center rounded text-primary-ink hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-ring max-md:size-11"
                  >
                    <Filter className="size-4" />
                  </Link>
                  <Link to="/admin/logs" search={{ ...object.filterSearch, hours: 168, limit: current.limit }}
                    aria-label={`${t('admin:logsRecent')}: ${object.label}`} title={t('admin:logsRecent')}
                    className="inline-flex min-h-8 items-center rounded px-1 text-xs text-primary-ink underline decoration-dotted underline-offset-4 hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11">
                    {t('admin:logsHours168')}
                  </Link>
                </>}
                {object.openTo && (
                  <Link
                    to={object.openTo}
                    search={object.openSearch as never}
                    title={t('admin:logsOpenEntity')}
                    aria-label={`${t('admin:logsOpenEntity')}: ${object.label}`}
                    className="inline-flex size-8 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-ring max-md:size-11"
                  >
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </Link>
                )}
              </span>
            )}
          </dt>
          <dd className="break-words text-[13px] leading-5 font-medium [overflow-wrap:anywhere]">{object.name || t('admin:logsNameUnavailable')}</dd>
          <dd className="break-all text-xs leading-5 text-muted-foreground tabular-nums">{object.id > 0 ? `ID ${object.id}` : '—'}{object.prefix ? ` · ${object.prefix}…` : ''}</dd>
        </div>)}
      </dl>
      {section(
        t('admin:logsDetailIdentity'),
        Fingerprint,
        <>
          {row.upstream_request_id && <div className="col-span-full">
            <IdRow label={t('logs:upstreamId')} value={row.upstream_request_id} />
          </div>}
          {item(t('admin:logsNode'), row.node || '—')}
          {item(
            t('admin:logsClient'),
            row.client_type
              ? formatClientLabel(row.client_type) === row.client_type
                ? row.client_type
                : `${formatClientLabel(row.client_type)} (${row.client_type})`
              : '—',
          )}
          {row.client_ip && item('IP', row.client_ip)}
          {item(t('logs:group'), row.group)}
        </>,
      )}
      {section(
        t('admin:logsDetailRouting'),
        Route,
        <>
          {item(t('admin:provider'), row.provider || '—')}
          {item(t('logs:requestedModel'), row.requested_model || t('logs:notRecorded'))}
          {item(t('logs:upstreamModel'), row.upstream_model || t('logs:notRecorded'))}
          {item(t('logs:endpoint'), row.endpoint || t('logs:notRecorded'))}
          {item(t('logs:upstreamEndpoint'), row.upstream_endpoint || t('logs:notRecorded'))}
          {item(t('logs:responseMode'), t(row.is_stream ? 'logs:streaming' : 'logs:nonStreaming'))}
          {item(t('logs:channelKey'), row.channel_key_id > 0 ? `ID ${row.channel_key_id}` : '—')}
          {item(t('logs:upstreamStatus'), String(row.upstream_status || '—'))}
          {item(t('admin:logsRetries'), String(row.retry_count))}
          {item(t('admin:statFailovers'), String(row.failover_count))}
          {item(t('admin:logsSticky'), row.sticky_layer > 0 ? `L${row.sticky_layer}` : '—')}
          {row.usage.reasoning_tokens > 0 &&
            item(t('admin:logsReasoning'), formatCount(row.usage.reasoning_tokens, locale))}
        </>,
      )}
      {section(
        t('admin:logsDetailBilling'),
        Wallet,
        <>
          {row.status != null && item(t('logs:billingState'), t(`logs:${billingStatus(row.status)}`))}
          {item(t('logs:original'), formatMoney(row.original_amount_micro, locale))}
          {row.discount_micro > 0 &&
            item(t('logs:discount'), `-${formatMoney(row.discount_micro, locale)}`)}
          {(row.upstream_cost_known === true || row.upstream_cost_micro > 0) &&
            item(t('admin:statUpstreamCost'), formatMoney(row.upstream_cost_micro, locale))}
          {row.ratio_snapshot && (
            <InfoItem wide label={t('admin:logsRatioSnapshot')}>
              <code className="block break-all rounded-md bg-muted/50 px-2.5 py-2 font-mono text-xs font-normal">{row.ratio_snapshot}</code>
            </InfoItem>
          )}
        </>,
      )}
      <LogRequestDetails row={row} />
      <LogPerformanceDetails row={row} />
      <TokenBreakdown usage={row.usage} recorded={row.usage_details_recorded} />
      <LogBillingDetails row={{ ...row, pricing_snapshot: parseSnapshot(row.ratio_snapshot) }} status={row.status} />
      {canReadConversations && <ConversationArchiveSection mode="admin" requestId={row.request_id} />}
      <RefundInline row={row} />
    </DetailBody>
  )
}
