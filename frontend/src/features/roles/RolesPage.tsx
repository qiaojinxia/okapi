import { ArrowLeft, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { ListState } from '@/components/ui/list-state'
import { PageHeader } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { EmptyState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { toast } from '@/components/ui/toast'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { fetchRoles, type RoleRow } from '@/features/roles/api'
import { RoleDrawer, permissionLabel, rolePermissions } from '@/features/roles/RoleDrawer'
import { useMe, usePermission } from '@/hooks/use-auth'
import { useMediaQuery } from '@/hooks/use-media-query'
import { usePagedQuery } from '@/hooks/use-paged-query'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { apiFetch } from '@/lib/api'
import { qk } from '@/lib/query-keys'

export function RolesPage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const can = usePermission()
  const compact = useMediaQuery('(width < 48rem)')
  const writable = (useMe().data?.role ?? 0) >= 100 && can('role.manage')
  const [saving, setSaving] = useState(false)
  const task = useWorkspaceEditor<RoleRow | undefined>()
  const { editor, visible } = task
  const { confirm, dialog } = useConfirm()
  const { query: roles, pager, rows } = usePagedQuery({
    queryKey: page => qk.adminRolesPage(page),
    queryFn: fetchRoles,
  })
  const invalidate = () => queryClient.invalidateQueries({ queryKey: qk.adminRoles })
  const open = (row?: RoleRow, quick = false) => {
    if (editor && editor.item?.id === row?.id && (task.dirty || !quick)) {
      task.setVisible(true)
      return
    }
    task.start(row, quick)
  }
  const remove = useMutation({
    mutationFn: (code: string) => apiFetch(`/admin/roles/${encodeURIComponent(code)}`, { method: 'DELETE' }),
    onSuccess: (_, code) => {
      if (editor?.item?.role_code === code) task.finish()
      toast.success(t('common:deleted'))
      return invalidate()
    },
  })
  const create = <Button disabled={remove.isPending} onClick={() => open()}>
    <Plus aria-hidden className="size-4" />{t('admin:roleCreate')}
  </Button>
  return (
    <div className="list-page">
      <PageHeader title={t('admin:rolesTitle')} description={visible ? undefined : t('admin:roleHint')}
        className={visible ? 'flex-row items-center justify-between gap-2' : undefined}
        meta={!visible && roles.data && t('common:totalCount', { n: roles.data.total })}
        action={visible ? <Button variant="outline" disabled={saving} onClick={() => task.setVisible(false)}>
          <ArrowLeft aria-hidden className="size-4" />{t('admin:workspaceBack')}
        </Button> : writable ? create : undefined} />
      {dialog}
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty} />
      <Tabs id="roles-tabs" variant="underline" ariaLabel={t('admin:rolesTitle')}
        active={!visible ? 'list' : editor?.item ? 'edit' : 'create'}
        onChange={id => {
          if (saving) return
          if (id === 'create') open()
          else task.setVisible(id === 'edit')
        }}
        items={[
          { id: 'list', label: t('admin:workspaceRoleList'), icon: ShieldCheck, panelId: 'roles-list' },
          ...(writable ? [{ id: 'create', label: t('admin:roleCreate'), icon: Plus,
            panelId: editor && !editor.item ? 'roles-edit' : undefined, dirty: !editor?.item && task.dirty }] : []),
          ...(editor?.item && !editor.quick ? [{ id: 'edit', label: t('admin:roleEdit', { code: editor.item.role_code }),
            panelId: 'roles-edit', dirty: task.dirty }] : []),
        ]} />
      <TabPanel id="roles-list" labelledBy="roles-tabs-list" active={!visible} className="list-page-section">
        <ListState query={roles} skeleton={{ rows: 6, cols: writable ? 5 : 4 }}
          empty={<EmptyState hint={t('admin:rolesEmptyHint')} action={writable ? create : undefined} />}>
          <Table stickyHeader scrollResetKey={`${pager.offset}:${pager.limit}`} className="max-md:table-fixed max-md:[&_:is(th,td)]:px-2">
            <THead><Tr>
              {!compact && <Th>ID</Th>}
              <Th>{t('admin:roleCode')}</Th>
              {!compact && <Th>{t('admin:roleName')}</Th>}
              <Th className="max-md:w-20 max-md:text-center">{t('admin:rolePermissionsCol')}</Th>
              {writable && <Th className="text-right max-md:w-28">{t('common:actions')}</Th>}
            </Tr></THead>
            <TBody>
              {rows.map(row => {
                const permissions = rolePermissions(row.permissions)
                const conflict = task.dirty && editor?.item?.id === row.id
                return <Tr key={row.id}>
                  {!compact && <Td className="font-mono text-muted-foreground tabular-nums">{row.id}</Td>}
                  <Td className="font-mono text-xs font-medium [overflow-wrap:anywhere] md:whitespace-nowrap">
                    <button type="button" title={t('admin:workspaceRoleSummary')} onClick={() => open(row, true)}
                      className="max-w-full cursor-pointer rounded-sm text-left text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-ring md:py-2">
                      {row.role_code}
                    </button>
                    {compact && <div className="font-sans text-xs font-normal text-muted-foreground">#{row.id} · {row.display_name}</div>}
                  </Td>
                  {!compact && <Td className="min-w-32 max-w-64 break-words">{row.display_name}</Td>}
                  <Td className="max-md:text-center">
                    {!permissions ? <Badge variant="warning" className="rounded-lg whitespace-normal [overflow-wrap:anywhere]">{t('admin:workspaceRoleInvalid')}</Badge>
                      : compact ? <button type="button" onClick={() => open(row, true)}
                        className="min-h-11 w-full cursor-pointer rounded text-xs font-medium text-primary-ink underline decoration-dotted underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring">
                        <span className="sr-only">{t('admin:workspaceRoleSummary')} · {row.role_code} </span>
                        {permissions.includes('*') ? t('admin:scopeAll') : permissions.length}
                      </button> : <div className="flex min-w-52 flex-wrap gap-1">
                        {permissions.slice(0, 4).map(p => <Badge key={p} variant="muted" title={p} className="rounded-lg whitespace-normal [overflow-wrap:anywhere]">{permissionLabel(t, p)}</Badge>)}
                        {permissions.length > 4 && <Badge variant="muted">{t('admin:permMore', { n: permissions.length - 4 })}</Badge>}
                      </div>}
                  </Td>
                  {writable && <Td>
                    <div className="flex items-center justify-end">
                      <ActionGroup label={t('common:actions')}>
                        <IconButton icon={Pencil} label={t('common:edit')} disabled={!permissions || remove.isPending} onClick={() => open(row)} />
                        <IconButton icon={Trash2} label={t('common:delete')} variant="destructive"
                          disabled={conflict || remove.isPending} tooltip={conflict ? t('admin:workspaceResolveBeforeDelete') : undefined}
                          onClick={() => confirm({ title: t('common:confirmDeleteTitle', { name: row.role_code }),
                            description: t('common:confirmRoleDelete'), onConfirm: () => remove.mutate(row.role_code) })} />
                      </ActionGroup>
                    </div>
                  </Td>}
                </Tr>
              })}
            </TBody>
          </Table>
        </ListState>
        <Pagination {...pager} total={roles.data?.total} />
      </TabPanel>
      {editor && <RoleDrawer key={editor.key} initial={editor.item} writable={writable}
        active={visible} quick={editor.quick} onExpand={task.expand} onClose={task.finish}
        onCancel={() => task.discard(task.finish)} onDirtyChange={task.setDirty} onBusyChange={setSaving}
        onDone={() => { toast.success(t('common:saved')); void invalidate() }} />}
    </div>
  )
}
