import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Layers, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { Tabs, TabPanel } from '@/components/ui/tabs'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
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
import { toast } from '@/components/ui/toast'
import { PoolDrawer } from '@/features/pools/PoolDrawer'
import type { PoolDrawerTab } from '@/features/pools/PoolDrawer'
import { STRATEGY_LABEL, strategyOf } from '@/features/pools/types'
import type { PoolRow } from '@/features/pools/types'
import { pagedPath, usePagedQuery } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { qk } from '@/lib/query-keys'

/// 调度池与策略页（Routing Pools & Policies）。
///
/// 调度池承载渠道成员集合 + 声明式调度策略（灰度切流、长短上下文分流、护栏与 Dry-Run 模拟），
/// 与价格分组的"付多少钱"正交分离；池之间的先后兜底由分组的有序池列表决定，池本身不配降级。
export function PoolsPage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const task = useWorkspaceEditor<{ pool?: PoolRow; tab?: PoolDrawerTab }>()
  const { editor, visible } = task
  const open = (pool?: PoolRow, tab: PoolDrawerTab = 'policy') => {
    if (editor && pool?.pool_code === editor.item.pool?.pool_code) {
      task.setVisible(true)
      return
    }
    task.start({ pool, tab }, !!pool && (tab === 'basic' || tab === 'members'))
  }
  const { confirm, dialog } = useConfirm()
  const { query: pools, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminPoolsPage(page),
    queryFn: (page) => apiFetch<Paged<PoolRow>>(pagedPath('/admin/pools', page)),
  })
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: qk.adminPools })

  const remove = useMutation({
    mutationFn: (code: string) =>
      apiFetch(`/admin/pools/${encodeURIComponent(code)}`, { method: 'DELETE' }),
    onSuccess: (_, code) => {
      if (editor?.item.pool?.pool_code === code) task.finish()
      toast.success(t('common:deleted'))
      invalidate()
    },
  })

  return (
    <div className="list-page">
      <PageHeader compact
        title={t('admin:poolsPageTitle')}
        description={visible ? undefined : t('admin:poolsDesc')}
        meta={!visible && pools.data && t('common:totalCount', { n: pools.data.total })}
        action={
          visible ? <Button variant="outline" onClick={() => task.setVisible(false)}>
            <ArrowLeft aria-hidden className="size-4" />{t('admin:workspaceBack')}
          </Button> : <Button onClick={() => open()}>
            <Plus aria-hidden className="size-4" />{t('admin:poolCreate')}
          </Button>
        }
      />
      {dialog}
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty} />
      <Tabs id="pools-tabs" variant="underline" ariaLabel={t('admin:poolsPageTitle')}
        active={!visible ? 'list' : editor?.item.pool ? 'edit' : 'create'} onChange={id => id === 'create' ? open() : task.setVisible(id === 'edit')}
        items={[
          { id: 'list', label: t('admin:workspacePoolList'), panelId: 'pools-list', icon: Layers },
          { id: 'create', label: t('admin:poolCreate'), icon: Plus, panelId: editor && !editor.item.pool ? 'pools-edit' : undefined, dirty: !editor?.item.pool && task.dirty },
          ...(editor?.item.pool && !editor.quick ? [{ id: 'edit', label: t('admin:poolEdit', { name: editor.item.pool.pool_code }), panelId: 'pools-edit', dirty: task.dirty }] : []),
        ]} />
      <TabPanel id="pools-list" labelledBy="pools-tabs-list" active={!visible} className="list-page-section">
      <ListState
        query={pools}
        skeleton={{ rows: 6, cols: 6 }}
        empty={
          <EmptyState
            hint={t('admin:poolsEmptyHint')}
            action={
              <Button variant="outline" onClick={() => open()}>
                <Plus className="h-4 w-4" />
                {t('admin:poolCreate')}
              </Button>
            }
          />
        }
      >
        <Table stickyHeader scrollResetKey={`${pager.offset}:${pager.limit}`}>
          <THead>
            <Tr>
              <Th>{t('admin:poolCode')}</Th>
              <Th>{t('admin:poolStrategy')}</Th>
              <Th>{t('common:description')}</Th>
              <Th numeric>{t('admin:poolChannels')}</Th>
              <Th>{t('admin:poolRefs')}</Th>
              <Th className="text-right">{t('common:actions')}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((p) => {
              const refs = p.group_count + p.key_count
              const rulesCount = p.policy?.rules?.length ?? 0
              const canaryPct = p.policy?.canary_percent ?? 0
              return (
                <Tr key={p.pool_code}>
                  <Td>
                    <span className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => open(p, 'basic')}
                        className="cursor-pointer rounded-sm text-left font-mono text-xs font-medium outline-none transition-[color,background-color,border-color] hover:text-primary-ink hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                      >
                        {p.pool_code}
                      </button>
                      {p.builtin && <Badge variant="muted">{t('admin:poolBuiltin')}</Badge>}
                      {(p.policy_version ?? 1) > 1 && (
                        <Badge variant="muted" className="font-mono text-[10px]">
                          {t('admin:poolPolicyVersion', { v: p.policy_version })}
                        </Badge>
                      )}
                    </span>
                  </Td>
                  <Td>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge
                        variant={
                          strategyOf(p.routing_strategy) === 'priority_weighted'
                            ? 'muted'
                            : 'default'
                        }
                      >
                        {t(STRATEGY_LABEL[strategyOf(p.routing_strategy)])}
                      </Badge>
                      {canaryPct > 0 && (
                        <Badge variant="default" className="text-[10px]">
                          {t('admin:poolPolicyCanaryBadge', { pct: canaryPct })}
                        </Badge>
                      )}
                      {rulesCount > 0 && (
                        <Badge variant="muted" className="text-[10px]">
                          {t('admin:poolPolicyRulesCount', { n: rulesCount })}
                        </Badge>
                      )}
                    </div>
                  </Td>
                  <Td className="max-w-64 truncate text-xs text-muted-foreground" title={p.description ?? undefined}>
                    {p.description ?? '—'}
                  </Td>
                  <Td numeric>
                    <button type="button" className="rounded px-1 py-1.5 font-medium text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                      aria-label={`${t('admin:poolTabMembers')} · ${p.pool_code}`} onClick={() => open(p, 'members')}>
                      {p.channel_count === 0 ? <Badge variant="destructive">{t('admin:poolNoChannel')}</Badge> : p.channel_count}
                    </button>
                  </Td>
                  <Td className="whitespace-nowrap text-xs text-muted-foreground">
                    {refs === 0
                      ? '—'
                      : t('admin:poolRefsDetail', {
                          groups: p.group_count,
                          keys: p.key_count,
                        })}
                  </Td>
                  <Td>
                    <div className="flex items-center justify-end">
                      <ActionGroup label={t('common:actions')}>
                        <IconButton
                          icon={Play}
                          label={t('admin:poolSimAction')}
                          onClick={() => open(p, 'simulate')}
                        />
                        <IconButton
                          icon={Pencil}
                          label={t('common:edit')}
                          onClick={() => open(p)}
                        />
                        <IconButton
                          icon={Trash2}
                          label={t('common:delete')}
                          tooltip={
                            p.builtin
                              ? t('admin:poolCannotDeleteBuiltin')
                              : refs > 0
                                ? t('admin:poolCannotDeleteInUse')
                                : task.dirty && editor?.item.pool?.pool_code === p.pool_code
                                  ? t('admin:workspaceResolveBeforeDelete') : undefined
                          }
                          variant="destructive"
                          disabled={refs > 0 || p.builtin || (task.dirty && editor?.item.pool?.pool_code === p.pool_code)}
                          onClick={() =>
                            confirm({
                              title: t('common:confirmDeleteTitle', { name: p.pool_code }),
                              description: t('admin:confirmPoolDelete'),
                              onConfirm: () => remove.mutate(p.pool_code),
                            })
                          }
                        />
                      </ActionGroup>
                    </div>
                  </Td>
                </Tr>
              )
            })}
          </TBody>
        </Table>
      </ListState>

      <Pagination {...pager} total={pools.data?.total} />
      </TabPanel>

      {editor && (
        <PoolDrawer
          key={editor.key}
          pool={editor.item.pool}
          initialTab={editor.item.tab}
          quick={editor.quick}
          active={visible}
          onExpand={task.expand}
          onDirtyChange={task.setDirty}
          onCancel={() => task.discard(task.finish)}
          onClose={task.finish}
          onDone={() => {
            toast.success(t('common:saved'))
            invalidate()
          }}
        />
      )}
    </div>
  )
}
