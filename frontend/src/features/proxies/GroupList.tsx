import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ListTree, Pencil, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { ListState } from '@/components/ui/list-state'
import { Pagination } from '@/components/ui/pagination'
import { EmptyState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { toast } from '@/components/ui/toast'
import { pagedPath, usePagedQuery } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { invalidateEgress } from '@/lib/invalidate'
import { qk } from '@/lib/query-keys'
import { AssignmentsDrawer } from './AssignmentsDrawer'
import { usePermission } from '@/hooks/use-auth'
import type { ProxyGroupRow } from './types'
import { GROUP_MODE_LABEL } from './types'
import { ListToolbar } from './ListToolbar'

interface GroupListProps {
  onOpen: (group?: ProxyGroupRow, quick?: boolean) => void
  draftCode?: string
  onDeleted: (code: string) => void
}

export function GroupList({ onOpen, draftCode, onDeleted }: GroupListProps) {
  const { t } = useTranslation()
  const can = usePermission()
  const writable = can('channel.write')
  const queryClient = useQueryClient()
  const { confirm, dialog } = useConfirm()
  const [assignments, setAssignments] = useState<ProxyGroupRow | null>(null)
  const { query: list, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminProxyGroupsPage(page),
    queryFn: (page) => apiFetch<Paged<ProxyGroupRow>>(pagedPath('/admin/proxy-groups', page)),
  })
  const invalidate = () => void invalidateEgress(queryClient)
  const remove = useMutation({
    mutationFn: (code: string) =>
      apiFetch(`/admin/proxy-groups/${encodeURIComponent(code)}`, { method: 'DELETE' }),
    onSuccess: (_, code) => {
      onDeleted(code)
      toast.success(t('common:deleted'))
      invalidate()
    },
  })
  const create = writable && (
    <Button onClick={() => onOpen()}>
      <Plus className="h-4 w-4" />
      {t('admin:proxyGroupCreate')}
    </Button>
  )

  return (
    <>
      {dialog}
      <ListToolbar total={list.data?.total}>
        {create}
      </ListToolbar>
      <ListState query={list} skeleton={{ rows: 4, cols: 5 }} empty={<EmptyState hint={t('admin:proxyGroupsEmptyHint')} action={create} />}>
        <Table stickyHeader scrollResetKey={`${pager.offset}:${pager.limit}`}>
          <THead>
            <Tr>
              <Th>{t('admin:proxyGroupCode')}</Th>
              <Th>{t('admin:proxyGroupMode')}</Th>
              <Th>{t('admin:proxyGroupMembers')}</Th>
              <Th>{t('admin:proxyUsage')}</Th>
              <Th className="text-right">{t('common:actions')}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((g) => (
              <Tr key={g.code}>
                <Td>
                  <span className="flex flex-col">
                    <span className="flex items-center gap-1.5">
                      {writable ? <button
                        type="button" onClick={() => onOpen(g)} disabled={remove.isPending}
                        className="cursor-pointer rounded-sm text-left font-medium outline-none hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                      >{g.name}</button> : <span className="font-medium">{g.name}</span>}
                      {g.is_default && <Badge variant="info">{t('admin:egressDefaultBadge')}</Badge>}
                    </span>
                    <span className="font-mono text-xs text-muted-foreground">{g.code}</span>
                  </span>
                </Td>
                <Td>
                  <Badge variant={g.mode === 'pinned' ? 'default' : 'muted'}>{t(GROUP_MODE_LABEL[g.mode])}</Badge>
                </Td>
                <Td>
                  <div className="flex max-w-80 flex-wrap gap-1">
                    {g.members.length === 0 ? (
                      <Badge variant="destructive">{t('admin:proxyGroupNoMembers')}</Badge>
                    ) : (
                      g.members.map(m => (
                        <Badge key={m.proxy_id} variant={m.status !== 1 ? 'muted' : m.cooling ? 'warning' : 'outline'}
                          title={g.mode === 'pinned' ? t('admin:proxyUsageKeys', { n: m.assigned_keys }) : undefined}>
                          {m.name}{g.mode === 'pinned' ? ` · ${m.assigned_keys}` : ''}
                        </Badge>
                      ))
                    )}
                    {writable && <button type="button" aria-label={t('admin:workspaceProxyMembers', { name: g.name })}
                      className="min-h-11 cursor-pointer rounded-sm px-1 text-xs text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-ring md:min-h-6"
                      disabled={remove.isPending} onClick={() => onOpen(g, true)}>{t('admin:workspaceQuick')}</button>}
                  </div>
                </Td>
                <Td className="text-xs">
                  <span className="flex flex-col items-start">
                    <span>{t('admin:proxyUsageChannels', { n: g.channel_count })}</span>
                    {g.unassigned_keys > 0 && (
                      <button
                        type="button"
                        onClick={() => setAssignments(g)}
                        className="cursor-pointer rounded-sm text-left text-warning-ink underline-offset-2 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                      >
                        {t('admin:proxyGroupUnassigned', { n: g.unassigned_keys })}
                      </button>
                    )}
                  </span>
                </Td>
                <Td>
                  <div className="flex items-center justify-end gap-0.5">
                    <ActionGroup label={t('common:actions')}>
                      <IconButton icon={ListTree} label={t('admin:proxyAssignmentsTitle', { name: g.name })} onClick={() => setAssignments(g)} />
                      {writable && <>
                      <IconButton icon={Pencil} label={t('common:edit')} disabled={remove.isPending} onClick={() => onOpen(g)} />
                      <IconButton
                        icon={Trash2}
                        label={t('common:delete')}
                        variant="destructive"
                        tooltip={draftCode === g.code ? t('admin:workspaceResolveBeforeDelete') : undefined}
                        disabled={g.channel_count > 0 || g.is_default || draftCode === g.code || remove.isPending}
                        onClick={() => confirm({
                          title: t('common:confirmDeleteTitle', { name: g.name }),
                          description: t('admin:proxyGroupDeleteConfirm'),
                          onConfirm: () => remove.mutate(g.code),
                        })}
                      />
                      </>}
                    </ActionGroup>
                  </div>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </ListState>
      <Pagination {...pager} total={list.data?.total} />
      {assignments !== null && <AssignmentsDrawer group={assignments} writable={writable} onClose={() => setAssignments(null)} />}
    </>
  )
}
