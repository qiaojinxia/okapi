import { useMutation, useQueryClient } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { ListState } from '@/components/ui/list-state'
import { PageHeader, Toolbar } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { SearchInput } from '@/components/ui/search-input'
import { EmptyState } from '@/components/ui/state'
import { TBody, THead, Table, Th, Tr } from '@/components/ui/table'
import { toast } from '@/components/ui/toast'
import { useEntityUsage } from '@/components/usage-cell'
import { UserSearchInput, validUserFilter } from '@/features/users/UserSearchInput'
import { usePermission } from '@/hooks/use-auth'
import { useDraft } from '@/hooks/use-draft'
import { useMediaQuery } from '@/hooks/use-media-query'
import { pagedPath, usePagedQuery, withFilters } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { qk } from '@/lib/query-keys'
import { posInt, text } from '@/lib/search-params'
import { type AdminKeyRow, AdminKeyTableRow } from './AdminKeyTableRow'

const routeApi = getRouteApi('/admin/keys')

interface FilterBarProps {
  query: string
  uid: number | null
  knownUsers: { id: number; username: string }[]
  currentScope: string
  isPlaceholderOrLoading: boolean
  isFetching: boolean
  onApply: (next: { q?: string; user_id?: number }) => void
  onClearQuery: () => void
  onClearAll: () => void
  onPendingChange: (pending: boolean) => void
}

