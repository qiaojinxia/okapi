import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Download, FileText, MessageSquareText, RotateCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page'
import { Tabs } from '@/components/ui/tabs'
import type { EntityKind, EntityOption } from '@/features/entity-search/EntitySearchInput'
import { DEFAULT_PAGE_SIZE, PAGE_SIZES, usePagination } from '@/hooks/use-pagination'
import { usePermission } from '@/hooks/use-auth'
import { maskEmails } from '@/lib/mask'
import { qk } from '@/lib/query-keys'
import { AdminConversationsTab } from './AdminConversationsTab'
import { FilterBar } from './FilterBar'
import { LogTable } from './LogTable'
import { RangePicker } from './RangePicker'
import { refreshStatNext, StatBar } from './StatBar'
import { logTimezone } from './log-time'
import { useAdminLogs } from './api'
import { exportCsv } from './export-csv'
import { fromSearch, invalidId, numericFilters, routeApi, toParams, toSearch, validRange } from './search'
import type { Draft } from './search'

/// 全站日志页（对齐 new-api 的日志页 + 统计条，数据源换成 CH raw）。
///
/// 版面三段：紧凑检索工具栏 → 窗口统计条 → 铺满剩余高度的明细表。
/// 明细行点开详情抽屉——请求 ID / 上游请求 ID / 节点 / 重试与切换计数
/// 是工单三件套，放主表列会把表撑到横向滚动，收进展开区各取所需。
export function AdminLogsPage() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const applied = fromSearch(search)
  const [form, setForm] = useState({ applied, draft: applied })
  const { draft } = form
  const keys = Object.keys(applied) as (keyof Draft)[]
  const pending = keys.some(k => applied[k] !== draft[k])
  const changeDraft = (draft: Draft) => setForm({ applied, draft })
  if (keys.some(k => form.applied[k] !== applied[k])) {
    const unchanged = keys.filter(k => form.applied[k] === applied[k] && draft[k] !== applied[k])
    const edits = Object.fromEntries(unchanged.map(k => [k, draft[k]]))
    setForm({ applied, draft: { ...applied, ...edits } })
  }
  const can = usePermission()
  const canLogs = can('billing.read')
  const canConversations = can('conversation.read')
  const view: 'logs' | 'conversations' = search.view === 'conversations'
    ? (canConversations || !canLogs ? 'conversations' : 'logs')
    : (!canLogs && canConversations ? 'conversations' : 'logs')
  const setView = (next: 'logs' | 'conversations') =>
    void navigate({ search: (prev) => ({ ...prev, view: next === 'conversations' ? 'conversations' : undefined }), replace: true })

  const pager = usePagination({ pageSizes: [...PAGE_SIZES, 200] })
  const logs = useAdminLogs(applied, pager, canLogs && view === 'logs')
  const rows = logs.isError || logs.isPlaceholderData ? [] : logs.data?.data ?? []
  const scope = logs.isError || logs.isPlaceholderData ? undefined : logs.data?.scope
  const known: Partial<Record<EntityKind, EntityOption[]>> = {
    user: rows.filter((row) => row.username).map((row) => ({ id: row.user_id, name: row.username })),
    channel: rows.filter((row) => row.channel_name && row.channel_id > 0).map((row) => ({ id: row.channel_id, name: maskEmails(row.channel_name), description: row.provider })),
    api_key: rows.filter((row) => row.key_name || row.key_prefix).map((row) => ({ id: row.api_key_id, name: row.key_name || t('flow:unnamed_api_key'), description: [row.username, row.key_prefix ? `${row.key_prefix}…` : undefined].filter(Boolean).join(' · ') })),
  }
  // 回填按已提交 ID 匹配；旧页占位数据和其他对象的名字不能套到新条件上。
  if (scope?.user && scope.user.id === search.user_id && scope.user.username != null) known.user?.push({ id: scope.user.id, name: scope.user.username || t('flow:unnamed_user') })
  if (scope?.channel && scope.channel.id === search.channel_id && scope.channel.name != null) known.channel?.push({ id: scope.channel.id, name: scope.channel.name || t('flow:unnamed_channel'), description: scope.channel.provider ?? undefined })
  if (scope?.api_key && scope.api_key.id === search.api_key_id && scope.api_key.name != null) known.api_key?.push({
    id: scope.api_key.id, name: scope.api_key.name || t('flow:unnamed_api_key'),
    description: [scope.api_key.username, scope.api_key.key_prefix ? `${scope.api_key.key_prefix}…` : undefined].filter(Boolean).join(' · '),
  })

  const commit = (next: Draft, submit = false) => {
    if (numericFilters.some(field => invalidId(next[field])) || ((next.from || next.to) && !validRange(next))) return
    const filters = toSearch(next)
    if (submit) changeDraft(fromSearch(filters))
    void navigate({ search: { ...filters, limit: search.limit } })
  }
  const applyPatch = (patch: Partial<Draft>) => commit({ ...applied, ...patch })

  return (
    <div className="list-page [--page-gap:8px]">
      <PageHeader
        title={t('admin:logsNav')}
        meta={view === 'logs' && <span className="text-xs" data-slot="admin-log-zone">{t('admin:logsLocalZone', { zone: logTimezone })}</span>}
        compact
        className="max-sm:flex-nowrap max-sm:gap-x-1 max-sm:[&_[data-slot=page-header-actions]]:shrink-0"
        action={
          view === 'logs' ? (
            <>
              <Button variant="outline" className="px-3 max-sm:size-11 max-sm:p-0" disabled={pending || rows.length === 0 || logs.isFetching} title={pending ? t('admin:logsDraftExport') : t('logs:exportPageHint', { n: rows.length })} onClick={() => exportCsv(rows)}>
                <Download className="size-4" /><span className="max-sm:sr-only">{t('logs:exportPage')}</span>
              </Button>
              <Button variant="outline" className="px-3 max-sm:size-11 max-sm:p-0" loading={logs.isFetching} onClick={() => {
                void logs.refetch()
                refreshStatNext()
                void client.invalidateQueries({ queryKey: qk.adminLogStat(toParams(applied, 0, DEFAULT_PAGE_SIZE)) })
              }}>
                {!logs.isFetching && <RotateCw className="size-4" />}<span className="max-sm:sr-only">{t('common:refresh')}</span>
              </Button>
            </>
          ) : undefined
        }
      />
      <Tabs
        id="admin-logs-tabs"
        variant="underline"
        ariaLabel={t('admin:logsNav')}
        active={view}
        onChange={(v) => setView(v as 'logs' | 'conversations')}
        items={[
          ...(canLogs || !canConversations ? [{ id: 'logs', label: t('admin:logsNav'), icon: FileText }] : []),
          ...(canConversations ? [{ id: 'conversations', label: t('admin:archiveTabLabel'), icon: MessageSquareText }] : []),
        ]}
      />
      {view === 'conversations' ? (
        <AdminConversationsTab />
      ) : (
        <>
          <FilterBar draft={draft} applied={applied} pending={pending} onChange={changeDraft} onApply={() => commit(draft, true)} onCommit={applyPatch} known={known}
            range={<RangePicker
              draft={applied}
              onPreset={hours => applyPatch({ hours, from: '', to: '' })}
              onApplyRange={(from, to) => applyPatch({ from, to })}
            />} />
          <StatBar applied={applied} />
          <LogTable applied={applied} pager={pager} q={logs} />
        </>
      )}
    </div>
  )
}
