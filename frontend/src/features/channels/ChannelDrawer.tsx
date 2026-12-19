import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/channels/types'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EditorSurface, type EditorModeProps } from '@/components/ui/workspace-panel'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { toast } from '@/components/ui/toast'
import { ProviderMark } from '@/features/channels/ProviderChip'
import { channelSettingsForSave, costMilliToRatio } from '@/features/channels/types'
import type { PoolDraft } from '@/features/channels/PoolMembership'
import { configuredModelsOptions } from '@/features/models/configured-models'
import { ApiError, apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { maskChannelName } from '@/lib/mask'
import { qk } from '@/lib/query-keys'
import { BehaviorSection, behaviorSettingsValid, type BehaviorIssue } from './drawer/BehaviorSection'
import type { KeyDraft } from './drawer/key-panels'
import { ConnectionSection } from './drawer/ConnectionSection'
import { ModelsSection } from './drawer/ModelsSection'
import { ScheduleSection } from './drawer/ScheduleSection'
import { useChannelForm } from './drawer/use-channel-form'
import { EDIT_TABS, useChannelNavigation, type ChannelEditFocus, type EditTab, type EditTarget } from './drawer/use-channel-navigation'

export type { ChannelEditFocus } from './drawer/use-channel-navigation'

export function ChannelDrawer({
  channel,
  focus,
  jump,
  onDone,
  onCancel,
  ...surface
}: EditorModeProps & {
  channel: ChannelRow
  focus?: ChannelEditFocus
  jump?: { focus: ChannelEditFocus }
  onDone: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const { quick } = surface
  const [initial] = useState(channel)
  const f = useChannelForm(initial)
  const {
    form,
    account,
    authorization,
    costMilli,
    models,
    setModels,
    credential,
    setCredential,
    oauthInput,
    rotationKeyId,
    settings,
    controlValid,
    concurrencyValid,
    priority,
    endpointValid,
    setUnknownModels,
  } = f
  const tabsId = useId()
  const { body, tab, selectTab, go } = useChannelNavigation(quick, focus, jump)
  const [behaviorIssue, setBehaviorIssue] = useState<BehaviorIssue | null>(() => behaviorSettingsValid(settings) ? null : 'codes')
  const [modelMappingValid, setModelMappingValid] = useState(true)
  const [poolDraft, setPoolDraft] = useState<PoolDraft>()
  const [egressDirty, setEgressDirty] = useState(false)
  const [keyDrafts, setKeyDrafts] = useState<KeyDraft[]>([])
  const configuration = {
    name: form.name,
    api_base: form.api_base,
    models,
    model_mapping: f.modelMapping,
    priority: priority ?? 0,
    settings: channelSettingsForSave(settings),
    trust_upstream_usage: f.trustUsage,
    cost_milli: costMilli ?? undefined,
  }
  const [baseline, setBaseline] = useState(configuration)
  const [cleanupPending, setCleanupPending] = useState(() => Boolean(initial.settings?.account_control?.usage || (initial.settings && 'proxy_url' in initial.settings)))
  const { account_control: controls, api_version, aws_region, ...behavior } = configuration.settings
  const { account_control: originalControls, api_version: originalVersion, aws_region: originalRegion, ...originalBehavior } = baseline.settings
  const mappingChanged = Object.keys(f.modelMapping).length !== Object.keys(baseline.model_mapping).length
    || Object.entries(f.modelMapping).some(([key, value]) => baseline.model_mapping[key] !== value)
  const controlsChanged = JSON.stringify(controls) !== JSON.stringify(originalControls)
  const connectionChanged = api_version !== originalVersion || aws_region !== originalRegion
  const modelsChanged = JSON.stringify(models) !== JSON.stringify(baseline.models)
  const changed = {
    conn: form.name !== baseline.name || form.api_base !== baseline.api_base || connectionChanged,
    models: mappingChanged || modelsChanged,
    sched: configuration.priority !== baseline.priority || costMilli !== baseline.cost_milli || controlsChanged,
    behavior: f.trustUsage !== baseline.trust_upstream_usage || JSON.stringify(behavior) !== JSON.stringify(originalBehavior),
  }
  const mainDirty = Object.values(changed).some(Boolean) || priority === null || !controlValid || (!quick && (!modelMappingValid || behaviorIssue !== null))
  const limitPatch: Record<string, unknown> = {}
  if (focus === 'limits') {
    for (const key of ['local_tokens', 'local_cost', 'quota_limits'] as const) {
      if (JSON.stringify(controls?.[key]) === JSON.stringify(originalControls?.[key])) continue
      limitPatch[key] = controls?.[key] ?? null
      if (key === 'quota_limits') limitPatch.quota_aware = false
    }
  }
  const quickPatch = focus === 'schedule' ? {
    ...(configuration.priority !== baseline.priority && { priority: configuration.priority }),
    ...(costMilli !== baseline.cost_milli && { cost_milli: configuration.cost_milli }),
  } : focus === 'models' ? { models } : focus === 'limits'
    ? { settings_patch: { account_control: limitPatch } }
    : { settings_patch: { allowed_clients: configuration.settings.allowed_clients ?? null } }
  const group = `channel:${channel.id}`
  const actionId = `${group}:settings`
  const save = useMutation({
    mutationFn: (values: typeof configuration) => apiFetch(`/admin/channels/${channel.id}`, {
      method: 'PATCH',
      body: quick ? quickPatch : {
        ...values,
        model_mapping: mappingChanged ? values.model_mapping : undefined,
        trust_upstream_usage: values.trust_upstream_usage !== baseline.trust_upstream_usage ? values.trust_upstream_usage : undefined,
      },
    }),
    onSuccess: (_, values) => {
      setBaseline(values)
      if (!quick && cleanupPending) {
        f.setSettings(values.settings)
        setCleanupPending(false)
      }
      toast(t(quick ? 'common:saved' : 'admin:channelSettingsSaved'), {
        tone: 'success', action: actionId,
        save: quick ? undefined : { group, label: t('admin:channelSaveLabel') },
      })
      onDone()
      if (quick) surface.onClose()
    },
    onError: err => { toast(describeError(err), { tone: 'error', action: actionId }) },
  })

  const rotate = useMutation({
    mutationFn: () =>
      apiFetch(`/admin/channels/${channel.id}/credential`, {
        method: 'POST',
        body: {
          credential,
          ...(Boolean(authorization?.access_token_prefix) &&
          oauthInput === 'import' &&
          rotationKeyId !== undefined
            ? { channel_key_id: rotationKeyId }
            : {}),
        },
      }),
    onSuccess: () => {
      setCredential('')
      toast.success(t('admin:credentialRotated'))
      onDone()
    },
  })

  const discover = useMutation({
    mutationFn: async () => {
      const found = await queryClient.fetchQuery({
        queryKey: qk.channelModels(channel.id),
        queryFn: () => apiFetch<{ models: string[] }>(`/admin/channels/${channel.id}/fetch-models`),
        // 点「拉取」就是要问上游当下的模型：不吃全局 20 秒缓存，否则刚轮换完凭据再拉还是旧列表
        staleTime: 0,
      })
      const priced = await queryClient
        .fetchQuery(configuredModelsOptions())
        .then((list) => new Set(list.data.map((model) => model.model_name)))
        .catch(() => null)
      return {
        found: found.models,
        unknown: priced === null ? [] : found.models.filter((name) => !priced.has(name)),
      }
    },
    onSuccess: ({ found, unknown }) => {
      const added = found.filter((name) => !models.includes(name))
      setModels((current) => [...current, ...found.filter((name) => !current.includes(name))])
      setUnknownModels(unknown)
      toast.success(t('admin:discovered', { n: found.length, added: added.length }))
    },
    onError: (err) =>
      toast.error(
        err instanceof ApiError && err.param === 'upstream_models_not_json'
          ? t('admin:discoverNotJson')
          : describeError(err),
      ),
  })

  type Destination = EditTarget & { label: string; rotate?: boolean }
  const errors: Destination[] = []
  if (!form.name.trim()) errors.push({ tab: 'conn', selector: '#d-name', label: t('admin:channelName') })
  if (!endpointValid) errors.push({ tab: 'conn', selector: '#d-base', label: t('admin:apiBase') })
  if (priority === null) errors.push({ tab: 'sched', selector: '#d-priority', label: t('admin:priority') })
  if (costMilli === null) errors.push({ tab: 'sched', selector: '#d-cost', label: t('admin:channelCostMilli') })
  if (!controlValid || !concurrencyValid) errors.push({
    tab: 'sched', label: t('admin:groupSchedule'),
    selector: ':is(#channel-quota-limits, #channel-limits, #channel-authorization-options) [aria-invalid=true]',
  })
  const labelsByIssue = {
    codes: t('admin:channelStatusCodes'), routes: t('admin:advancedRoutes'),
    headers: t('admin:extraHeaders'), inject: t('admin:injectFields'),
  }
  if (!modelMappingValid) errors.push({ tab: 'models', selector: '#channel-model-mapping [aria-invalid=true]', label: t('admin:channelModelMapping') })
  if (behaviorIssue) errors.push({ tab: 'behavior', selector: '#channel-behavior-options [aria-invalid=true]', label: labelsByIssue[behaviorIssue] })
  const pending: Destination[] = []
  if (credential !== '') pending.push({ tab: 'conn', selector: '#d-cred', label: t('admin:groupCredential'), rotate: true })
  if (egressDirty) pending.push({ tab: 'conn', selector: '[data-channel-save=egress]', label: t('admin:egressTitle') })
  if (poolDraft?.dirty) pending.push({ tab: 'models', selector: '[data-channel-save=pools]', label: t('admin:poolMembership') })
  const key = keyDrafts.find(item => item.issue) ?? keyDrafts[0]
  let keyError: Destination | undefined
  if (key) {
    const field = key.issue ? t(key.issue === 'weight' ? 'admin:keyWeight' : 'admin:keyConcurrency') : t('admin:channelKeyOptions')
    const section = channel.keys.length > 1 ? t('admin:channelKeyLabel', { id: key.id, field }) : field
    const destination: Destination = {
      tab: 'sched',
      label: keyDrafts.length > 1 && !key.issue ? t('admin:channelKeyMore', { section, n: keyDrafts.length }) : section,
      selector: key.issue ? `#${key.issue === 'weight' ? 'kw' : 'kc'}-${key.id}` : `#channel-key-options-${key.id} [data-channel-save=keys]`,
    }
    if (key.issue) keyError = destination
    pending.push(destination)
  }
  const quickValid = focus === 'schedule' ? costMilli !== null && priority !== null
    : focus === 'limits' ? controlValid : true
  const name = maskChannelName(channel.name, channel.keys.map(k => k.account_label))
  const title = t('admin:editChannel', { name })
  const separate = quick && (focus === 'pools' || focus === 'egress' || focus === 'keys')
  const quickTitle = {
    pools: t('admin:poolMembership'), egress: t('admin:egressTitle'), models: t('admin:groupModels'),
    keys: t('admin:channelKeys'), schedule: t('admin:channelScheduleOptions'),
    limits: t('admin:channelLimitsTitle'), clients: t('admin:groupBehavior'), conn: t('admin:groupBasic'),
  }
  const labels = {
    conn: t('admin:groupBasic'), models: t('admin:channelTabModels'),
    sched: t('admin:groupSchedule'), behavior: t('admin:groupBehavior'),
  }
  const shortLabels = {
    conn: t('admin:channelAccessShort'), models: t('admin:channelModelsShort'),
    sched: t('admin:channelScheduleShort'), behavior: t('admin:channelBehaviorShort'),
  }
  const priorityText = priority === null ? t('admin:channelNeedsFix') : String(configuration.priority)
  const costText = costMilli === null ? t('admin:channelNeedsFix') : costMilliToRatio(costMilli)
  const poolCodes = poolDraft?.codes ?? channel.pools
  const inlineDirty = pending.length > 0
  const action = (destination: Destination, text: string) => (
    <Button key={destination.selector} variant="link" size="sm" disabled={save.isPending}
      className="h-auto min-h-6 px-1.5 text-xs underline underline-offset-4 max-sm:min-h-9"
      onClick={() => go(destination)}>{text}</Button>
  )
  const canSave = quick ? mainDirty && quickValid : errors.length === 0 && (mainDirty || (cleanupPending && !inlineDirty))
  const hint = () => {
    const issue = errors[0] ?? keyError
    if (issue) return <>
      <span className="text-destructive-ink">{t('admin:channelSectionInvalid', { section: issue.label })}</span>{' '}
      {action(issue, t('admin:channelGoFix'))}
    </>
    if (pending.length === 1) return <>
      {t('admin:channelSectionPending', { section: pending[0].label })}{' '}
      {action(pending[0], t(pending[0].rotate ? 'admin:channelGoRotate' : 'admin:channelGoSave'))}
    </>
    if (inlineDirty) return <>{t('admin:channelPendingSections')} {pending.map(item => action(item, item.label))}</>
    if (cleanupPending) return t('admin:channelCleanupPending')
    if (mainDirty) return <>
      <span className="sm:hidden">{t('admin:channelDraftKept')}</span>
      <span className="max-sm:hidden">{t('admin:regUnsaved')}</span>
    </>
  }
  return (
    <EditorSurface
      {...surface}
      compactHeader
      className="animate-none max-sm:[&_footer>button]:px-2 max-sm:[&_footer>button]:text-[13px] [@container(height<16rem)]:[&_footer]:static"
      id="channels-panel-edit" labelledBy="channels-tabs-edit" dataSlot="channel-edit-workspace"
      dirty={mainDirty || inlineDirty}
      busy={save.isPending}
      quickPresentation={focus === 'schedule' || (focus === 'keys' && channel.keys.length === 1) ? 'compact' : 'standard'}
      quickSubject={name}
      expandLabel={t('admin:workspaceFull')}
      onEscape={onCancel}
      title={title}
      quickTitle={quickTitle[focus ?? 'conn']}
      description={mainDirty || inlineDirty ? t('admin:workspaceDraft') : t('admin:channelDrawerDesc')}
      icon={<ProviderMark provider={form.provider} />}
      hint={hint()}
      aside={<GuidedSummaryCard title={t('admin:workspaceSummary')} className="gap-3 tabular-nums max-sm:gap-2.5 max-sm:p-3">
        <GuidedSummaryRow label={t('admin:provider')} value={form.provider} mono />
        <GuidedSummaryRow label={t('admin:groupModels')} value={models.length} />
        <GuidedSummaryRow label={t('admin:priority')} value={priorityText} />
        <GuidedSummaryRow label={t('admin:channelCostMilli')} value={costMilli === null ? costText : `× ${costText}`} />
        <GuidedSummaryRow label={t(poolDraft?.dirty ? 'admin:channelPoolDraft' : 'admin:poolsTitle')}
          value={poolCodes.join(', ') || t('admin:channelPoolsEmpty')} />
        {mainDirty && <div className="space-y-2 border-t border-border pt-3 text-xs tabular-nums">
          <h3 className="font-medium text-warning-ink">{t('admin:workspaceChanges')}</h3>
          {(priority === null || baseline.priority !== configuration.priority) && <GuidedSummaryRow label={t('admin:priority')} value={`${baseline.priority} → ${priorityText}`} />}
          {baseline.cost_milli !== costMilli && <GuidedSummaryRow label={t('admin:channelCostMilli')} value={`${costMilliToRatio(baseline.cost_milli ?? 1000)} → ${costText}`} />}
          {baseline.name !== form.name && <p>{t('admin:channelName')}</p>}
          {baseline.api_base !== form.api_base && <p>{t('admin:apiBase')}</p>}
          {connectionChanged && <p>{t('admin:channelConnectionOptions')}</p>}
          {modelsChanged && <p>{t('admin:groupModels')}</p>}
          {(mappingChanged || !modelMappingValid) && <p>{t('admin:channelModelMapping')}</p>}
          {(controlsChanged || !controlValid) && <p>{labels.sched}</p>}
          {(changed.behavior || behaviorIssue) && <p>{behaviorIssue ? labelsByIssue[behaviorIssue] : labels.behavior}</p>}
        </div>}
      </GuidedSummaryCard>}
      quickFooter={separate ? <Button variant="outline" onClick={onCancel}>{t(inlineDirty ? 'common:cancel' : 'common:close')}</Button> : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={save.isPending}>
            {quick ? t('common:cancel') : t('admin:workspaceClose')}
          </Button>
          {!separate && <Button
            className="px-5"
            loading={save.isPending}
            variant={inlineDirty && !mainDirty ? 'outline' : 'default'}
            disabled={!canSave}
            onClick={() => save.mutate(configuration)}
          >
            {t(!quick && inlineDirty ? 'admin:saveChannelSettings' : 'common:save')}
          </Button>}
        </>
      }
    >
      <div ref={body} className="flex min-w-0 flex-col gap-3">
        {!quick && <div data-slot="workspace-section-tabs" className="sticky top-0 z-20 -my-2 bg-card py-2 [@container(height<16rem)]:static">
          <Tabs
            id={tabsId}
            ariaLabel={title}
            className="@container/tabs w-full [&_[role=tablist]]:w-full [&_[role=tab]]:flex-1 [&_[role=tab]]:justify-center [&_[role=tab]]:px-1 max-sm:[&_[role=tab]]:flex-auto max-sm:[&_[role=tab]]:px-0 max-sm:[&_[role=tab]]:text-xs max-sm:[&_[data-slot=tab-dirty]]:absolute max-sm:[&_[data-slot=tab-dirty]]:end-0 max-sm:[&_[data-slot=tab-dirty]]:-top-2"
            items={EDIT_TABS.map(id => ({
              id, panelId: `${tabsId}-panel-${id}`, label: labels[id], shortLabel: shortLabels[id],
              dirty: changed[id] || pending.some(item => item.tab === id) || errors.some(item => item.tab === id) || undefined,
            }))}
            active={tab}
            onChange={(id) => selectTab(id as EditTab)}
          />
        </div>}

        {account.isError && (
          <Alert
            tone="destructive"
            action={
              <Button
                size="sm"
                variant="outline"
                disabled={account.isFetching}
                onClick={() => void account.refetch()}
              >
                {t('common:retry')}
              </Button>
            }
          >
            {describeError(account.error)}
          </Alert>
        )}

        <TabPanel
          id={`${tabsId}-panel-conn`}
          labelledBy={`${tabsId}-conn`}
          active={tab === 'conn'}
          className={tab === 'conn' ? 'channel-editor' : undefined}
        >
          <ConnectionSection
            egressOnly={quick}
            f={f}
            channel={channel}
            rotate={rotate}
            onDone={onDone}
            onEgressDirtyChange={setEgressDirty}
          />
        </TabPanel>
        <TabPanel
          id={`${tabsId}-panel-models`}
          labelledBy={`${tabsId}-models`}
          active={tab === 'models'}
          className={tab === 'models' ? 'channel-editor' : undefined}
        >
          <ModelsSection
            only={quick && (focus === 'models' || focus === 'pools') ? focus : undefined}
            f={f}
            channel={channel}
            poolsOpen={focus === 'pools'}
            discover={discover}
            onDone={onDone}
            onPoolsChange={setPoolDraft}
            onMappingValidChange={setModelMappingValid}
          />
        </TabPanel>
        <TabPanel
          id={`${tabsId}-panel-sched`}
          labelledBy={`${tabsId}-sched`}
          active={tab === 'sched'}
          className={tab === 'sched' ? 'channel-editor' : undefined}
        >
          <ScheduleSection
            only={quick && (focus === 'schedule' || focus === 'limits' || focus === 'keys') ? focus : undefined}
            f={f}
            channel={channel}
            original={baseline}
            limitsOpen={focus === 'limits'}
            scheduleOpen={focus === 'schedule'}
            onKeyDirtyChange={setKeyDrafts}
            onDone={onDone}
          />
        </TabPanel>
        <TabPanel
          id={`${tabsId}-panel-behavior`}
          labelledBy={`${tabsId}-behavior`}
          active={tab === 'behavior'}
          className={tab === 'behavior' ? 'channel-editor' : undefined}
        >
          <BehaviorSection f={f} channel={channel} clientsOpen={focus === 'clients'} clientsOnly={quick}
            modelMappingValid={modelMappingValid} onIssueChange={setBehaviorIssue} />
        </TabPanel>
      </div>
    </EditorSurface>
  )
}
