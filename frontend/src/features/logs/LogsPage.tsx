import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InfiniteData } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { CircleHelp, Download, Ellipsis, FileText, MessageSquareText, RotateCw, Search } from 'lucide-react'
import { memo, useEffect, useId, useState } from 'react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { DateRangePicker } from '@/components/ui/date-range'
import type { DateRange } from '@/components/ui/date-range'
import { Input } from '@/components/ui/input'
import { Menu, MenuItem } from '@/components/ui/menu'
import { PageHeader } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { RowExpander } from '@/components/ui/row-expander'
import { Segmented } from '@/components/ui/segmented'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { Switch } from '@/components/ui/switch'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { Tooltip } from '@/components/ui/tooltip'
import { UsageScope } from '@/components/usage-scope'
import { PublicModelSearchInput } from '@/features/models/model-input'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useUsageScope } from '@/hooks/use-usage-scope'
import { PAGE_SIZES } from '@/hooks/use-pagination'
import { apiFetch } from '@/lib/api'
import { todayInTimezone } from '@/lib/calendar-range'
import { downloadCsv, microToUsd } from '@/lib/csv'
import { describeError } from '@/lib/i18n'
import { dateTimeFormat } from '@/lib/intl-cache'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { LogDetail, LogStatus } from './LogDetail'
import { LogSummary } from './LogSummary'
import { LogPerformance, LogStreamBadge } from './LogPerformance'
import { LogTokenUsage } from './LogTokenUsage'
import { PortalConversationsTab } from './PortalConversationsTab'
import { PortalKeyFilter } from './PortalKeyFilter'
import { fetchPortalArchivePolicy } from './conversation-api'
import { billingStatus, cacheRead, cacheWrite, logMoney, netAmount } from './types'
import type { LogRow, LogsResp, LogStats } from './types'

interface Filter {
  scope: 'key' | 'user'
  model: string
  errorsOnly: boolean
  keyId: string
  requestId: string
  range: DateRange | null
  timezone: string
}
const routeApi = getRouteApi('/portal/logs')
const validKey = (value: string) => value.trim() === '' || (/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0)
const validRequest = (value: string) => value.trim() === '' || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim())

function params(f: Filter, before: number | null = null, limit?: number): string {
  const p = new URLSearchParams({ scope: f.scope })
  if (limit !== undefined) p.set('limit', String(limit))
  if (f.model.trim()) p.set('model', f.model.trim())
  if (f.errorsOnly) p.set('errors_only', 'true')
  if (f.scope === 'user' && f.keyId) p.set('api_key_id', f.keyId)
  if (f.requestId.trim()) p.set('request_id', f.requestId.trim())
  if (f.range) {
    p.set('start_date', f.range.start)
    p.set('end_date', f.range.end)
    p.set('timezone', f.timezone)
  }
  if (before !== null) p.set('before', String(before))
  return p.toString()
}

