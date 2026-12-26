import { ArrowLeft, Settings2, UserPlus, Users } from 'lucide-react'
import { lazy, memo, Suspense, useCallback, useRef, useState } from 'react'
import { getRouteApi } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/state'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { PageHeader, Toolbar, ToolbarSearch } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { SearchInput } from '@/components/ui/search-input'
import { ListState } from '@/components/ui/list-state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { UsageCell, useEntityUsage } from '@/components/usage-cell'
import type { EntityUsage } from '@/lib/cube'
import { Tabs } from '@/components/ui/tabs'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import type { UserQuick, UserRow } from '@/features/users/types'

const CreateUserDrawer = lazy(() =>
  import('@/features/users/CreateUserDrawer').then((mod) => ({ default: mod.CreateUserDrawer })),
)
const UserDrawer = lazy(() =>
  import('@/features/users/UserDrawer').then((mod) => ({ default: mod.UserDrawer })),
)
import { usePermission } from '@/hooks/use-auth'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { useDraft } from '@/hooks/use-draft'
import { pagedPath, usePagedQuery, withFilters } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { text } from '@/lib/search-params'
import { roleLabel } from '@/lib/roles'

const routeApi = getRouteApi('/admin/users')

const quickClass = 'md:-mx-1 max-md:min-h-11 cursor-pointer rounded px-1 py-1.5 underline decoration-muted-foreground/40 decoration-dotted underline-offset-4 hover:bg-primary-subtle hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-ring'
export function UsersPage() {
  const { t } = useTranslation()
  // 搜索词与页码都在地址里：刷新 / 分享 / 从用户抽屉深链出去再后退，都回到原来那一页
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const query = search.q ?? ''
  const [draft, setDraft] = useDraft(query)
  const can = usePermission()
  const canManage = can('user.manage')
  const canAssist = can('user.assist')
  const canAdjustBalance = can('user.balance_adjust')
  const canWritePricing = can('pricing.write')
  const [creating, setCreating] = useState(false)
  const task = useWorkspaceEditor<{ user: UserRow; focus?: UserQuick }>()
  const { editor, visible } = task
  const taskRef = useRef(task)
  taskRef.current = task
  const open = useCallback((user: UserRow, focus?: UserQuick) => {
    const current = taskRef.current
    if (current.editor?.item.user.id === user.id && (!focus || current.dirty)) {
      current.setVisible(true)
      return
    }
    current.start({ user, focus }, !!focus)
  }, [])
  // 搜索词与页码同一次导航更新：只按"新词 + 第一页"请求一次，不会先按旧页码空跑一趟
  const applySearch = (value: string) =>
    void navigate({ search: withFilters({ q: text(value) }), resetScroll: false })

  const { query: users, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminUsersPage(query, page),
    queryFn: (page) => apiFetch<Paged<UserRow>>(pagedPath('/admin/users', page, { q: query })),
  })

  // 行内用量（Sub2API 用户列表同有）：找人时"他花不花钱、最近活跃吗"与余额同样重要
  const usage = useEntityUsage(
    'user',
    rows.map((u) => u.id),
  )

  return (
    <div className="list-page">
      <PageHeader
        title={t('admin:usersTitle')}
        className={visible ? 'flex-row items-center justify-between gap-2' : undefined}
        description={visible ? undefined : t('admin:usersDesc')}
        meta={!visible && users.data && t('admin:usersTotal', { total: users.data.total })}
        action={visible ? (
          <Button variant="outline" onClick={() => task.setVisible(false)}>
            <ArrowLeft aria-hidden className="size-4" />{t('admin:workspaceBack')}
          </Button>
        ) : canManage ? (
          <Button onClick={() => setCreating(true)}>
            <UserPlus aria-hidden className="size-4" />{t('admin:userCreate')}
          </Button>
        ) : undefined}
      />
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty} />
      {editor && !editor.quick && <Tabs id="users-tabs" variant="underline" ariaLabel={t('admin:usersTitle')}
        active={visible ? 'edit' : 'list'} onChange={id => task.setVisible(id === 'edit')}
        items={[
          { id: 'list', label: t('admin:usersTitle'), icon: Users, panelId: 'users-list' },
          { id: 'edit', label: `${editor.item.user.username} · #${editor.item.user.id}`, panelId: 'users-edit', dirty: task.dirty },
        ]} />}
      <div id="users-list" role={editor && !editor.quick ? 'tabpanel' : undefined}
        aria-labelledby={editor && !editor.quick ? 'users-tabs-list' : undefined} hidden={visible} className="list-page-section">
      <Toolbar
        selectionClassName="break-words sm:max-w-sm"
        filters={
          <>
            <ToolbarSearch>
              <SearchInput
                id="u-search"
                className="min-w-0 flex-1"
                aria-label={t('admin:usersSearch')}
                value={draft}
                appliedValue={query}
                placeholder={t('admin:usersSearchHint')}
                onChange={setDraft}
                onSubmit={() => applySearch(draft)}
                onClear={() => {
                  if (query !== '') applySearch('')
                }}
              />
              <Button size="sm" variant="outline" onClick={() => applySearch(draft)}>
                {t('common:search')}
              </Button>
            </ToolbarSearch>
            {query !== '' && (
              <Button size="sm" variant="ghost" onClick={() => applySearch('')}>
                {t('common:clearFilters')}
              </Button>
            )}
          </>
        }
        selection={
          <span className="text-xs text-muted-foreground">
            {query !== '' ? t('admin:usersSearchingFor', { q: query }) : t('admin:usersSearchEnterHint')}
          </span>
        }
      />

      <ListState
        query={users}
        skeleton={{ rows: 10, cols: usage.enabled ? 9 : 8 }}
        empty={
          <EmptyState
            title={query !== '' ? t('common:noResults') : undefined}
            hint={query !== '' ? t('common:noResultsHint') : t('admin:usersEmptyHint')}
            action={
              query !== '' ? (
                <Button variant="outline" onClick={() => applySearch('')}>
                  {t('common:clearFilters')}
                </Button>
              ) : undefined
            }
          />
        }
      >
        <Table stickyHeader className="max-md:table-fixed max-md:[&_td]:flex max-md:[&_td]:h-auto max-md:[&_td]:min-w-0 max-md:[&_td]:items-center max-md:[&_td]:p-0" scrollResetKey={`${query}:${pager.offset}:${pager.limit}`}>
          <THead className="max-md:sr-only max-md:!absolute">
            <Tr>
              <Th>{t('common:username')}</Th>
              <Th>{t('common:status')}</Th>
              <Th numeric>{t('common:balance')}</Th>
              <Th numeric>{t('admin:usersMultiplier')}</Th>
              {usage.enabled && <Th>{t('admin:usageColumn')}</Th>}
              <Th>{t('admin:usersRole')}</Th>
              <Th className="text-right">{t('common:actions')}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((u) => (
              <UserTableRow
                key={u.id}
                user={u}
                usageEnabled={usage.enabled}
                usage={usage.data?.[String(u.id)]}
                usageUnavailable={usage.unavailable}
                canAssist={canAssist}
                canAdjustBalance={canAdjustBalance}
                canWritePricing={canWritePricing}
                onOpen={open}
              />
            ))}
          </TBody>
        </Table>
      </ListState>
      <Pagination {...pager} total={users.data?.total} />
      </div>

      {creating && (
        <Suspense fallback={null}>
          <CreateUserDrawer onClose={() => setCreating(false)} />
        </Suspense>
      )}
      {editor && (
        <Suspense fallback={null}>
          <UserDrawer
            key={editor.key}
            row={rows.find(u => u.id === editor.item.user.id) ?? editor.item.user}
            focus={editor.item.focus}
            quick={editor.quick}
            active={visible}
            onExpand={task.expand}
            onDirtyChange={task.setDirty}
            onCancel={() => task.discard(task.finish)}
            onClose={task.finish}
          />
        </Suspense>
      )}
    </div>
  )
}

