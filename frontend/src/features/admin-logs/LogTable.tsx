import { memo, useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Drawer } from '@/components/ui/drawer'
import { formatClientLabel } from '@/features/channels/AllowedClientsEditor'
import { LogTokenUsage } from '@/features/logs/LogTokenUsage'
import { LogPerformance, LogStreamBadge } from '@/features/logs/LogPerformance'
import { logMoney } from '@/features/logs/types'
import { Pagination } from '@/components/ui/pagination'
import { RowExpander } from '@/components/ui/row-expander'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import type { Pager } from '@/hooks/use-pagination'
import { describeError } from '@/lib/i18n'
import { useMediaQuery } from '@/hooks/use-media-query'
import { logTime } from './log-time'
import { maskEmails } from '@/lib/mask'
import { RowDetail } from './RowDetail'
import { useAdminLogs } from './api'
import type { LogRow as AdminLogRowData } from './types'
import { toParams } from './search'
import type { Draft } from './search'

export function LogTable({ applied, pager, q }: { applied: Draft; pager: Pager; q: ReturnType<typeof useAdminLogs> }) {
  const { t, i18n } = useTranslation()
  const compact = useMediaQuery('(width < 48rem)')
  const [expanded, setExpanded] = useState<string | null>(null)
  const detailId = useId()
  const params = toParams(applied, pager.offset, pager.limit)
  useEffect(() => { setExpanded(null) }, [params])
  // 稳定的切换回调：行组件 memo 后，展开一行 / 筛选框敲字时其余行都不重渲染
  const toggle = useCallback((id: string) => setExpanded((current) => current === id ? null : id), [])

  if (q.isError) {
    return <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
  }
  if (q.isPending) {
    return <TableSkeleton dense rows={10} cols={10} />
  }
  const rows = q.data.data
  return (
    <div className="list-page-section">
      {rows.length === 0 ? (
        <EmptyState hint={t('admin:logsEmptyHint')} />
      ) : compact ? (
        <Table dense aria-label={t('admin:logsNav')} scrollResetKey={params} className="table-fixed">
          <TBody>{rows.map(row => (
            <Tr key={row.request_id} className="cursor-pointer" selected={expanded === row.request_id} aria-expanded={expanded === row.request_id} onClick={() => toggle(row.request_id)}>
              <Td className="px-2 py-2">
                <div className="flex items-center gap-1.5">
                  <RowExpander open={expanded === row.request_id} name={row.request_id} controls={detailId} onToggle={() => toggle(row.request_id)} />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <Badge dot variant={row.is_error ? 'destructive' : 'success'}>{t(row.is_error ? 'logs:failed' : 'logs:ok')}</Badge>
                      <span className="min-w-20 flex-1 truncate font-mono text-xs font-medium" title={row.model}>{row.model}</span>
                      <span className="font-semibold tabular-nums [overflow-wrap:anywhere]">{logMoney(row.amount_micro, i18n.language)}</span>
                    </div>
                    {row.error_code && <div className="truncate font-mono text-xs text-destructive-ink" title={row.error_code}>{row.error_code}</div>}
                    <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                      <span className="tabular-nums" title={logTime(row.ts, i18n.language, true)}>{logTime(row.ts, i18n.language)}</span>
                      <span className="min-w-0 truncate" title={row.username}>{row.username || `#${row.user_id}`}</span>
                      <span className="min-w-0 truncate">{row.channel_name ? maskEmails(row.channel_name) : row.channel_id > 0 ? `#${row.channel_id}` : t('admin:dashboardUnassignedChannel')}</span>
                    </div>
                  </div>
                </div>
              </Td>
            </Tr>
          ))}</TBody>
        </Table>
      ) : (
        <Table dense stickyHeader aria-label={t('admin:logsNav')} scrollResetKey={params} className="min-w-[79rem] table-fixed [&_td:not(:first-child)]:px-2.5 [&_th:not(:first-child)]:px-2.5" wrapperClassName="[container-type:inline-size]">
          <colgroup>
            <col className="w-6" /><col className="w-28" /><col className="w-26" /><col className="w-30" />
            {/* Model (+ stream mode) takes remaining width; generous gutters keep numeric & client columns crisp. */}
            <col /><col className="w-24" /><col className="w-59" /><col className="w-27" /><col className="w-54" /><col className="w-29" />
          </colgroup>
          <THead>
            <Tr>
              <Th className="w-6" />
              <Th>{t('logs:time')}</Th>
              <Th>{t('common:status')}</Th>
              <Th>{t('admin:logsUser')}</Th>
              <Th>{t('pricing:model')}</Th>
              <Th>{t('admin:logsChannel')}</Th>
              <Th>{t('logs:tokenUsage')}</Th>
              <Th numeric>{t('common:amount')}</Th>
              <Th numeric>{t('logs:performance')}</Th>
              <Th>{t('admin:logsClient')}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((r) => <AdminLogRow key={r.request_id} row={r} open={expanded === r.request_id} detailId={detailId} onToggle={toggle} />)}
          </TBody>
        </Table>
      )}
      {/* CH 明细无 total 计数，按“整页 = 可能有下一页”翻。 */}
      <Pagination {...pager} hasMore={rows.length >= pager.limit} disabled={q.isFetching}
        summary={<span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1"><span>{t('common:pageN', { page: Math.floor(pager.offset / pager.limit) + 1 })}</span><span>{t('logs:pageRange', { from: rows.length ? pager.offset + 1 : 0, to: rows.length ? pager.offset + rows.length : 0 })}</span></span>} />
      <Drawer open={rows.some((row) => row.request_id === expanded)} onClose={() => setExpanded(null)} title={t('logs:detailTitle')} description={t('logs:detailHint')} size="lg">
        <div id={detailId}>{rows.filter((row) => row.request_id === expanded).map((row) => <RowDetail key={row.request_id} row={row} />)}</div>
      </Drawer>
    </div>
  )
}