export function LogsPage() {
  const { t } = useTranslation()
  const search = routeApi.useSearch(), navigate = routeApi.useNavigate()
  const usageScope = useUsageScope(search.scope, search.request_id !== undefined)
  const applied: Filter = {
    scope: usageScope.scope, model: search.model ?? '', errorsOnly: search.errors_only === true,
    keyId: usageScope.scope === 'user' && search.api_key_id ? String(search.api_key_id) : '',
    requestId: search.request_id ?? '',
    range: search.start_date && search.end_date ? { start: search.start_date, end: search.end_date } : null,
    timezone: search.timezone ?? 'UTC',
  }
  const [draft, setDraft] = useState<Filter>(applied)
  const [limit, setLimit] = useState(PAGE_SIZES[0])
  const narrow = useMediaQuery('(width < 40rem)')
  const [moreOpen, setMoreOpen] = useState(false)
  const lookupChanged = draft.keyId !== applied.keyId || draft.requestId !== applied.requestId
  const lookupId = useId()
  const lookupCount = Number(!!applied.keyId) + Number(!!applied.requestId)
  const appliedKey = JSON.stringify(applied)
  useEffect(() => { setDraft(JSON.parse(appliedKey) as Filter) }, [appliedKey])
  const valid = validKey(draft.keyId) && validRequest(draft.requestId)
  const commit = (next: Filter) => {
    if (!validKey(next.keyId) || !validRequest(next.requestId)) return
    const leavingLookup = !!applied.requestId && !next.requestId.trim() && !next.keyId && next.scope === applied.scope
    if (!applied.requestId && !next.requestId.trim()) usageScope.setScope(next.scope)
    setDraft(next)
    void navigate({ search: {
      scope: leavingLookup ? usageScope.preferredScope ?? undefined : next.scope, model: next.model.trim() || undefined, errors_only: next.errorsOnly ? true : undefined,
      api_key_id: next.scope === 'user' && next.keyId ? Number(next.keyId) : undefined,
      request_id: next.requestId.trim() || undefined,
      start_date: next.range?.start, end_date: next.range?.end, timezone: next.range ? next.timezone : undefined,
    } })
  }
  const view: 'logs' | 'conversations' = search.view === 'conversations' ? 'conversations' : 'logs'
  const setView = (next: 'logs' | 'conversations') =>
    void navigate({ search: (prev) => ({ ...prev, view: next === 'conversations' ? 'conversations' : undefined }), replace: true })
  const hasFilters = Boolean(applied.model || applied.errorsOnly || applied.requestId || applied.keyId || applied.range)
  const resetFilters = () => commit({ ...applied, model: '', errorsOnly: false, requestId: '', keyId: '', range: null })
  if (usageScope.lookupError) return <ErrorState message={describeError(usageScope.lookupError)} onRetry={() => void usageScope.retryLookup()} />
  return <LogList filter={applied} ready={usageScope.ready} limit={limit} onLimit={setLimit} view={view} onView={setView} onResetFilters={hasFilters ? resetFilters : undefined} filters={
    <section aria-label={t('logs:filters')} data-slot="log-filters" className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 sm:gap-x-3">
      {usageScope.forceKey ? <span className="min-w-0 text-sm text-muted-foreground [overflow-wrap:anywhere]">{t('portal:scopeKey')} · {usageScope.keyLabel}</span>
        : <UsageScope {...usageScope} scope={applied.scope} onChange={(scope) => commit({ ...applied, scope, keyId: '' })} />}
      {narrow && <button type="button" aria-controls={lookupId} aria-expanded={moreOpen}
        onClick={() => setMoreOpen(open => !open)} className="disclosure-trigger disclosure-inline ms-auto shrink-0 text-muted-foreground">
        {t('logs:moreFilters')}
        {lookupCount > 0 && <span className="text-primary-ink tabular-nums">{lookupCount}</span>}
        {lookupChanged && !moreOpen && <span className="text-warning-ink">{t('logs:pendingLookup')}</span>}
      </button>}
      <PublicModelSearchInput className="w-full sm:w-64" inputClassName="h-11 md:h-9" aria-label={t('pricing:model')}
        value={draft.model} placeholder={t('portal:logsModelHint')} onChange={(model) => setDraft({ ...draft, model })}
        onChoose={(model) => commit({ ...draft, model })} onSubmit={() => commit(draft)} />
      <div id={lookupId} className={cn('w-full flex-col gap-2 sm:contents', moreOpen ? 'flex' : 'max-sm:hidden')}>
        {applied.scope === 'user' && <PortalKeyFilter className="w-full sm:w-56" value={draft.keyId} onChange={(keyId) => setDraft({ ...draft, keyId })} onChoose={(keyId) => commit({ ...draft, keyId })} onSubmit={() => commit(draft)} />}
        <Input className="h-11 w-full min-w-0 font-mono sm:w-64 md:h-9 lg:w-80" aria-label={t('logs:requestId')} placeholder={t('logs:requestFilterHint')} value={draft.requestId}
          maxLength={36} aria-invalid={!validRequest(draft.requestId)} aria-describedby={!valid ? 'log-lookup-error' : undefined} onChange={(e) => setDraft({ ...draft, requestId: e.target.value })}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) commit(draft) }} />
      </div>
      <section aria-label={t('charts:period')} className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
        <DateRangePicker
          today={todayInTimezone(applied.timezone)}
          value={applied.range}
          onApply={(range) => commit({ ...draft, range })}
          onClear={() => commit({ ...applied, range: null })}
        />
        {applied.range && <Button size="sm" variant="ghost" onClick={() => commit({ ...applied, range: null })}>{t('portal:logsClearDates')}</Button>}
      </section>
      <Switch className="max-sm:min-h-11 max-sm:items-center max-sm:gap-2" checked={draft.errorsOnly} onChange={(errorsOnly) => commit({ ...draft, errorsOnly })} label={t('logs:errorsOnly')} />
      <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
        {lookupCount > 0 && (!narrow || moreOpen) && <Button size="sm" variant="ghost" onClick={() => commit({ ...applied, requestId: '', keyId: '' })}>{t('logs:clearLookup')}</Button>}
        <Button className="h-11 px-3.5 max-[360px]:size-11 max-[360px]:px-0 md:h-9" disabled={!valid} onClick={() => commit(draft)}><Search aria-hidden className="size-4" /><span className="max-[360px]:sr-only">{t('common:search')}</span></Button>
      </div>
      {narrow && !moreOpen && lookupCount > 0 && <div className="flex w-full min-w-0 flex-wrap items-center gap-2 text-xs">
        {applied.keyId && <span>{t('logs:keyFilter')} #{applied.keyId}</span>}
        {applied.requestId && <span className="min-w-0 break-all">{t('logs:requestId')} {applied.requestId}</span>}
        <Button size="sm" variant="ghost" className="ms-auto h-11" onClick={() => commit({ ...applied, requestId: '', keyId: '' })}>{t('logs:clearLookup')}</Button>
      </div>}
      {!valid && <p id="log-lookup-error" role="alert" className="basis-full text-xs text-destructive-ink">{t('logs:invalidLookup')}</p>}
    </section>
  } />
}

