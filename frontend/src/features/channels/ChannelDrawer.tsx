import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/channels/types'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EditorSurface, type EditorModeProps } from '@/components/ui/workspace-panel'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { toast } from '@/components/ui/toast'
import { ProviderMark } from '@/features/channels/ProviderChip'
import { channelSettingsForSave } from '@/features/channels/types'
import { configuredModelsOptions } from '@/features/models/configured-models'
import { ApiError, apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { maskChannelName } from '@/lib/mask'
import { qk } from '@/lib/query-keys'
import { BehaviorSection } from './drawer/BehaviorSection'
import { ConnectionSection } from './drawer/ConnectionSection'
import { ModelsSection } from './drawer/ModelsSection'
import { ScheduleSection } from './drawer/ScheduleSection'
import { useChannelForm } from './drawer/use-channel-form'

const EDIT_TABS = ['conn', 'models', 'sched', 'behavior'] as const
type EditTab = (typeof EDIT_TABS)[number]
export type ChannelEditFocus = 'conn' | 'egress' | 'models' | 'pools' | 'schedule' | 'keys' | 'limits' | 'clients'

function initialTabFor(focus: ChannelEditFocus | undefined): EditTab {
  switch (focus) {
    case 'models':
    case 'pools':
      return 'models'
    case 'schedule':
    case 'keys':
    case 'limits':
      return 'sched'
    case 'clients':
      return 'behavior'
    default:
      return 'conn'
  }
}

const FOCUS_SECTION_ID: Partial<Record<ChannelEditFocus, string>> = {
  egress: 'channel-egress-edit',
  pools: 'channel-pools',
  schedule: 'channel-schedule-options',
  limits: 'channel-quota-limits',
  clients: 'channel-allowed-clients',
}

export function ChannelDrawer({
  channel,
  focus,
  onDone,
  onCancel,
  ...surface
}: EditorModeProps & {
  channel: ChannelRow
  focus?: ChannelEditFocus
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
  const [tab, setTab] = useState<EditTab>(() => initialTabFor(focus))
  const [poolsDirty, setPoolsDirty] = useState(false)
  const [egressDirty, setEgressDirty] = useState(false)
  const [keyDirty, setKeyDirty] = useState(false)
  const configuration = {
    name: form.name,
    api_base: form.api_base,
    models,
    ...(f.modelMappingDirty ? { model_mapping: f.modelMapping } : {}),
    priority: priority ?? 0,
    settings: channelSettingsForSave(settings),
    trust_upstream_usage: f.trustUsage,
    cost_milli: costMilli ?? undefined,
  }
  const [baseline, setBaseline] = useState(configuration)
  const mainDirty = JSON.stringify(configuration) !== JSON.stringify(baseline) || priority === null || costMilli === null || !controlValid
  const inlineDirty = poolsDirty || egressDirty || keyDirty || credential !== ''
  const controls = configuration.settings.account_control
  const originalControls = baseline.settings.account_control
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
  const save = useMutation({
    mutationFn: (values: typeof configuration) => apiFetch(`/admin/channels/${channel.id}`, {
      method: 'PATCH',
      body: quick ? quickPatch : {
        ...values,
        trust_upstream_usage: values.trust_upstream_usage !== baseline.trust_upstream_usage ? values.trust_upstream_usage : undefined,
      },
    }),
    onSuccess: (_, values) => {
      setBaseline(values)
      toast.success(t('common:saved'))
      onDone()
      if (quick) surface.onClose()
    },
    onError: err => toast.error(describeError(err)),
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

  const canSubmit = form.name.trim() !== ''
  const settingsValid =
    endpointValid && controlValid && concurrencyValid && costMilli !== null && priority !== null
  const quickValid = focus === 'schedule' ? costMilli !== null && priority !== null
    : focus === 'limits' ? controlValid : true
  const body = useRef<HTMLDivElement>(null)

  // 从快改转到完整配置时，定位到原字段；切回工作区时保留用户的滚动位置。
  useEffect(() => {
    if (!focus || quick) return
    const targetId = FOCUS_SECTION_ID[focus]
    if (!targetId) return
    const frame = requestAnimationFrame(() => {
      body.current
        ?.querySelector<HTMLElement>(`#${targetId}`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    })
    return () => cancelAnimationFrame(frame)
  }, [focus, quick])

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
  return (
    <EditorSurface
      {...surface}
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
      hint={inlineDirty ? t('admin:workspaceIndependent') : mainDirty ? t('admin:regUnsaved') : undefined}
      aside={<GuidedSummaryCard title={t('admin:workspaceSummary')}>
        <GuidedSummaryRow label={t('admin:provider')} value={form.provider} mono />
        <GuidedSummaryRow label={t('admin:groupModels')} value={models.length} />
        <GuidedSummaryRow label={t('admin:priority')} value={form.priority || '0'} />
        <GuidedSummaryRow label={t('admin:channelCostMilli')} value={`× ${form.cost || '—'}`} />
        <GuidedSummaryRow label={t('admin:poolsTitle')} value={channel.pools.join(', ') || '—'} />
        {mainDirty && <div className="space-y-2 border-t border-border pt-3 text-xs tabular-nums">
          <h3 className="font-medium text-warning-ink">{t('admin:workspaceChanges')}</h3>
          {baseline.priority !== priority && <GuidedSummaryRow label={t('admin:priority')} value={`${baseline.priority} → ${form.priority || '0'}`} />}
          {baseline.cost_milli !== costMilli && <GuidedSummaryRow label={t('admin:channelCostMilli')} value={`${(baseline.cost_milli ?? 1000) / 1000} → ${form.cost || '—'}`} />}
          {baseline.name !== form.name && <p>{t('admin:channelName')}</p>}
          {baseline.api_base !== form.api_base && <p>{t('admin:apiBase')}</p>}
          {(JSON.stringify(baseline.models) !== JSON.stringify(models) || JSON.stringify(baseline.model_mapping) !== JSON.stringify(configuration.model_mapping)) && <p>{labels.models}</p>}
          {(baseline.trust_upstream_usage !== f.trustUsage || JSON.stringify(baseline.settings) !== JSON.stringify(configuration.settings)) && <p>{t('admin:workspaceSettingsChanged')}</p>}
        </div>}
        {inlineDirty && <span className="text-xs leading-5 text-warning-ink">{t('admin:workspaceIndependent')}</span>}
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
            disabled={save.isPending || (quick ? !quickValid || !mainDirty : !canSubmit || !settingsValid || (inlineDirty && !mainDirty))}
            onClick={() => save.mutate(configuration)}
          >
            {t(!quick && inlineDirty ? 'admin:saveChannelSettings' : 'common:save')}
          </Button>}
        </>
      }
    >
      <div ref={body} className="flex min-w-0 flex-col gap-4">
        {!quick && <Tabs
          id={tabsId}
          className="w-full [&_[role=tablist]]:w-full [&_[role=tab]]:flex-1 [&_[role=tab]]:justify-center max-sm:[&_[role=tablist]]:grid max-sm:[&_[role=tablist]]:grid-cols-2 max-sm:[&_[role=tab]]:whitespace-normal max-sm:[&_[role=tab]]:px-1 max-sm:[&_[role=tab]]:text-xs"
          items={EDIT_TABS.map(id => ({ id, panelId: `${tabsId}-panel-${id}`, label: labels[id] }))}
          active={tab}
          onChange={(id) => setTab(id as EditTab)}
        />}

        {(poolsDirty || egressDirty) && <Alert tone="warning">{t('admin:channelInlineUnsavedHint')}</Alert>}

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
            onPoolsDirtyChange={setPoolsDirty}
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
            onKeyDirtyChange={setKeyDirty}
            onDone={onDone}
          />
        </TabPanel>
        <TabPanel
          id={`${tabsId}-panel-behavior`}
          labelledBy={`${tabsId}-behavior`}
          active={tab === 'behavior'}
          className={tab === 'behavior' ? 'channel-editor' : undefined}
        >
          <BehaviorSection f={f} channel={channel} clientsOpen={focus === 'clients'} clientsOnly={quick} />
        </TabPanel>
      </div>
    </EditorSurface>
  )
}
