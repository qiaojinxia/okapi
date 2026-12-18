import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, getRouteApi } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { Ellipsis, Power, PowerOff, ScrollText, Trash2 } from 'lucide-react'
import { Menu, MenuItem, MenuLabel } from '@/components/ui/menu'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useTranslation } from 'react-i18next'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { toast } from '@/components/ui/toast'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { ActionGroup, ICON_BUTTON_CLASS, IconButton } from '@/components/ui/icon-button'
import { PageHeader, Toolbar } from '@/components/ui/page'
import { Tooltip } from '@/components/ui/tooltip'
import { SearchInput } from '@/components/ui/search-input'
import { ListState } from '@/components/ui/list-state'
import { Pagination } from '@/components/ui/pagination'
import { EmptyState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { UsageCell, useEntityUsage } from '@/components/usage-cell'
import { UserSearchInput, validUserFilter } from '@/features/users/UserSearchInput'
import { useDraft } from '@/hooks/use-draft'
import { usePermission } from '@/hooks/use-auth'
import { pagedPath, usePagedQuery, withFilters } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { posInt, text } from '@/lib/search-params'
import { cn } from '@/lib/utils'

const routeApi = getRouteApi('/admin/keys')

interface AdminKeyRow {
  id: number
  user_id: number
  username: string
  team_id: number | null
  name: string
  key_prefix: string
  status: number
  quota_mode: number
  quota_micro: number | null
  used_micro: number
  model_allowlist: string[] | null
  group_override: string | null
  ip_allowlist: string[] | null
  scopes?: string[] | null
  rpm_limit: number | null
  max_concurrency: number | null
  expires_at: string | null
  last_used_at: string | null
  created_at: string
}

/// 令牌管理面：跨用户排查与处置（停用/删除）。
/// 与门户自助页的区别是可跨用户检索——排查滥用时按用户名/令牌名定位；
/// 每行给"看它的日志"直达（滥用排查的下一步永远是看它调了什么）。
///
/// 行动作用图标（与渠道页同一形态）：此前是两个文字按钮竖排，"Disabled"既像状态
/// 又像动作，行高被撑成两倍、一屏只剩七八行。
export function AdminKeysPage() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const can = usePermission()
  const canManage = can('user.manage')
  const canReadLogs = can('billing.read')
  const showActions = canManage || canReadLogs
  const queryClient = useQueryClient()
  // 检索条件（关键词 / 用户 id）与页码都在地址里，用户页可以带 user_id 直达
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const query = search.q ?? ''
  const uid = search.user_id ?? null
  const [draft, setDraft] = useDraft(query)
  const [userIdDraft, setUserIdDraft] = useDraft(uid === null ? '' : String(uid))
  const [filterError, setFilterError] = useState(false)
  const compact = useMediaQuery('(width < 48rem)')
  const pending = draft.trim() !== query || userIdDraft.trim() !== (uid === null ? '' : String(uid))
  const discard = () => {
    setDraft(query)
    setUserIdDraft(uid === null ? '' : String(uid))
    setFilterError(false)
  }
  const invalidUser = filterError && !validUserFilter(userIdDraft)
  const { confirm, dialog } = useConfirm()

  const { query: keys, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminKeysPage(uid, query, page),
    queryFn: (page) => apiFetch<Paged<AdminKeyRow>>(pagedPath('/admin/keys', page, { q: query, user_id: uid })),
  })

  const switchingOwner = keys.isPlaceholderData && uid !== null && rows.some(row => row.user_id !== uid)
  const owner = rows.find(row => row.user_id === uid)?.username
  const currentScope = [
    uid !== null && t('admin:keyFilterOwner', { name: owner ? `${owner} #${uid}` : `#${uid}` }),
    query && t('admin:keyFilterQuery', { query }),
  ].filter(Boolean).join(' · ') || t('admin:keyFilterAll')
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: qk.adminKeysAll })
  // 两个条件一起提交，并在同一次导航里回第一页
  const applySearch = () => {
    if (!validUserFilter(userIdDraft)) { setFilterError(true); return }
    setFilterError(false)
    void navigate({
      search: withFilters({ q: text(draft), user_id: posInt(userIdDraft) }),
      resetScroll: false,
    })
  }
  const clearFilters = () => {
    setDraft('')
    setUserIdDraft('')
    setFilterError(false)
    void navigate({ search: withFilters({ q: undefined, user_id: undefined }), resetScroll: false })
  }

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

  // 行内近期用量：`used_micro` 是这把 key 一生的累计，答不了"最近还在用吗"
  const usage = useEntityUsage(
    'api_key',
    rows.map((k) => k.id),
  )
  const expiry = (k: AdminKeyRow) => {
    if (k.expires_at === null) return <span className="text-muted-foreground">—</span>
    const at = dayjs(k.expires_at)
    // 已过期红、七天内到期黄：到期的 key 会静默失败，站长要先于用户看到
    const tone = at.isBefore(dayjs()) ? 'destructive' : at.diff(dayjs(), 'day') <= 7 ? 'warning' : 'muted'
    return <Badge variant={tone}>{at.format('YYYY-MM-DD')}</Badge>
  }

  return (
    <div className="list-page">
      <PageHeader compact
        title={t('admin:keysNav')}
        description={t('admin:keysDesc')}
        meta={keys.data && !keys.isPlaceholderData && t('common:totalCount', { n: keys.data.total })}
      />
      <Toolbar
        selection={keys.isFetching ? <span role="status" className="text-xs text-muted-foreground">{t('common:loading')}</span> : undefined}
        filters={
          <form className="grid w-full min-w-0 items-start gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,20rem)_minmax(0,20rem)_auto]" onSubmit={(event) => { event.preventDefault(); applySearch() }}>
            <SearchInput
              id="kq"
              className="w-full"
              aria-label={t('admin:keySearch')}
              value={draft}
              appliedValue={query}
              placeholder={t('admin:keySearchHint')}
              onChange={setDraft}
              onSubmit={applySearch}
              onClear={() => {
                if (query !== '') void navigate({ search: withFilters({ q: undefined, user_id: uid ?? undefined }) })
              }}
            />
            <div className="flex min-w-0 flex-col gap-1">
              <UserSearchInput
                id="kuid"
                aria-label={t('admin:userFilterLabel')}
                value={userIdDraft}
                knownUsers={rows.map((key) => ({ id: key.user_id, username: key.username }))}
                onChange={(value) => { setUserIdDraft(value); setFilterError(false) }}
                onSubmit={applySearch}
                aria-invalid={invalidUser || undefined}
                aria-describedby={invalidUser ? 'kuid-error' : undefined}
              />
              {invalidUser && <p id="kuid-error" role="alert" className="text-xs text-destructive-ink">{t('admin:userFilterInvalid')}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" variant="outline">{t('common:search')}</Button>
              {(query !== '' || uid !== null || draft !== '' || userIdDraft !== '') && <Button size="sm" variant="ghost" onClick={clearFilters}>{t('common:clearFilters')}</Button>}
            </div>
            {pending && <div data-slot="key-filter-pending" role="status" className="col-span-full flex flex-wrap items-center gap-x-2 text-xs text-warning-ink">
              <span className="min-w-0 [overflow-wrap:anywhere]">{keys.isPlaceholderData || !keys.isSuccess
                ? t('admin:keyFilterDraft') : t('admin:keyFilterPending', { scope: currentScope })}</span>
              <Button type="button" variant="link" size="sm" className="px-0" onClick={discard}>{t('admin:logsDraftReset')}</Button>
            </div>}
          </form>
        }
      />

      {dialog}
      <ListState
        query={switchingOwner ? { isPending: true, isError: false, error: null, refetch: keys.refetch } : keys}
        skeleton={{ rows: 8, cols: 10 }}
        empty={
          <EmptyState title={query !== '' || uid !== null ? t('common:noResults') : undefined}
            hint={query !== '' || uid !== null ? t('common:noResultsHint') : t('admin:keysEmptyHint')}
            action={query !== '' || uid !== null ? <Button variant="outline" onClick={clearFilters}>{t('common:clearFilters')}</Button> : undefined} />
        }
      >
        <Table stickyHeader={!compact} className={compact ? 'table-fixed' : undefined} aria-label={t('admin:keysNav')} aria-busy={keys.isFetching} scrollResetKey={`${query}:${uid}:${pager.offset}:${pager.limit}`}>
          {!compact && <THead>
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
          </THead>}
          <TBody>
            {rows.map((k) => {
              const disabled = pending || setStatus.isPending || remove.isPending || keys.isFetching || keys.isPlaceholderData
              const toggle = () => setStatus.mutate({ id: k.id, status: k.status === 1 ? 2 : 1 })
              const askDelete = () => confirm({
                title: t('common:confirmDeleteTitle', { name: compact ? `${k.name || k.key_prefix} #${k.id}` : k.key_prefix }),
                description: t('common:confirmKeyDelete'),
                onConfirm: () => remove.mutate(k.id),
              })
              const status = <Badge dot variant={k.status === 1 ? 'success' : 'muted'}>
                {k.status === 1 ? t('common:enabled') : t('common:disabled')}
              </Badge>
              const logLink = canReadLogs && <Tooltip content={t('admin:keyViewLogs')}>
                <Link to="/admin/logs" search={{ api_key_id: k.id, hours: 168 }}
                  className={cn('inline-flex items-center justify-center focus-visible:outline-2 focus-visible:outline-ring', ICON_BUTTON_CLASS)}
                  aria-label={t('admin:keyViewLogs')}>
                  <ScrollText aria-hidden />
                </Link>
              </Tooltip>
              const lastUsed = k.last_used_at ? dayjs(k.last_used_at).format('MM-DD HH:mm') : '—'
              const recent = usage.enabled && <UsageCell usage={usage.data?.[String(k.id)]} unavailable={usage.unavailable} link={{ api_key_id: k.id }} />
              const name = k.name || '—'
              if (compact) return <Tr key={k.id}>
                <Td className="space-y-1.5 py-2 [overflow-wrap:anywhere]" data-slot="admin-key-summary">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 font-medium">{name}</span>
                    {status}
                    {showActions && <ActionGroup label={t('common:actions')}>
                      {logLink}
                      {canManage && <Menu strategy="fixed" trigger={<Button variant="ghost" size="icon" disabled={disabled} className={ICON_BUTTON_CLASS} aria-label={t('common:moreActions')}><Ellipsis aria-hidden /></Button>}>
                        <MenuLabel><span className="block max-w-52 [overflow-wrap:anywhere]">#{k.id} · {name} · {k.username}</span></MenuLabel>
                        <MenuItem icon={k.status === 1 ? PowerOff : Power} disabled={disabled} onSelect={toggle}>{t(k.status === 1 ? 'common:disable' : 'common:enable')}</MenuItem>
                        <MenuItem icon={Trash2} destructive disabled={disabled} onSelect={askDelete}>{t('common:delete')}</MenuItem>
                      </Menu>}
                    </ActionGroup>}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    <Link to="/admin/users" search={{ q: k.username }} className="min-h-6 text-primary-ink underline decoration-dotted underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring">{k.username}</Link>
                    <span className="text-muted-foreground">#{k.id}</span>
                    <code className="rounded bg-muted px-1.5 py-0.5">{k.key_prefix}…</code>
                  </div>
                  <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
                    <span>{t('admin:keyLastUsed')} {lastUsed}</span><span>{t('admin:keyExpires')} {expiry(k)}</span>
                  </div>
                  <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 text-xs tabular-nums">
                    <span>{t('portal:keyUsed')} {formatMoney(k.used_micro, locale)}</span>
                    <span>{t('portal:keyRpm')} {k.rpm_limit ?? '—'}</span>
                  </div>
                  {recent}
                  {(k.group_override || k.model_allowlist?.length || k.ip_allowlist?.length || k.scopes?.length) ? <div className="flex flex-wrap gap-1 text-xs">
                    {k.group_override && <Link to="/admin/groups" className="text-primary-ink">{k.group_override}</Link>}
                    {!!k.model_allowlist?.length && <details><summary>{t('admin:keyModelsLimited', { n: k.model_allowlist.length })}</summary>{k.model_allowlist.join(', ')}</details>}
                    {!!k.ip_allowlist?.length && <details><summary>{t('admin:keyIpLimited', { n: k.ip_allowlist.length })}</summary>{k.ip_allowlist.join(', ')}</details>}
                    {!!k.scopes?.length && <details><summary>{t('admin:keyScopesLimited', { n: k.scopes.length })}</summary>{k.scopes.join(', ')}</details>}
                  </div> : null}
                </Td>
              </Tr>
              return <Tr key={k.id}>
                <Td className="font-mono text-muted-foreground tabular-nums">{k.id}</Td>
                <Td className="max-w-40 truncate font-medium" title={k.username}>
                  <Link
                    to="/admin/users"
                    search={{ q: k.username }}
                    className="rounded-sm outline-none hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                  >
                    {k.username}
                  </Link>
                </Td>
                <Td>
                  <div className="flex flex-col">
                    <span className="max-w-40 truncate" title={k.name}>
                      {k.name || '—'}
                    </span>
                    {/* 限模型 / 覆盖分组 / 限 IP 是排查"为什么这把 key 打不通"的直接线索 */}
                    {(k.model_allowlist?.length || k.group_override || k.ip_allowlist?.length || k.scopes?.length) && (
                      <span className="flex flex-wrap gap-1 pt-0.5">
                        {k.group_override && (
                          <Link to="/admin/groups" className="inline-flex">
                            <Badge variant="muted" className="hover:border-primary/40 hover:text-foreground">
                              {k.group_override}
                            </Badge>
                          </Link>
                        )}
                        {k.model_allowlist && k.model_allowlist.length > 0 && (
                          <Badge variant="muted" title={k.model_allowlist.join(', ')}>
                            {t('admin:keyModelsLimited', { n: k.model_allowlist.length })}
                          </Badge>
                        )}
                        {k.ip_allowlist && k.ip_allowlist.length > 0 && (
                          <Badge variant="muted" title={k.ip_allowlist.join(', ')}>
                            {t('admin:keyIpLimited', { n: k.ip_allowlist.length })}
                          </Badge>
                        )}
                        {k.scopes && k.scopes.length > 0 && (
                          <Badge variant="muted" title={k.scopes.join(', ')}>
                            {t('admin:keyScopesLimited', { n: k.scopes.length })}
                          </Badge>
                        )}
                      </span>
                    )}
                  </div>
                </Td>
                <Td className="whitespace-nowrap">
                  <code className="inline-block rounded bg-muted/75 px-1.5 py-0.5 font-mono text-xs text-muted-foreground ring-1 ring-inset ring-border/50">
                    {k.key_prefix}…
                  </code>
                </Td>
                <Td>{status}</Td>
                <Td numeric>{formatMoney(k.used_micro, locale)}</Td>
                {usage.enabled && <Td className="whitespace-nowrap">{recent}</Td>}
                <Td numeric>{k.rpm_limit ?? '—'}</Td>
                <Td>{expiry(k)}</Td>
                <Td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">{lastUsed}</Td>
                {showActions && <Td>
                  <div className="flex items-center justify-end gap-0.5">
                    <ActionGroup label={t('common:actions')}>
                      {logLink}
                      {canManage && <>
                        <IconButton icon={k.status === 1 ? PowerOff : Power} disabled={disabled}
                          label={k.status === 1 ? t('common:disable') : t('common:enable')} onClick={toggle} />
                        <IconButton icon={Trash2} label={t('common:delete')} variant="destructive" disabled={disabled} onClick={askDelete} />
                      </>}
                    </ActionGroup>
                  </div>
                </Td>}
              </Tr>
            })}
          </TBody>
        </Table>
      </ListState>
      <Pagination {...pager} total={keys.data?.total} />
    </div>
  )
}