function LogList({ filter, ready, limit, onLimit, view, onView, onResetFilters, filters }: { filter: Filter; ready: boolean; limit: number; onLimit: (limit: number) => void; view: 'logs' | 'conversations'; onView: (next: 'logs' | 'conversations') => void; onResetFilters?: () => void; filters: ReactNode }) {
  const { t, i18n } = useTranslation(), locale = i18n.language
  const client = useQueryClient()
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<number | null>(null)
  const detailId = useId(), filterKey = params(filter)
  // 换筛选 / 每页条数：页码和选中行回到起点。在渲染期调整而不是给整个列表换 key 重挂——
  // 重挂会连筛选框一起拆掉（刚按回车的输入框丢焦点），表格也要先闪一遍骨架。
  const resetKey = `${filterKey}:${limit}`
  const [seenReset, setSeenReset] = useState(resetKey)
  if (seenReset !== resetKey) {
    setSeenReset(resetKey)
    setPage(0)
    setSelected(null)
  }
  const archivePolicy = useQuery({
    queryKey: qk.portalConversationPolicy,
    queryFn: fetchPortalArchivePolicy,
    enabled: ready,
    staleTime: 60_000,
    retry: false,
  })
  const allowUserConversations = archivePolicy.data?.allow_user_view === true
  const queryKey = qk.logsPaged(params(filter, null, limit))
  const q = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => apiFetch<LogsResp>(`/api/me/logs?${params(filter, pageParam, limit)}`),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.data.length < limit ? undefined : last.next_before,
    enabled: ready, retry: false,
  })
  const stats = useQuery({
    queryKey: qk.logsStat(filterKey),
    queryFn: () => apiFetch<LogStats>(`/api/me/logs/stat?${filterKey}`),
    enabled: ready, retry: false, staleTime: 30_000,
  })
  const current = q.data?.pages[page]
  const rows = current?.data ?? []
  const next = q.data?.pages[page + 1]
  const hasMore = next ? next.data.length > 0 : rows.length >= limit && current?.next_before != null
  const changePage = async (offset: number) => {
    if (q.isFetching) return
    const target = Math.floor(offset / limit)
    if (target < 0 || target > page + 1) return
    if (!q.data?.pages[target]) {
      if (!q.hasNextPage) return
      const result = await q.fetchNextPage({ cancelRefetch: false })
      if (result.isError || !result.data?.pages[target]?.data.length) return
    }
    setSelected(null)
    setPage(target)
  }
  const refresh = () => {
    setPage(0)
    setSelected(null)
    // Start a fresh cursor chain, rather than reloading every previously visited page.
    client.setQueryData<InfiniteData<LogsResp>>(queryKey, (old) => old ? { pages: old.pages.slice(0, 1), pageParams: old.pageParams.slice(0, 1) } : old)
    void q.refetch()
    void stats.refetch()
  }
  const narrow = useMediaQuery('(width < 40rem)')
  const showKey = filter.scope === 'user'
  return <div className="list-page [--page-gap:8px]">
    <PageHeader title={t('logs:title')} description={view === 'logs' ? t('portal:logsDesc') : undefined} compact className={cn('max-sm:[&_p]:hidden [&_p]:text-xs [&_p]:leading-5',
      !allowUserConversations && 'max-sm:flex-nowrap max-sm:gap-x-1 max-sm:[&_[data-slot=page-header-actions]]:shrink-0')}
      meta={view === 'logs' && <span data-slot="log-window" className="text-xs">{!filter.range && <>{t(filter.requestId.trim() ? 'logs:allDatesShort' : 'logs:recentDaysShort')} · </>}{t('logs:displayTimezone', { timezone: filter.timezone })}</span>}
      action={<>
          {allowUserConversations && (
            <Segmented
              size="sm"
              ariaLabel={t('logs:title')}
              value={view}
              onChange={(v) => onView(v as 'logs' | 'conversations')}
              options={[
                { value: 'logs', label: t('logs:title'), icon: FileText },
                { value: 'conversations', label: t('logs:conversationTitle'), icon: MessageSquareText },
              ]}
            />
          )}
          {view === 'logs' && (narrow ? (
            <Menu strategy="fixed" trigger={
              <Button variant="ghost" size="icon" className="size-11" aria-label={t('common:moreActions')}><Ellipsis aria-hidden className="size-5" /></Button>
            }>
              <MenuItem icon={RotateCw} disabled={!ready || q.isFetching || stats.isFetching} onSelect={refresh}>{t('common:refresh')}</MenuItem>
              <MenuItem icon={Download} disabled={!rows.length || q.isFetching} onSelect={() => exportCsv(rows, showKey)}>{t('logs:exportPage')}</MenuItem>
            </Menu>
          ) : (
            <>
              <Button variant="outline" className="px-3" disabled={!rows.length || q.isFetching} onClick={() => exportCsv(rows, showKey)} title={t('logs:exportPageHint', { n: rows.length })}>
                <Download className="size-4" />{t('logs:exportPage')}
              </Button>
              <Button variant="outline" className="px-3" disabled={!ready || q.isFetching} loading={q.isRefetching || stats.isRefetching} onClick={refresh}>
                {!q.isRefetching && <RotateCw className="size-4" />}{t('common:refresh')}
              </Button>
            </>
          ))}
    </>} />
    {allowUserConversations && view === 'conversations' ? (
      <PortalConversationsTab scope={filter.scope} keyId={filter.keyId} />
    ) : (
      <>
    {filters}
    <LogSummary layout="strip" data={stats.data} loading={stats.isPending} error={stats.isError} onRetry={() => void stats.refetch()} />
    {q.isError && current && <Alert tone="destructive" action={<Button size="sm" variant="outline" onClick={() => q.isFetchNextPageError ? void changePage((page + 1) * limit) : refresh()}>{t('common:retry')}</Button>}>{describeError(q.error)}</Alert>}
      {q.isError && !current ? <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} /> : q.isPending ? <TableSkeleton dense rows={8} cols={showKey ? 8 : 7} /> : !rows.length ? <EmptyState
        hint={onResetFilters ? t('logs:filteredEmptyHint') : t('portal:emptyUsageHint')}
        action={onResetFilters ? <Button size="sm" variant="outline" onClick={onResetFilters}>{t('common:clearFilters')}</Button> : undefined}
      /> :
        <Table dense stickyHeader scrollResetKey={`${filterKey}:${page}:${limit}`} aria-label={t('logs:title')}
          wrapperClassName="max-sm:@container">
          <THead><Tr>
            <Th className="w-6" />
            {narrow ? <>
              <Th className="px-1">{t('pricing:model')} · {t('logs:time')}</Th>
              <Th numeric className="px-1">{t('logs:netSpend')}<span className="sr-only"> · {t('logs:billingState')}</span></Th>
            </> : <><Th>{t('logs:time')}</Th><Th>{t('logs:billingState')}</Th></>}
            {showKey && <Th>{t('portal:keys')}</Th>}
            <Th>{t(narrow ? 'logs:responseMode' : 'pricing:model')}</Th><Th className="w-px py-0">
              <Tooltip openOnClick content={t('logs:tokenUsageHint')}>
                <button type="button" aria-label={t('logs:tokenUsageHelp')} className="inline-flex min-h-9 cursor-help items-center gap-1.5 rounded align-middle hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                  {t('logs:tokenUsage')}<CircleHelp aria-hidden className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </Th>{!narrow && <Th numeric>{t('logs:netSpend')}</Th>}<Th numeric>{t('logs:performance')}</Th>
          </Tr></THead>
          <TBody>{rows.map((row) => <PortalLogRow key={row.id} row={row} selected={selected === row.id} showKey={showKey} narrow={narrow} timezone={filter.timezone} detailId={detailId} onSelect={setSelected} />)}</TBody>
        </Table>}
    <Pagination limit={limit} offset={page * limit} hasMore={hasMore} pageSizes={PAGE_SIZES} onLimit={onLimit}
      disabled={!ready || q.isFetching} onOffset={(offset) => void changePage(offset)}
      summary={<span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>{t('common:pageN', { page: page + 1 })}</span>
        {q.isPending || stats.isPending ? <span role="status">{t('common:loading')}</span> : <span>{t(stats.data?.records != null ? 'logs:pageRangeTotal' : 'logs:pageRange', { from: (rows.length ? page * limit + 1 : 0).toLocaleString(locale), to: (rows.length ? page * limit + rows.length : 0).toLocaleString(locale), total: stats.data?.records?.toLocaleString(locale) })}</span>}
      </span>} />
    <LogDetail row={rows.find((row) => row.id === selected) ?? null} onClose={() => setSelected(null)} id={detailId} timezone={filter.timezone} />
      </>
    )}
  </div>
}