/// 隔离筛选草稿状态，键入时不触发下方密钥列表重渲染（仅在 pending 布尔值翻转时同步一次）。
function AdminKeysFilterBar({
  query,
  uid,
  knownUsers,
  currentScope,
  isPlaceholderOrLoading,
  isFetching,
  onApply,
  onClearQuery,
  onClearAll,
  onPendingChange,
}: FilterBarProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useDraft(query)
  const [userIdDraft, setUserIdDraft] = useDraft(uid === null ? '' : String(uid))
  const [filterError, setFilterError] = useState(false)
  const pending = draft.trim() !== query || userIdDraft.trim() !== (uid === null ? '' : String(uid))
  const invalidUser = filterError && !validUserFilter(userIdDraft)

  useEffect(() => {
    onPendingChange(pending)
  }, [pending, onPendingChange])

  const discard = () => {
    setDraft(query)
    setUserIdDraft(uid === null ? '' : String(uid))
    setFilterError(false)
  }

  const applySearch = () => {
    if (!validUserFilter(userIdDraft)) {
      setFilterError(true)
      return
    }
    setFilterError(false)
    onApply({ q: text(draft), user_id: posInt(userIdDraft) })
  }

  const clearFilters = () => {
    setDraft('')
    setUserIdDraft('')
    setFilterError(false)
    onClearAll()
  }

  return (
    <Toolbar
      selection={isFetching ? <span role="status" className="text-xs text-muted-foreground">{t('common:loading')}</span> : undefined}
      filters={
        <form
          className="grid w-full min-w-0 items-start gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,20rem)_minmax(0,20rem)_auto]"
          onSubmit={(event) => {
            event.preventDefault()
            applySearch()
          }}
        >
          <SearchInput
            id="kq"
            className="w-full"
            aria-label={t('admin:keySearch')}
            value={draft}
            appliedValue={query}
            placeholder={t('admin:keySearchHint')}
            onChange={setDraft}
            onSubmit={applySearch}
            onClear={onClearQuery}
          />
          <div className="flex min-w-0 flex-col gap-1">
            <UserSearchInput
              id="kuid"
              aria-label={t('admin:userFilterLabel')}
              value={userIdDraft}
              knownUsers={knownUsers}
              onChange={(value) => {
                setUserIdDraft(value)
                setFilterError(false)
              }}
              onSubmit={applySearch}
              aria-invalid={invalidUser || undefined}
              aria-describedby={invalidUser ? 'kuid-error' : undefined}
            />
            {invalidUser && (
              <p id="kuid-error" role="alert" className="text-xs text-destructive-ink">
                {t('admin:userFilterInvalid')}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" variant="outline">{t('common:search')}</Button>
            {(query !== '' || uid !== null || draft !== '' || userIdDraft !== '') && (
              <Button size="sm" variant="ghost" onClick={clearFilters}>{t('common:clearFilters')}</Button>
            )}
          </div>
          {pending && (
            <div data-slot="key-filter-pending" role="status" className="col-span-full flex flex-wrap items-center gap-x-2 text-xs text-warning-ink">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {isPlaceholderOrLoading ? t('admin:keyFilterDraft') : t('admin:keyFilterPending', { scope: currentScope })}
              </span>
              <Button type="button" variant="link" size="sm" className="px-0" onClick={discard}>
                {t('admin:logsDraftReset')}
              </Button>
            </div>
          )}
        </form>
      }
    />
  )
}

/// 令牌管理面：跨用户排查与处置（停用/删除）。
/// 与门户自助页的区别是可跨用户检索——排查滥用时按用户名/令牌名定位；
/// 每行给"看它的日志"直达（滥用排查的下一步永远是看它调了什么）。
export function AdminKeysPage() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const can = usePermission()
  const canManage = can('user.manage')
  const canReadLogs = can('billing.read')
  const showActions = canManage || canReadLogs
  const queryClient = useQueryClient()
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const query = search.q ?? ''
  const uid = search.user_id ?? null
  const [pending, setPending] = useState(false)
  const compact = useMediaQuery('(width < 48rem)')
  const { confirm, dialog } = useConfirm()

  const { query: keys, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminKeysPage(uid, query, page),
    queryFn: (page) => apiFetch<Paged<AdminKeyRow>>(pagedPath('/admin/keys', page, { q: query, user_id: uid })),
  })

  const switchingOwner = keys.isPlaceholderData && uid !== null && rows.some((row) => row.user_id !== uid)
  const owner = rows.find((row) => row.user_id === uid)?.username
  const currentScope = [
    uid !== null && t('admin:keyFilterOwner', { name: owner ? `${owner} #${uid}` : `#${uid}` }),
    query && t('admin:keyFilterQuery', { query }),
  ].filter(Boolean).join(' · ') || t('admin:keyFilterAll')

  const invalidate = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: qk.adminKeysAll }),
    [queryClient],
  )

  const handleApply = useCallback((next: { q?: string; user_id?: number }) => {
    void navigate({ search: withFilters(next), resetScroll: false })
  }, [navigate])

  const handleClearQuery = useCallback(() => {
    if (query !== '') void navigate({ search: withFilters({ q: undefined, user_id: uid ?? undefined }) })
  }, [navigate, query, uid])

  const clearFilters = useCallback(() => {
    void navigate({ search: withFilters({ q: undefined, user_id: undefined }), resetScroll: false })
  }, [navigate])

  const setStatus = useMutation({
    mutationFn: (arg: { id: number; status: number }) =>
      apiFetch(`/admin/keys/${arg.id}`, { method: 'PATCH', body: { status: arg.status } }),
    onSuccess: () => {
      toast.success(t('common:saved'))
      invalidate()
    },
  })

  const remove = useMutation({
    mutationFn: (id: number) => apiFetch(`/admin/keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success(t('common:deleted'))
      invalidate()
    },
  })

  const keyIds = useMemo(() => rows.map((k) => k.id), [rows])
  const knownUsers = useMemo(
    () => rows.map((key) => ({ id: key.user_id, username: key.username })),
    [rows],
  )
  // 行内近期用量：`used_micro` 是这把 key 一生的累计，答不了"最近还在用吗"
  const usage = useEntityUsage('api_key', keyIds)
  const rowDisabled = pending || setStatus.isPending || remove.isPending || keys.isFetching || keys.isPlaceholderData

  const handleToggle = useCallback((k: AdminKeyRow) => {
    setStatus.mutate({ id: k.id, status: k.status === 1 ? 2 : 1 })
  }, [setStatus])

  const handleDelete = useCallback((k: AdminKeyRow) => {
    confirm({
      title: t('common:confirmDeleteTitle', { name: compact ? `${k.name || k.key_prefix} #${k.id}` : k.key_prefix }),
      description: t('common:confirmKeyDelete'),
      onConfirm: () => remove.mutate(k.id),
    })
  }, [compact, confirm, remove, t])

  return (
    <div className="list-page">
      <PageHeader compact
        title={t('admin:keysNav')}
        description={t('admin:keysDesc')}
        meta={keys.data && !keys.isPlaceholderData && t('common:totalCount', { n: keys.data.total })}
      />
      <AdminKeysFilterBar
        query={query}
        uid={uid}
        knownUsers={knownUsers}
        currentScope={currentScope}
        isPlaceholderOrLoading={keys.isPlaceholderData || !keys.isSuccess}
        isFetching={keys.isFetching}
        onApply={handleApply}
        onClearQuery={handleClearQuery}
        onClearAll={clearFilters}
        onPendingChange={setPending}
      />

      {dialog}
      <ListState
        query={switchingOwner ? { isPending: true, isError: false, error: null, refetch: keys.refetch } : keys}
        skeleton={{ rows: 8, cols: 10 }}
        empty={
          <EmptyState
            title={query !== '' || uid !== null ? t('common:noResults') : undefined}
            hint={query !== '' || uid !== null ? t('common:noResultsHint') : t('admin:keysEmptyHint')}
            action={query !== '' || uid !== null ? <Button variant="outline" onClick={clearFilters}>{t('common:clearFilters')}</Button> : undefined}
          />
        }
      >
        <Table
          stickyHeader={!compact}
          className={compact ? 'table-fixed' : undefined}
          aria-label={t('admin:keysNav')}
          aria-busy={keys.isFetching}
          scrollResetKey={`${query}:${uid}:${pager.offset}:${pager.limit}`}
        >
          {!compact && (
            <THead>
              <Tr>
                <Th>ID</Th>
                <Th>{t('common:username')}</Th>
                <Th>{t('portal:keyName')}</Th>
                <Th>{t('portal:keyPrefix')}</Th>
                <Th>{t('common:status')}</Th>
                <Th numeric>{t('portal:keyUsed')}</Th>
                {usage.enabled && <Th>{t('admin:usageColumn')}</Th>}
                <Th numeric>{t('portal:keyRpm')}</Th>
                <Th>{t('admin:keyExpires')}</Th>
                <Th>{t('admin:keyLastUsed')}</Th>
                {showActions && <Th className="text-right">{t('common:actions')}</Th>}
              </Tr>
            </THead>
          )}
          <TBody>
            {rows.map((k) => (
              <AdminKeyTableRow
                key={k.id}
                row={k}
                compact={compact}
                locale={locale}
                disabled={rowDisabled}
                showActions={showActions}
                canManage={canManage}
                canReadLogs={canReadLogs}
                usageEnabled={usage.enabled}
                usageData={usage.data?.[String(k.id)]}
                usageUnavailable={usage.unavailable}
                onToggle={handleToggle}
                onDelete={handleDelete}
              />
            ))}
          </TBody>
        </Table>
      </ListState>
      <Pagination {...pager} total={keys.data?.total} />
    </div>
  )
}
