import { Pencil, Plus, Trash2 } from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ListState } from '@/components/ui/list-state'
import { EmptyState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { PageHeader } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { fetchRoles } from '@/features/roles/api'
import type { RoleRow } from '@/features/roles/api'
import { RoleDrawer } from '@/features/roles/RoleDrawer'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { usePagedQuery } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { useConfirm } from '@/components/ui/confirm'


/// 角色与权限页。
///
/// 与用户列表分开：给谁什么角色是日常操作，定义角色本身是低频的结构性改动，
/// 混在一页会让人误以为改角色只影响当前选中的用户。
export function RolesPage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [drawer, setDrawer] = useState<'create' | RoleRow | null>(null)
  const { confirm, dialog } = useConfirm()
  const { query: roles, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminRolesPage(page),
    queryFn: (page) => fetchRoles(page),
  })
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: qk.adminRoles })

  const remove = useMutation({
    mutationFn: (code: string) =>
      apiFetch(`/admin/roles/${encodeURIComponent(code)}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success(t('common:deleted'))
      invalidate()
    },
    // 仍有用户绑定时后端回 409 role_in_use，此处直接展示 error_code 的语言包文案
    onError: (err) => toast.error(describeError(err)),
  })

  const permCount = (p: unknown) => (Array.isArray(p) ? p.length : 0)

  return (
    <div className="list-page">
      <PageHeader
        title={t('admin:rolesTitle')}
        description={t('admin:roleHint')}
        meta={t('common:totalCount', { n: roles.data?.total ?? 0 })}
        action={
          <Button onClick={() => setDrawer('create')}>
            <Plus className="h-4 w-4" />
            {t('admin:roleCreate')}
          </Button>
        }
      />
      {dialog}

      <ListState
        query={roles}
        skeleton={{ rows: 6, cols: 5 }}
        empty={
          <EmptyState
            hint={t('admin:rolesEmptyHint')}
            action={
              <Button variant="outline" onClick={() => setDrawer('create')}>
                <Plus className="h-4 w-4" />
                {t('admin:roleCreate')}
              </Button>
            }
          />
        }
      >
        <Table stickyHeader scrollResetKey={`${pager.offset}:${pager.limit}`}>
          <THead>
            <Tr>
              <Th>ID</Th>
              <Th>{t('admin:roleCode')}</Th>
              <Th>{t('admin:roleName')}</Th>
              <Th>{t('admin:rolePermissionsCol')}</Th>
              <Th className="text-right">{t('common:actions')}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((r) => (
              <Tr key={r.id}>
                <Td className="font-mono text-muted-foreground tabular-nums">{r.id}</Td>
                <Td className="whitespace-nowrap font-mono text-xs font-medium">
                  <button
                    type="button"
                    onClick={() => setDrawer(r)}
                    className="cursor-pointer rounded-sm text-left outline-none transition-[color] hover:text-primary-ink hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                  >
                    {r.role_code}
                  </button>
                </Td>
                <Td className="min-w-32 max-w-64 break-words">{r.display_name}</Td>
                <Td>
                  <div className="flex flex-wrap gap-1">
                    {Array.isArray(r.permissions) &&
                      (r.permissions as string[]).slice(0, 4).map((p) => (
                        <Badge key={p} variant="muted" className="font-mono">
                          {p}
                        </Badge>
                      ))}
                    {permCount(r.permissions) > 4 && (
                      <Badge variant="muted">
                        {t('admin:permMore', { n: permCount(r.permissions) - 4 })}
                      </Badge>
                    )}
                  </div>
                </Td>
                <Td>
                  <div className="flex items-center justify-end">
                    <ActionGroup label={t('common:actions')}>
                      <IconButton
                        icon={Pencil}
                        label={t('common:edit')}
                        onClick={() => setDrawer(r)}
                      />
                      <IconButton
                        icon={Trash2}
                        label={t('common:delete')}
                        variant="destructive"
                        onClick={() =>
                          confirm({
                            title: t('common:confirmDeleteTitle', { name: r.role_code }),
                            description: t('common:confirmRoleDelete'),
                            onConfirm: () => remove.mutate(r.role_code),
                          })
                        }
                      />
                    </ActionGroup>
                  </div>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </ListState>

      <Pagination {...pager} total={roles.data?.total} />

      {drawer !== null && (
        <RoleDrawer
          initial={drawer === 'create' ? undefined : drawer}
          onClose={() => setDrawer(null)}
          onDone={() => {
            toast.success(t('common:saved'))
            invalidate()
          }}
        />
      )}
    </div>
  )
}