function exportCsv(rows: LogRow[], withKey: boolean) {
  downloadCsv('okapi-usage-page',
    ['time', 'billing_status', ...(withKey ? ['key', 'key_id'] : []), 'model', 'requested_model', 'endpoint', 'stream',
      'prompt_tokens', 'cached_tokens', 'cache_read_reported', 'cache_write_tokens', 'cache_write_reported', 'completion_tokens', 'reasoning_tokens',
      'cache_write_5m_tokens', 'cache_write_1h_tokens', 'audio_prompt_tokens', 'image_prompt_tokens', 'audio_completion_tokens', 'image_completion_tokens',
      'cache_read_audio_tokens', 'cache_read_image_tokens', 'cache_write_audio_tokens', 'cache_write_image_tokens',
      'prompt_source', 'completion_source', 'upstream_prompt_tokens', 'upstream_completion_tokens', 'service_tier',
      'net_amount_usd', 'charged_amount_usd', 'original_usd', 'discount_usd', 'refunded_amount_usd', 'latency_ms', 'ttft_ms', 'error_code', 'request_id'],
    rows.map((row) => [row.created_at, billingStatus(row.status), ...(withKey ? [row.key_name, row.api_key_id] : []), row.model, row.requested_model, row.endpoint, row.is_stream,
      row.usage.prompt_tokens, cacheRead(row), row.usage.cache_read_reported, cacheWrite(row), row.usage.cache_write_reported, row.usage.completion_tokens, row.usage.reasoning_tokens,
      row.usage.cache_write_5m_tokens, row.usage.cache_write_1h_tokens, row.usage.audio_prompt_tokens, row.usage.image_prompt_tokens, row.usage.audio_completion_tokens, row.usage.image_completion_tokens,
      row.usage.cache_read_modalities?.audio_tokens, row.usage.cache_read_modalities?.image_tokens, row.usage.cache_write_modalities?.audio_tokens, row.usage.cache_write_modalities?.image_tokens,
      row.usage.prompt_source, row.usage.completion_source, row.usage.upstream_usage?.prompt_tokens, row.usage.upstream_usage?.completion_tokens, row.pricing_snapshot?.service_tier,
      microToUsd(netAmount(row)), microToUsd(row.amount_micro), microToUsd(row.original_amount_micro), microToUsd(row.discount_micro), microToUsd(row.status === 30 ? row.amount_micro : 0),
      row.latency_ms, row.is_stream ? row.ttft_ms : null, row.error_code, row.request_id]))
}

