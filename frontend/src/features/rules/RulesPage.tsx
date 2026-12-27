import { Link } from '@tanstack/react-router'
import { ArrowLeft, Pencil, Percent, Plus, Power, PowerOff, Rocket, Trash2 } from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { ListState } from '@/components/ui/list-state'
import { EmptyState, LoadingState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { PageHeader } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { usePermission } from '@/hooks/use-auth'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { invalidatePublishedPricing } from '@/lib/invalidate'
import { STACKING_LABEL, TYPE_LABEL, WEEKDAY_LABEL } from '@/features/rules/types'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { pagedPath, usePagedQuery } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { qk } from '@/lib/query-keys'
import { useConfirm } from '@/components/ui/confirm'
import type { RuleRow } from '@/features/rules/types'

const RuleWorkspace = lazy(() =>
  import('@/features/rules/RuleDrawer').then((mod) => ({ default: mod.RuleWorkspace })),
)

/// 计费规则页（阶梯 / 时段 / 折扣 / 加价）。
///
/// 规则是叠在模型倍率与分组倍率之上的第三层，独立成页：它有自己的生命周期
/// （上线、下线、复用），与"模型值多少钱"不是同一个决策。
export function RulesPage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const can = usePermission()
  const canWrite = can('pricing.write')
  const canPublish = can('pricing.publish')
  const task = useWorkspaceEditor<RuleRow | undefined>()
  const { editor, visible } = task
  const [draftCode, setDraftCode] = useState('')
  const [saving, setSaving] = useState(false)
  const open = (rule?: RuleRow) => {
    if (editor && editor.item?.rule_code === rule?.rule_code) {
      task.setVisible(true)
      return
    }
    if (canWrite) task.start(rule, false)
  }
  const [pendingPublish, setPendingPublish] = useState(false)
  const { confirm, dialog } = useConfirm()
  const { query: rules, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminPricingRulesPage(page),
    queryFn: (page) => apiFetch<Paged<RuleRow>>(pagedPath('/admin/pricing/rules', page)),
  })
  const invalidate = () => queryClient.invalidateQueries({ queryKey: qk.adminPricingRules })
  const changed = (code?: string) => {
    if (code === undefined || editor?.item?.rule_code === code) task.finish()
    setPendingPublish(true)
    toast.warning(t('admin:requiresPublish'))
    return invalidate()
  }
  const publish = useMutation({
    mutationFn: () => apiFetch<{ epoch: number }>('/admin/pricing/publish', { method: 'POST', body: {} }),
    onSuccess: (r) => {
      setPendingPublish(false)
      toast.success(t('admin:publishedEpoch', { epoch: r.epoch }))
      void invalidatePublishedPricing(queryClient)
      return invalidate()
    },
  })
  const requestPublish = () => confirm({
    title: t('admin:rulesPublishNow'),
    description: t('admin:workspacePublishCheck'),
    confirmLabel: t('admin:rulesPublishNow'),
    tone: 'default',
    onConfirm: () => publish.mutate(),
  })
  const remove = useMutation({
    mutationFn: (code: string) =>
      apiFetch(`/admin/pricing/rules/${encodeURIComponent(code)}`, { method: 'DELETE' }),
    onSuccess: (_, code) => changed(code),
  })
  const toggle = useMutation({
    mutationFn: (arg: { code: string; enabled: boolean }) =>
      apiFetch(`/admin/pricing/rules/${encodeURIComponent(arg.code)}/toggle`, {
        method: 'POST',
        body: { enabled: arg.enabled },
      }),
    onSuccess: (_, { code }) => changed(code),
  })
  const busy = saving || remove.isPending || toggle.isPending || publish.isPending
  const selectTab = (id: string) => {
    if (busy) return
    if (id === 'create') open()
    else task.setVisible(id === 'edit')
  }

  /// 参数列人话化。此前直接 JSON.stringify(params)，运营看到的是
  /// {"min_monthly_tokens":100,"multiplier":"0.9"}——要读懂得先知道字段名。
  const describeParams = (r: RuleRow) => {
    const p = r.params
    const mult = typeof p.multiplier === 'string' ? p.multiplier : String(p.multiplier ?? '1')
    if (r.rule_type === 'volume') {
      const conds: string[] = []
      if (Number(p.min_monthly_tokens ?? 0) > 0) {
        conds.push(t('admin:paramsVolumeTokens', { n: String(p.min_monthly_tokens) }))
      }
      if (Number(p.min_monthly_spend_micro ?? 0) > 0) {
        conds.push(
          t('admin:paramsVolumeSpend', {
            usd: String(Number(p.min_monthly_spend_micro) / 1_000_000),
          }),
        )
      }
      return t('admin:paramsVolume', { conds: conds.join(' + '), mult })
    }
    if (r.rule_type === 'time_based') {
      const hhmm = (v: unknown) => {
        const m = Number(v ?? 0)
        return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
      }
      const days = Array.isArray(p.weekdays)
        ? (p.weekdays as number[])
            .filter((d) => d >= 0 && d <= 6)
            .map((d) => t(WEEKDAY_LABEL[d]))
            .join('')
        : null
      const window = t('admin:paramsTime', {
        from: hhmm(p.start_minute),
        to: hhmm(p.end_minute),
        mult,
      })
      return days === null ? window : `${t('admin:paramsWeekdays', { days })} ${window}`
    }
    return t('admin:paramsMult', { mult })
  }
  /// 非缺省叠加语义在类型列旁挂标签——排他/最优规则不标出来，
  /// 运营对着"两条都启用却只生效一条"会以为是 bug。
  const stackingBadge = (r: RuleRow) => {
    const raw = r.params.stacking_mode
    if (typeof raw !== 'string' || raw === 'stackable') return null
    const key = STACKING_LABEL[raw as keyof typeof STACKING_LABEL]
    return key === undefined ? null : (
      <Badge variant="warning" className="min-h-5 py-0" title={t(key)}>
        <span className="truncate">{t(key)}</span>
      </Badge>
    )
  }
  const describeScope = (s: RuleRow['scope']) => {
    const parts: string[] = []
    if (s.groups?.length) parts.push(t('admin:scopeGroups', { list: s.groups.join(', ') }))
    if (s.models?.length) parts.push(t('admin:scopeModels', { list: s.models.join(', ') }))
    if (s.users?.length) parts.push(t('admin:scopeUsers', { n: s.users.length }))
    return parts.length === 0 ? t('admin:scopeAll') : parts.join(' · ')
  }

  return (
    <div className="list-page">
      <PageHeader
        title={t('admin:rulesTitle')}
        className={visible ? 'flex-row items-center justify-between gap-2' : undefined}
        description={visible ? undefined : t('admin:rulesHint')}
        meta={!visible && rules.data && t('common:totalCount', { n: rules.data.total })}
        action={visible ? <Button variant="outline" disabled={saving} onClick={() => task.setVisible(false)}>
          <ArrowLeft aria-hidden className="size-4" />{t('admin:workspaceBack')}
        </Button> : (
          <div className="flex flex-wrap items-center gap-2">
            {!pendingPublish && <Button variant="outline" disabled={!canPublish || busy} loading={publish.isPending} onClick={requestPublish}>
              {!publish.isPending && <Rocket aria-hidden className="size-4" />}
              {t('admin:rulesPublishNow')}
            </Button>}
            {canWrite && <Button disabled={busy} onClick={() => open()}>
              <Plus aria-hidden className="size-4" />{t('admin:ruleCreate')}
            </Button>}
          </div>
        )}
      />
      {dialog}
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty} />
      <Tabs id="rules-tabs" variant="underline" ariaLabel={t('admin:rulesTitle')}
        active={!visible ? 'list' : editor?.item ? 'edit' : 'create'} onChange={selectTab}
        items={[
          { id: 'list', label: t('admin:workspaceRuleList'), icon: Percent, panelId: 'rules-list' },
          ...(canWrite ? [{ id: 'create', label: t('admin:ruleCreate'), icon: Plus,
            panelId: editor && !editor.item ? 'rules-edit' : undefined, dirty: !editor?.item && task.dirty }] : []),
          ...(editor?.item ? [{ id: 'edit', label: t('admin:ruleEdit', { code: editor.item.rule_code }),
            panelId: 'rules-edit', dirty: task.dirty }] : []),
        ]} />
      <TabPanel id="rules-list" labelledBy="rules-tabs-list" active={!visible} className="list-page-section">
      {pendingPublish && (
        <Alert
          tone="warning"
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Link to="/admin/pricing" className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
                {t('admin:rulesGoPricing')}
              </Link>
              <Button size="sm" disabled={!canPublish || busy} loading={publish.isPending} onClick={requestPublish}>
                {t('admin:rulesPublishNow')}
              </Button>
            </div>
          }
        >
          {t('admin:rulesPendingPublishHint')}
        </Alert>
      )}
      <ListState
        query={rules}
        skeleton={{ rows: 6, cols: canWrite ? 7 : 6 }}
        empty={
          <EmptyState
            hint={t('admin:rulesEmptyHint')}
            action={canWrite ? (
              <Button variant="outline" disabled={busy} onClick={() => open()}>
                <Plus aria-hidden className="size-4" />{t('admin:ruleCreate')}
              </Button>
            ) : undefined}
          />
        }
      >
        <Table
          stickyHeader
          className="min-w-[68rem] table-fixed"
          aria-label={t('admin:rulesTitle')}
          scrollResetKey={`${pager.offset}:${pager.limit}`}
          aria-busy={rules.isFetching}
        >
          <colgroup>
            <col className="w-76" />
            <col className="w-40" />
            <col />
            <col />
            <col className="w-20" />
            <col className="w-24" />
            {canWrite && <col className="w-40 md:w-32" />}
          </colgroup>
          <THead>
            <Tr>
              <Th>{t('admin:ruleCode')}</Th>
              <Th>{t('admin:ruleType')}</Th>
              <Th>{t('admin:ruleParams')}</Th>
              <Th>{t('admin:ruleScope')}</Th>
              <Th numeric>{t('admin:priority')}</Th>
              <Th className="text-center">{t('common:status')}</Th>
              {canWrite && <Th className="text-right">{t('common:actions')}</Th>}
            </Tr>
          </THead>
          <TBody>
            {rows.map((r) => {
              const conflict = task.dirty && draftCode === r.rule_code
              const params = describeParams(r)
              const scope = describeScope(r.scope)
              const typeKey = TYPE_LABEL[r.rule_type as keyof typeof TYPE_LABEL]
              return (
                <Tr key={r.rule_code}>
                  <Td className="truncate font-mono text-xs font-medium" title={r.rule_code}>
                    {canWrite ? <button
                      type="button"
                      disabled={busy}
                      onClick={() => open(r)}
                      className="max-w-full cursor-pointer truncate rounded-sm text-left outline-none transition-[color] hover:text-primary-ink hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                    >
                      {r.rule_code}
                    </button> : r.rule_code}
                  </Td>
                  <Td>
                    <div className="flex min-w-0 flex-col items-start gap-0.5">
                      <Badge className="min-h-5 py-0">
                        {typeKey === undefined ? r.rule_type : t(typeKey)}
                      </Badge>
                      {stackingBadge(r)}
                    </div>
                  </Td>
                  <Td title={params}>
                    <span className="line-clamp-2 [overflow-wrap:anywhere]">{params}</span>
                  </Td>
                  <Td className="text-xs text-muted-foreground" title={scope}>
                    <span className="line-clamp-2 [overflow-wrap:anywhere]">{scope}</span>
                  </Td>
                  <Td numeric>{r.priority}</Td>
                  <Td className="text-center">
                    <Badge dot variant={r.enabled ? 'success' : 'muted'}>
                      {r.enabled ? t('common:enabled') : t('common:disabled')}
                    </Badge>
                  </Td>
                  {canWrite && <Td>
                    <div className="flex items-center justify-end gap-0.5">
                      <ActionGroup label={t('common:actions')}>
                        <IconButton icon={Pencil} label={t('common:edit')} disabled={busy} onClick={() => open(r)} />
                        <IconButton
                          icon={r.enabled ? PowerOff : Power}
                          label={r.enabled ? t('common:disabled') : t('common:enabled')}
                          disabled={busy || conflict}
                          tooltip={conflict ? t('common:unsavedLeaveTitle') : undefined}
                          onClick={() => toggle.mutate({ code: r.rule_code, enabled: !r.enabled })}
                        />
                        <IconButton
                          icon={Trash2}
                          label={t('common:delete')}
                          variant="destructive"
                          disabled={busy || conflict}
                          tooltip={conflict ? t('admin:workspaceResolveBeforeDelete') : undefined}
                          onClick={() => confirm({
                            title: t('common:confirmDeleteTitle', { name: r.rule_code }),
                            description: t('admin:confirmRuleDelete'),
                            onConfirm: () => remove.mutate(r.rule_code),
                          })}
                        />
                      </ActionGroup>
                    </div>
                  </Td>}
                </Tr>
              )
            })}
          </TBody>
        </Table>
      </ListState>
      <Pagination {...pager} total={rules.data?.total} />
      </TabPanel>
      {editor && (
        <Suspense fallback={<LoadingState />}>
          <RuleWorkspace
            key={editor.key}
            initial={editor.item}
            active={visible}
            writable={canWrite}
            onCodeChange={setDraftCode}
            onDirtyChange={task.setDirty}
            onBusyChange={setSaving}
            onCancel={() => task.discard(task.finish)}
            onDone={() => { void changed() }}
          />
        </Suspense>
      )}
    </div>
  )
}
