import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, Layers, Play, Settings2, SlidersHorizontal } from 'lucide-react'
import { useEffect, useId, useState, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { EditorSurface, type EditorModeProps } from '@/components/ui/workspace-panel'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { Input, Label } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { Select } from '@/components/ui/select'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { PoolPolicyEditor } from '@/features/pools/PoolPolicyEditor'
import { PoolReach } from '@/features/pools/PoolReach'
import { PoolSimulatePanel } from '@/features/pools/PoolSimulatePanel'
import {
  ROLE_LABEL,
  ROUTING_STRATEGIES,
  STRATEGY_HINT,
  STRATEGY_LABEL,
  emptyPolicy,
  normalizePolicyForSubmit,
  roleOf,
  strategyOf,
} from '@/features/pools/types'
import type { PoolDetail, PoolPolicy, PoolRow, RoutingStrategy } from '@/features/pools/types'
import { apiFetch } from '@/lib/api'
import { isMachineCode } from '@/lib/codes'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { poolOptions } from './pool-options'

export type PoolDrawerTab = 'basic' | 'policy' | 'members' | 'simulate'

function initialPolicyOf(pool: PoolRow | undefined): PoolPolicy {
  const base = emptyPolicy()
  const raw = pool?.policy
  return {
    ...base,
    ...raw,
    selection: { ...base.selection, ...raw?.selection },
    affinity: { ...base.affinity, ...raw?.affinity },
    failover: { ...base.failover, ...raw?.failover },
    guardrails: { ...base.guardrails, ...raw?.guardrails },
    quality: { ...base.quality, ...raw?.quality },
    canary_percent: raw?.canary_percent ?? 0,
    rules: raw?.rules ? raw.rules.map((r) => ({ ...r, when: { ...r.when }, apply: { ...r.apply } })) : [],
  }
}

interface PoolDrawerProps extends EditorModeProps {
  pool: PoolRow | undefined
  entry: PoolDrawerTab
  onCancel: () => void
  onDone: () => void
}

export function PoolDrawer({ pool, entry, onDone, onCancel, ...surface }: PoolDrawerProps) {
  const { t } = useTranslation()
  const tabsId = useId()
  const isEdit = pool !== undefined
  const [tab, setTab] = useState<PoolDrawerTab>(isEdit ? entry : 'basic')
  const [code, setCode] = useState(pool?.pool_code ?? '')
  const [description, setDescription] = useState(pool?.description ?? '')
  const [strategy, setStrategy] = useState<RoutingStrategy>(strategyOf(pool?.routing_strategy))
  const [policy, setPolicy] = useState<PoolPolicy>(() => initialPolicyOf(pool))

  // 全部池代码：查重新建的池代码、给条件规则的改道目标做候选
  const pools = useQuery(poolOptions())
  const detail = useQuery({
    queryKey: qk.poolDetail(pool?.pool_code ?? ''),
    queryFn: () => apiFetch<PoolDetail>(`/admin/pools/${encodeURIComponent(pool?.pool_code ?? '')}`),
    enabled: isEdit,
    staleTime: 15_000,
  })

  const allPoolCodes = (pools.data?.data ?? []).map((p) => p.pool_code)

  const codeExists = !isEdit && allPoolCodes.includes(code.trim())
  const codeInvalid = !isEdit && code.trim() !== '' && !isMachineCode(code)

  const save = useMutation({
    mutationFn: () => {
      return apiFetch<{ ok: boolean; policy_version: number }>('/admin/pools', {
        method: 'POST',
        body: {
          pool_code: code.trim(),
          description,
          routing_strategy: strategy,
          policy: normalizePolicyForSubmit(policy),
        },
      })
    },
    onSuccess: () => {
      onDone()
      surface.onClose()
    },
  })

  const tabItems = [
    { id: 'basic', label: t('admin:poolTabBasic'), icon: Settings2, panelId: `${tabsId}-panel-basic` },
    { id: 'members', label: t('admin:poolTabMembers'), icon: Layers,
      count: detail.data?.members?.length ?? pool?.channel_count, panelId: `${tabsId}-panel-members` },
  ]

  const snapshot = JSON.stringify([code, description, strategy, policy])
  const [initial] = useState(snapshot)
  const dirty = initial !== snapshot
  const members = useRef<HTMLDivElement>(null)
  const simulation = useRef<HTMLDivElement>(null)
  const jumpToSimulation = () => {
    const aside = simulation.current?.closest('aside')
    if (aside && aside.clientHeight < aside.scrollHeight) aside.scrollTop = 0
    const target = simulation.current?.querySelector('input')
    if (target && !window.matchMedia('(pointer: coarse)').matches) target.focus({ preventScroll: true })
    simulation.current?.scrollIntoView({ block: 'start' })
  }
  const destination = isEdit && surface.active && !surface.quick ? entry : undefined
  useEffect(() => {
    if (destination !== 'simulate' && destination !== 'members') return
    const frame = requestAnimationFrame(() => {
      if (destination === 'simulate') return jumpToSimulation()
      const summary = members.current?.querySelector('summary')
      summary?.focus({ preventScroll: true })
      summary?.scrollIntoView({ block: 'start' })
    })
    return () => cancelAnimationFrame(frame)
  }, [destination])
  return (
    <EditorSurface
      {...surface}
      id="pools-edit" labelledBy={isEdit ? 'pools-tabs-edit' : 'pools-tabs-create'} dataSlot="pool-workspace"
      icon={<SlidersHorizontal aria-hidden className="mt-1 size-5 text-primary-ink" />}
      dirty={dirty} expandLabel={t('admin:workspacePolicy')}
      title={pool ? t('admin:poolEdit', { name: pool.pool_code }) : t('admin:poolCreate')}
      description={t('admin:poolDrawerDesc')}
      quickLabel={t('admin:workspaceQuick')}
      busy={save.isPending}
      onEscape={onCancel}
      hint={dirty ? t('admin:regUnsaved') : undefined}
      wideAside={isEdit}
      headerAction={pool ? <Button variant="outline" className="max-md:min-h-11 pointer-coarse:min-h-11" onClick={jumpToSimulation}><Play aria-hidden className="size-4" />{t('admin:poolTabSimulate')}</Button> : undefined}
      aside={pool ? <div ref={simulation} className="@container/simulation min-w-0 @max-[55rem]/workspace:border-t @max-[55rem]/workspace:border-border/70 @max-[55rem]/workspace:pt-4">
        <PoolSimulatePanel poolCode={pool.pool_code} draftPolicy={policy} suggestedModels={detail.data?.models ?? []} />
      </div> : <GuidedSummaryCard title={t('admin:workspaceSummary')}>
        <GuidedSummaryRow label={t('admin:poolCode')} value={code || '—'} />
        <GuidedSummaryRow label={t('admin:poolStrategy')} value={t(STRATEGY_LABEL[strategy])} />
        <GuidedSummaryRow label={t('admin:poolCanaryPercent')} value={`${policy.canary_percent ?? 0}%`} />
      </GuidedSummaryCard>}
      quickFooter={tab === 'members' ? <Button variant="outline" onClick={onCancel}>{t('common:close')}</Button> : undefined}
      footer={
        <>
          <Button variant="ghost" disabled={save.isPending} onClick={onCancel}>{t('common:cancel')}</Button>
          <Button disabled={code.trim() === '' || codeExists || codeInvalid || save.isPending} loading={save.isPending} onClick={() => save.mutate()}>
            {t('common:save')}
          </Button>
        </>
      }
    >
      {surface.quick && <Tabs
        id={tabsId}
        items={tabItems}
        active={tab}
        onChange={(id) => setTab(id as PoolDrawerTab)}
        variant="underline"
        className="mb-4"
      />}

      <div role={surface.quick ? 'tabpanel' : undefined} id={`${tabsId}-panel-basic`}
        aria-labelledby={surface.quick ? `${tabsId}-basic` : undefined} hidden={surface.quick && tab !== 'basic'}>
        <div className="form-sections @container/pool-basic max-md:[&_:is(input,select)]:min-h-11 pointer-coarse:[&_:is(input,select)]:min-h-11">
          <FieldGroup
            title={t('common:basicInfo')}
            hint={isEdit ? undefined : t('admin:poolCodeHint')}
            className="gap-3 @min-[28rem]/pool-basic:grid @min-[28rem]/pool-basic:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] [&>div:first-child]:col-span-full"
          >
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="pool-code" className="text-[13px] leading-5 text-foreground">{t('admin:poolCode')}</Label>
              <Input
                id="pool-code"
                className="font-mono text-base md:text-sm"
                value={code}
                readOnly={isEdit}
                placeholder="stable"
                maxLength={32}
                aria-invalid={codeExists || codeInvalid}
                onChange={(e) => setCode(e.target.value)}
              />
              {codeExists && (
                <p role="alert" className="text-xs leading-5 text-destructive-ink">
                  {t('admin:poolCodeExists')}
                </p>
              )}
              {codeInvalid && (
                <p role="alert" className="text-xs leading-5 text-destructive-ink">
                  {t('admin:codeFormatInvalid', { max: 32 })}
                </p>
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="pool-desc" className="text-[13px] leading-5 text-foreground">{t('common:description')}</Label>
              <Input
                id="pool-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </FieldGroup>

          <FieldGroup title={t('admin:poolStrategy')} hint={t('admin:poolStrategyHint')} className="gap-3 border-border/70">
            <Select
              id="pool-strategy"
              aria-label={t('admin:poolStrategy')}
              className="w-full @min-[28rem]/pool-basic:max-w-60"
              value={strategy}
              onChange={(v) => setStrategy(strategyOf(v))}
              options={ROUTING_STRATEGIES.map((s) => ({ value: s, label: t(STRATEGY_LABEL[s]) }))}
            />
            <p className="text-xs leading-5 text-muted-foreground">{t(STRATEGY_HINT[strategy])}</p>
          </FieldGroup>

          {isEdit && <PoolReach poolCode={pool.pool_code} className="flex-row flex-wrap items-center gap-x-3 rounded-none border-0 bg-transparent p-0 leading-5 [overflow-wrap:anywhere] [&_span]:whitespace-normal" />}
        </div>
      </div>

      {destination === 'members' && (
        <div ref={members} className="mt-4 border-t border-border/70">
          <OptionalSection id="pool-members" title={t('admin:poolTabMembers')} summary="" hint={t('admin:poolMembersHint')} defaultOpen>
            <PoolMembers detail={detail} />
          </OptionalSection>
        </div>
      )}

      {!surface.quick && <div className="mt-4 space-y-3 border-t border-border/70 pt-4
        [&_[data-slot=field-group]]:gap-3 [&_[data-slot=field-group]]:border-border/70
        [&_label]:text-[13px] [&_label]:leading-5 [&_label]:text-foreground [&_p]:leading-5
        [&_:is(input:not([type=checkbox]),select)]:min-h-9 md:[&_:is(input:not([type=checkbox]),select)]:text-sm
        max-md:[&_:is(input:not([type=checkbox]),select)]:min-h-11 pointer-coarse:[&_:is(input:not([type=checkbox]),select)]:min-h-11">
        <h3 className="text-sm font-semibold text-foreground">{t('admin:poolTabPolicy')}</h3>
        <PoolPolicyEditor policy={policy} onChange={setPolicy} poolCodes={allPoolCodes} />
      </div>}

      {isEdit && surface.quick && (
        <TabPanel
          id={`${tabsId}-panel-members`}
          labelledBy={`${tabsId}-members`}
          active={tab === 'members'}
        >
          <div className="form-sections">
            <FieldGroup title={t('admin:poolTabMembers')} hint={t('admin:poolMembersHint')} className="gap-3">
              <PoolMembers detail={detail} />
            </FieldGroup>
          </div>
        </TabPanel>
      )}
    </EditorSurface>
  )
}

interface PoolMembersProps {
  detail: UseQueryResult<PoolDetail>
}

function PoolMembers({ detail }: PoolMembersProps) {
  const { t } = useTranslation()
  if (detail.isError) return <ErrorState message={describeError(detail.error)} onRetry={() => void detail.refetch()} />
  if (detail.isPending) return <LoadingState className="py-4" />
  const { members } = detail.data
  if (members.length === 0) {
    return (
      <EmptyState
        hint={t('admin:poolMembersEmpty')}
        action={
          <Link
            to="/admin/channels"
            className={buttonVariants({ variant: 'outline', className: 'max-md:min-h-11 pointer-coarse:min-h-11' })}
          >
            {t('admin:poolMembersGoChannels')}
            <ArrowUpRight className="size-4" aria-hidden />
          </Link>
        }
      />
    )
  }
  return (
    <ul className="divide-y divide-border/60 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
      {members.map((m) => {
        const role = roleOf(m.role)
        const enabledInPool = m.enabled !== false
        return (
          <li key={m.channel_id} className="flex min-w-0 flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Link
                to="/admin/channels"
                search={{ q: m.name }}
                className="inline-flex min-h-6 min-w-0 items-center gap-1 rounded-sm text-sm font-medium text-foreground outline-none hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                {m.name}
                <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              </Link>
              <span className="font-mono">{m.provider}</span>
              <Badge variant={role === 'canary' ? 'info' : 'muted'}>{t(ROLE_LABEL[role])}</Badge>
              {!enabledInPool && <Badge variant="warning">{t('admin:poolMemberDrained')}</Badge>}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
              <span>{t('admin:priority')} {m.priority_override ?? m.priority}</span>
              {m.weight_override !== null && <span>{t('admin:keyWeight')} {m.weight_override}</span>}
              <span>{t('admin:poolMemberKeyCount', { n: m.active_keys })}</span>
            </div>
            {m.tags && m.tags.length > 0 && (
              <div className="flex flex-wrap gap-x-2 gap-y-1 font-mono">
                {m.tags.map((tag) => <span key={tag}>#{tag}</span>)}
              </div>
            )}
            {m.model_filter && m.model_filter.length > 0 && (
              <p>{t('admin:poolMemberFilter', { models: m.model_filter.join(', ') })}</p>
            )}
          </li>
        )
      })}
    </ul>
  )
}