/// 一行用量日志：选中另一行、筛选框敲字时，内容没变的行跳过渲染。
const PortalLogRow = memo(function PortalLogRow({ row, selected, showKey, narrow, timezone, detailId, onSelect }: { row: LogRow; selected: boolean; showKey: boolean; narrow: boolean; timezone: string; detailId: string; onSelect: (id: number) => void }) {
  const { i18n } = useTranslation(), locale = i18n.language
  const date = new Date(row.created_at)
  const time = <time dateTime={row.created_at} className="whitespace-nowrap text-muted-foreground tabular-nums max-sm:text-xs"
    title={dateTimeFormat(locale, { timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).format(date)}>
    {dateTimeFormat(locale, { timeZone: timezone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(date)}
  </time>
  const model = <span className="max-w-full truncate font-mono text-xs font-medium text-foreground" title={row.model}>{row.model}</span>
  const amount = logMoney(netAmount(row), locale)
  return <Tr className="cursor-pointer" selected={selected} onClick={() => onSelect(row.id)}>
    <Td className="px-1"><RowExpander open={selected} name={row.request_id} controls={detailId} onToggle={() => onSelect(row.id)} /></Td>
    {narrow ? <>
      <Td className="px-1 py-1">
        <div className="flex w-[calc(100cqw-10.75rem)] max-w-64 flex-col items-start gap-0.5 leading-4">{model}{time}</div>
      </Td>
      <Td numeric className="px-1 py-1">
        <div className="flex min-w-24 flex-col items-end">
          <span className="font-semibold">{amount}</span>
          <LogStatus row={row} />
        </div>
      </Td>
    </> : <><Td>{time}</Td><Td><LogStatus row={row} /></Td></>}
    {showKey && <Td className="max-w-28 truncate" title={row.key_name || undefined}>{row.key_name || (row.api_key_id !== null ? `#${row.api_key_id}` : '—')}</Td>}
    <Td className="max-w-56 py-1">
      <div className="flex min-w-0 flex-col items-start gap-0.5 leading-4">
        {!narrow && model}
        <LogStreamBadge stream={row.is_stream} />
      </div>
    </Td>
    <Td className="py-1"><LogTokenUsage row={row} /></Td>
    {!narrow && <Td numeric className="font-medium">{amount}</Td>}
    <Td numeric className="py-1"><LogPerformance row={row} /></Td>
  </Tr>
})