/// 单行用户记录按 props 记忆：搜索框敲字或开关抽屉时，数据未变的行直接跳过重渲染。
const UserTableRow = memo(function UserTableRow({
  user: u,
  usageEnabled,
  usage,
  usageUnavailable,
  canAssist,
  canAdjustBalance,
  canWritePricing,
  onOpen,
}: {
  user: UserRow
  usageEnabled: boolean
  usage: EntityUsage | undefined
  usageUnavailable: boolean
  canAssist: boolean
  canAdjustBalance: boolean
  canWritePricing: boolean
  onOpen: (user: UserRow, focus?: UserQuick) => void
}) {
  const { t, i18n } = useTranslation()
  return (
    <Tr className="max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto_auto] max-md:items-center max-md:gap-x-2 max-md:gap-y-1 max-md:px-3 max-md:py-2">
      <Td className="md:max-w-64">
        <div className="min-w-0">
          <button
            type="button"
            onClick={() => onOpen(u, canAssist ? 'usage' : undefined)}
            className="block max-w-full truncate rounded-sm text-left font-medium transition-colors hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            title={u.username}
          >
            {u.username}
          </button>
          <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere] md:truncate" title={u.email ?? undefined}>
            #{u.id}{u.email && ` · ${u.email}`}
          </span>
        </div>
      </Td>
      <Td>
        <Badge dot variant={u.status === 1 ? 'success' : 'destructive'}>
          {u.status === 1 ? t('common:enabled') : t('common:disabled')}
        </Badge>
      </Td>
      <Td numeric className="font-medium max-md:col-start-1 max-md:flex-wrap max-md:gap-x-2 max-md:whitespace-normal">
        <span className="text-xs font-normal text-muted-foreground md:hidden">{t('common:balance')}</span>
        {canAdjustBalance ? (
          <button
            type="button"
            className={quickClass}
            data-slot="user-quick-balance"
            aria-description={t('admin:creditUsd')}
            title={t('admin:creditUsd')}
            onClick={() => onOpen(u, 'balance')}
          >
            {formatMoney(u.balance_micro, i18n.language)}
          </button>
        ) : formatMoney(u.balance_micro, i18n.language)}
      </Td>
      <Td numeric className="text-xs max-md:col-span-2 max-md:justify-end max-md:gap-x-1">
        <span className="text-muted-foreground md:hidden">{t('admin:usersMultiplier')}</span>
        {u.price_multiplier == null ? '—' : canWritePricing ? (
          <button
            type="button"
            className={quickClass}
            data-slot="user-quick-price"
            title={t('admin:userMultiplier')}
            onClick={() => onOpen(u, 'multiplier')}
          >
            ×{u.price_multiplier}
          </button>
        ) : `×${u.price_multiplier}`}
      </Td>
      {usageEnabled && (
        <Td className="max-md:col-span-2 max-md:gap-x-2 max-md:text-xs">
          <span className="text-muted-foreground md:hidden">{t('admin:usageColumn')}</span>
          <UsageCell usage={usage} unavailable={usageUnavailable} link={{ user_id: u.id }} />
        </Td>
      )}
      <Td className="max-md:justify-end">
        <Badge variant={u.role >= 10 ? 'success' : 'muted'}>
          {roleLabel(u.role, t)}
          {u.admin_role_id != null ? ` #${u.admin_role_id}` : ''}
        </Badge>
      </Td>
      <Td className="max-md:col-start-3 max-md:row-start-1 max-md:justify-end">
        <div className="flex items-center justify-end">
          <ActionGroup label={t('common:actions')}>
            <IconButton icon={Settings2} label={t('admin:usersManage')} onClick={() => onOpen(u)} />
          </ActionGroup>
        </div>
      </Td>
    </Tr>
  )
})