const AdminLogRow = memo(function AdminLogRow({ row: r, open, detailId, onToggle }: { row: AdminLogRowData; open: boolean; detailId: string; onToggle: (id: string) => void }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  return (
    <Tr
      className="cursor-pointer"
      selected={open}
      aria-expanded={open}
      onClick={() => onToggle(r.request_id)}
    >
      <Td className="px-1 text-muted-foreground">
        <RowExpander open={open} name={r.request_id} controls={detailId} onToggle={() => onToggle(r.request_id)} />
      </Td>
      <Td className="whitespace-nowrap tabular-nums text-muted-foreground" title={logTime(r.ts, locale, true)}>{logTime(r.ts, locale)}</Td>
      <Td className="py-1">
        <div className="flex min-w-0 flex-col items-start leading-tight">
          <Badge dot variant={r.is_error ? 'destructive' : 'success'} className={r.error_code ? 'min-h-5 py-0' : undefined}>
            {t(r.is_error ? 'logs:failed' : 'logs:ok')}
          </Badge>
          {r.error_code && <span className="max-w-full truncate font-mono text-[11px] leading-[14px] text-muted-foreground" title={r.error_code}>{r.error_code}</span>}
        </div>
      </Td>
      <Td className="truncate text-xs" title={r.username || undefined}>
        {r.username || `ID ${r.user_id}`}
      </Td>
      <Td className="py-1" title={r.model}>
        <div className="flex min-w-0 flex-col items-start gap-0.5 leading-4">
          <span className="max-w-full truncate font-mono text-xs font-medium text-foreground">{r.model}</span>
          <LogStreamBadge stream={r.is_stream} />
        </div>
      </Td>
      <Td className="truncate text-xs text-muted-foreground" title={r.channel_name ? maskEmails(r.channel_name) : undefined}>
        {r.channel_name ? maskEmails(r.channel_name) : (r.channel_id > 0 ? `ID ${r.channel_id}` : t('admin:dashboardUnassignedChannel'))}
      </Td>
      <Td className="py-1"><LogTokenUsage row={r} compact /></Td>
      <Td numeric className="whitespace-nowrap font-medium">{logMoney(r.amount_micro, locale)}</Td>
      <Td numeric className="py-1"><LogPerformance row={r} compact /></Td>
      <Td className="py-1 text-xs" title={r.client_type || undefined}>
        {r.client_type ? (
          <span
            data-slot="log-client-badge"
            className="inline-flex h-5 max-w-full items-center rounded-md border border-border/75 bg-muted/55 px-1.5 text-[11px] font-medium text-foreground/85"
          >
            <span className="truncate">{formatClientLabel(r.client_type)}</span>
          </span>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </Td>
    </Tr>
  )
})
