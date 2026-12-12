import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, Layers, Play, Settings2, SlidersHorizontal } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { EmptyState, LoadingState } from '@/components/ui/state'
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

export function PoolDrawer({
  pool,
  initialTab = 'basic',
  onClose,
  onDone,
}: {
  pool: PoolRow | undefined
  initialTab?: PoolDrawerTab
  onClose: () => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  const tabsId = useId()
  const isEdit = pool !== undefined
  const [tab, setTab] = useState<PoolDrawerTab>(isEdit ? initialTab : 'basic')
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
      onClose()
    },
  })

  const tabItems = [
    { id: 'basic', label: t('admin:poolTabBasic'), icon: Settings2, panelId: `${tabsId}-panel-basic` },
    {
      id: 'policy',
      label: t('admin:poolTabPolicy'),
      icon: SlidersHorizontal,
      count: (policy.rules ?? []).length > 0 ? (policy.rules ?? []).length : undefined,
      panelId: `${tabsId}-panel-policy`,
    },
    ...(isEdit
      ? [
          {
            id: 'members',
            label: t('admin:poolTabMembers'),
            icon: Layers,
            count: detail.data?.members?.length ?? pool.channel_count,
            panelId: `${tabsId}-panel-members`,
          },
          {
            id: 'simulate',
            label: t('admin:poolTabSimulate'),
            icon: Play,
            panelId: `${tabsId}-panel-simulate`,
          },
        ]
      : []),
  ]

  return (
    <Drawer
      open
      size="lg"
      onClose={onClose}
      title={pool ? t('admin:poolEdit', { name: pool.pool_code }) : t('admin:poolCreate')}
      description={t('admin:poolDrawerDesc')}
      footer={
        tab === 'members' || tab === 'simulate' ? (
          <Button variant="ghost" onClick={onClose}>
            {t('common:close')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button
              disabled={code.trim() === '' || codeExists || codeInvalid || save.isPending}
              onClick={() => save.mutate()}
            >
              {t('common:save')}
            </Button>
          </>
        )
      }
    >
      <Tabs
        id={tabsId}
        items={tabItems}
        active={tab}
        onChange={(id) => setTab(id as PoolDrawerTab)}
        variant="underline"
        className="mb-4"
      />

      <TabPanel id={`${tabsId}-panel-basic`} labelledBy={`${tabsId}-basic`} active={tab === 'basic'}>
        <div className="form-sections">
          <FieldGroup title={t('common:basicInfo')} hint={t('admin:poolCodeHint')}>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pool-code">{t('admin:poolCode')}</Label>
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
                <p role="alert" className="text-xs text-destructive-ink">
                  {t('admin:poolCodeExists')}
                </p>
              )}
              {codeInvalid && (
                <p role="alert" className="text-xs text-destructive-ink">
                  {t('admin:codeFormatInvalid', { max: 32 })}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pool-desc">{t('common:description')}</Label>
              <Input
                id="pool-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </FieldGroup>

          <FieldGroup title={t('admin:poolStrategy')} hint={t('admin:poolStrategyHint')}>
            <Select
              id="pool-strategy"
              className="w-60"
              value={strategy}
              onChange={(v) => setStrategy(strategyOf(v))}
              options={ROUTING_STRATEGIES.map((s) => ({ value: s, label: t(STRATEGY_LABEL[s]) }))}
            />
            <p className="text-xs text-muted-foreground">{t(STRATEGY_HINT[strategy])}</p>
          </FieldGroup>

          {/* 编辑态就地看这个池给得出什么、哪些分组的池列表含它 */}
          {isEdit && <PoolReach poolCode={pool.pool_code} />}
        </div>
      </TabPanel>

      <TabPanel id={`${tabsId}-panel-policy`} labelledBy={`${tabsId}-policy`} active={tab === 'policy'}>
        <PoolPolicyEditor policy={policy} onChange={setPolicy} poolCodes={allPoolCodes} />
      </TabPanel>

      {isEdit && (
        <TabPanel
          id={`${tabsId}-panel-members`}
          labelledBy={`${tabsId}-members`}
          active={tab === 'members'}
        >
          <div className="form-sections">
            <FieldGroup title={t('admin:poolTabMembers')} hint={t('admin:poolMembersHint')}>
              {detail.isPending ? (
                <LoadingState className="py-4" />
              ) : (detail.data?.members?.length ?? 0) === 0 ? (
                <EmptyState
                  hint={t('admin:poolMembersEmpty')}
                  action={
                    <Link
                      to="/admin/channels"
                      className={buttonVariants({ variant: 'outline', size: 'sm' })}
                      onClick={onClose}
                    >
                      {t('admin:poolMembersGoChannels')}
                      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                    </Link>
                  }
                />
              ) : (
                <div className="flex flex-col gap-2">
                  {(detail.data?.members ?? []).map((m) => {
                    const role = roleOf(m.role)
                    const enabledInPool = m.enabled !== false
                    return (
                      <div
                        key={m.channel_id}
                        className="flex flex-col gap-1.5 rounded-md border border-border/80 bg-card px-3 py-2.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            to="/admin/channels"
                            search={{ q: m.name }}
                            className="inline-flex items-center gap-1 rounded-sm font-medium text-foreground outline-none hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                            onClick={onClose}
                          >
                            {m.name}
                            <ArrowUpRight className="h-3 w-3 opacity-60" aria-hidden />
                          </Link>
                        <Badge variant="muted" className="font-mono text-[10px]">
                          {m.provider}
                        </Badge>
                        <Badge variant={role === 'canary' ? 'default' : 'muted'} className="text-[10px]">
                          {t(ROLE_LABEL[role])}
                        </Badge>
                        {!enabledInPool && (
                          <Badge variant="destructive" className="text-[10px]">
                            {t('admin:poolMemberDrained')}
                          </Badge>
                        )}
                        <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                          P{m.priority_override ?? m.priority}
                          {m.weight_override !== null ? ` · W${m.weight_override}` : ''} ·{' '}
                          {m.active_keys} keys
                        </span>
                      </div>
                      {((m.tags && m.tags.length > 0) ||
                        (m.model_filter && m.model_filter.length > 0)) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          {(m.tags ?? []).map((tag) => (
                            <Badge key={tag} variant="muted" className="font-mono text-[10px]">
                              #{tag}
                            </Badge>
                          ))}
                          {m.model_filter && m.model_filter.length > 0 && (
                            <span className="font-mono">
                              filter: {m.model_filter.join(', ')}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
            </FieldGroup>
          </div>
        </TabPanel>
      )}

      {isEdit && (
        <TabPanel
          id={`${tabsId}-panel-simulate`}
          labelledBy={`${tabsId}-simulate`}
          active={tab === 'simulate'}
        >
          <PoolSimulatePanel
            poolCode={pool.pool_code}
            draftPolicy={policy}
            suggestedModels={detail.data?.models ?? []}
          />
        </TabPanel>
      )}
    </Drawer>
  )
}
