import { lazy, Suspense } from 'react'
import { Link } from '@tanstack/react-router'
import { ArrowLeft, Package, Pencil, Plus, Trash2 } from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { usePermission } from '@/hooks/use-auth'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ListState } from '@/components/ui/list-state'
import { EmptyState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { PageHeader } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'

const PlanDrawer = lazy(() =>
  import('@/features/plans/PlanDrawer').then((mod) => ({ default: mod.PlanDrawer })),
)
import { pagedPath, usePagedQuery } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { useConfirm } from '@/components/ui/confirm'

interface PlanRow {
  id: number
  plan_code: string
  display_name: string
  kind: 0 | 1
  grant_micro: number
  group_code: string | null
  balance_valid_days: number | null
  price_micro: number
  period: 1 | 2 | 3 | 4 | null
  window_hours: number | null
  weekly_quota_micro: number | null
  duration_days: number | null
  sort_order: number
  description: string | null
  status: number
  code_count: number
  active_subscribers: number
}

/// 套餐页。
///
/// 套餐是可复用的模板（发多少额度、进哪个分组、余额多久过期），兑换码只是它的
/// 分发载体，故与兑换码分开：改套餐会影响后续所有引用它的码。
export function PlansPage() {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const can = usePermission()
  const canEdit = can('user.balance_adjust')
  const canDelete = can('user.balance_adjust')
  const hasActions = canEdit || canDelete
  const task = useWorkspaceEditor<PlanRow | undefined>()
  const { editor, visible } = task
  const open = (plan?: PlanRow, quick = plan?.kind === 0) => {
    if (editor && editor.item?.plan_code === plan?.plan_code && (!quick || task.dirty)) {
      task.setVisible(true)
      return
    }
    if (canEdit) task.start(plan, quick)
  }
  const priceLabel = (plan: PlanRow) => plan.price_micro > 0
    ? formatMoney(plan.price_micro, i18n.language) : t('admin:planPriceNotForSale')
  const hasDraft = (plan: PlanRow) => task.dirty && editor?.item?.plan_code === plan.plan_code
  const { confirm, dialog } = useConfirm()
  const { query: plans, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminPlansPage(page),
    queryFn: (page) => apiFetch<Paged<PlanRow>>(pagedPath('/admin/plans', page)),
  })
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: qk.adminPlans })

  const remove = useMutation({
    mutationFn: (code: string) =>
      apiFetch(`/admin/plans/${encodeURIComponent(code)}`, { method: 'DELETE' }),
    onSuccess: (_, code) => {
      if (editor?.item?.plan_code === code) task.finish()
      toast.success(t('common:deleted'))
      invalidate()
    },
  })

  return (
    <div className="list-page">
      <PageHeader
        title={t('admin:planListTitle')}
        className={visible ? 'flex-row items-center justify-between gap-2' : undefined}
        description={visible || !canEdit ? undefined : t('admin:planHint')}
        meta={!visible && plans.data && t('common:totalCount', { n: plans.data.total })}
        action={visible ? (
          <Button variant="outline" onClick={() => task.setVisible(false)}>
            <ArrowLeft aria-hidden className="size-4" />{t('admin:workspaceBack')}
          </Button>
        ) : canEdit ? (
          <Button onClick={() => open()}>
            <Plus aria-hidden className="size-4" />{t('admin:planCreate')}
          </Button>
        ) : undefined}
      />
      {dialog}
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty} />
      <Tabs id="plans-tabs" variant="underline" ariaLabel={t('admin:planListTitle')}
        active={!visible ? 'list' : editor?.item ? 'edit' : 'create'}
        onChange={id => id === 'create' ? open() : task.setVisible(id === 'edit')}
        items={[
          { id: 'list', label: t('admin:workspacePlanList'), panelId: 'plans-list', icon: Package },
          ...(canEdit ? [{ id: 'create', label: t('admin:planCreate'), icon: Plus,
            panelId: editor && !editor.item ? 'plans-edit' : undefined, dirty: !editor?.item && task.dirty }] : []),
          ...(editor?.item && !editor.quick ? [{ id: 'edit', label: t('admin:planEdit', { code: editor.item.plan_code }),
            panelId: 'plans-edit', dirty: task.dirty }] : []),
        ]} />
      <TabPanel id="plans-list" labelledBy="plans-tabs-list" active={!visible} className="list-page-section">
      <ListState
        query={plans}
        skeleton={{ rows: 6, cols: hasActions ? 10 : 9 }}
        empty={
          <EmptyState
            hint={t('admin:plansEmptyHint')}
            action={canEdit ? (
              <Button variant="outline" onClick={() => open()}>
                <Plus aria-hidden className="size-4" />{t('admin:planCreate')}
              </Button>
            ) : undefined}
          />
        }
      >
        <Table stickyHeader scrollResetKey={`${pager.offset}:${pager.limit}`}>
          <THead>
            <Tr>
              <Th>{t('admin:planCode')}</Th>
              <Th>{t('portal:planName')}</Th>
              <Th>{t('admin:planKind')}</Th>
              <Th numeric>{t('admin:planGrant')}</Th>
              <Th numeric>{t('admin:planPrice')}</Th>
              <Th>{t('portal:group')}</Th>
              <Th numeric>{t('admin:planValidDays')}</Th>
              <Th numeric>{t('admin:planCodeCount')}</Th>
              <Th numeric>{t('admin:planSubscribers')}</Th>
              {hasActions && <Th className="text-right">{t('common:actions')}</Th>}
            </Tr>
          </THead>
          <TBody>
            {rows.map((p) => (
              <Tr key={p.id}>
                <Td className="font-mono text-xs font-medium">
                  {canEdit ? <button
                    type="button"
                    className="cursor-pointer rounded-sm text-left outline-none hover:text-primary-ink hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                    onClick={() => open(p)}
                  >
                    {p.plan_code}
                  </button> : p.plan_code}
                </Td>
                <Td className="font-medium">{p.display_name}</Td>
                <Td>
                  <Badge variant={p.kind === 1 ? 'default' : 'muted'}>
                    {t(`admin:planKind_${p.kind}`)}
                  </Badge>
                </Td>
                <Td numeric>
                  <div>
                    {formatMoney(p.grant_micro, i18n.language)}
                    {p.kind === 1 && p.period !== null && (
                      <span className="text-xs text-muted-foreground">
                        {' / '}
                        {p.period === 4
                          ? t('admin:planPeriodHours', { hours: p.window_hours ?? 5 })
                          : t(`admin:planPeriod_${p.period}`)}
                      </span>
                    )}
                  </div>
                  {p.kind === 1 && p.weekly_quota_micro != null && (
                    <div className="text-[11px] text-muted-foreground">
                      {t('admin:planWeeklyCapShort', {
                        amount: formatMoney(p.weekly_quota_micro, i18n.language),
                      })}
                    </div>
                  )}
                </Td>
                <Td numeric>
                  {p.kind !== 1 ? '—' : canEdit ? (
                    <button type="button" title={t('admin:workspaceQuickPrice')} aria-description={t('admin:workspaceQuickPrice')}
                      onClick={() => open(p, true)}
                      className="-mx-1 cursor-pointer rounded px-1 py-1.5 font-medium tabular-nums underline decoration-muted-foreground/40 decoration-dotted underline-offset-4 hover:bg-primary-subtle hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-ring">
                      {priceLabel(p)}
                    </button>
                  ) : priceLabel(p)}
                </Td>
                <Td>
                  {p.group_code ? (
                    <Link to="/admin/groups" className="rounded-sm font-mono text-xs text-primary-ink outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
                      {p.group_code}
                    </Link>
                  ) : (
                    '—'
                  )}
                </Td>
                <Td numeric>{p.kind === 1 ? p.duration_days : p.balance_valid_days ?? '—'}</Td>
                <Td numeric>
                  {p.code_count > 0 ? (
                    <Link to="/admin/codes" className="rounded-sm tabular-nums text-primary-ink outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
                      {p.code_count}
                    </Link>
                  ) : (
                    p.code_count
                  )}
                </Td>
                <Td numeric>{p.kind === 1 ? p.active_subscribers : '—'}</Td>
                {hasActions && <Td>
                  <div className="flex items-center justify-end">
                    <ActionGroup label={t('common:actions')}>
                      {canEdit && <IconButton icon={Pencil} label={t('common:edit')} onClick={() => open(p)} />}
                      {canDelete && <IconButton
                        icon={Trash2}
                        label={t('common:delete')}
                        variant="destructive"
                        disabled={remove.isPending || hasDraft(p)}
                        tooltip={hasDraft(p) ? t('admin:workspaceResolveBeforeDelete') : undefined}
                        onClick={() => confirm({
                          title: t('common:confirmDeleteTitle', { name: p.plan_code }),
                          description: t('common:confirmPlanDelete'),
                          onConfirm: () => remove.mutate(p.plan_code),
                        })}
                      />}
                    </ActionGroup>
                  </div>
                </Td>}
              </Tr>
            ))}
          </TBody>
        </Table>
      </ListState>
      <Pagination {...pager} total={plans.data?.total} />
      </TabPanel>

      {editor && (
        <Suspense fallback={null}>
          <PlanDrawer
            key={editor.key}
            initial={editor.item}
            writable={canEdit}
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
        </Suspense>
      )}
    </div>
  )
}
