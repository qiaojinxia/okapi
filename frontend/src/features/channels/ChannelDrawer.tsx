import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/channels/types'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Drawer } from '@/components/ui/drawer'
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

/// 已有渠道快速编辑抽屉：与 `ChannelCreateWorkspace` 共用 `useChannelForm` 及分区组件；
/// 新建流程已迁入页级「新建渠道」引导页签，本抽屉专注列表页原地微调。
export function ChannelDrawer({
  channel,
  focus,
  onClose,
  onDone,
}: {
  channel: ChannelRow
  /** 打开时直接落到对应页签与折叠段：点列表中任一字段即可直达对应配置。 */
  focus?: ChannelEditFocus
  onClose: () => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const f = useChannelForm(channel)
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
  const snapshot = JSON.stringify({
    name: form.name,
    api_base: form.api_base,
    models,
    modelMapping: f.modelMappingDirty ? f.modelMapping : null,
    priority: priority ?? 0,
    settings: channelSettingsForSave(settings),
    trust_upstream_usage: f.trustUsage,
    cost_milli: costMilli ?? null,
    credential,
  })
  const [savedSnapshot, setSavedSnapshot] = useState(snapshot)
  const mainDirty = snapshot !== savedSnapshot
  const inlineDirty = poolsDirty || egressDirty

  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/admin/channels/${channel.id}`, {
        method: 'PATCH',
        body: {
          name: form.name,
          api_base: form.api_base,
          models,
          ...(f.modelMappingDirty ? { model_mapping: f.modelMapping } : {}),
          priority: priority ?? 0,
          settings: channelSettingsForSave(settings),
          // 只在改过时发：列表行万一没带这个字段，不能按 false 把已打开的信任悄悄关掉
          ...(f.trustUsage !== (channel.trust_upstream_usage ?? false) ? { trust_upstream_usage: f.trustUsage } : {}),
          cost_milli: costMilli ?? undefined,
        },
      }),
    onMutate: () => {
      const prev = savedSnapshot
      setSavedSnapshot(snapshot)
      return prev
    },
    onSuccess: () => {
      toast.success(t('common:saved'))
      onDone()
    },
    onError: (err, _vars, prev) => {
      if (prev !== undefined) setSavedSnapshot(prev)
      toast.error(describeError(err))
    },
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
  const body = useRef<HTMLDivElement>(null)

  // 从列表直达某个配置块时，打开抽屉后自动把它滚进视野，免得还要在抽屉里手动往下找。
  useEffect(() => {
    if (!focus) return
    const targetId = FOCUS_SECTION_ID[focus]
    if (!targetId) return
    const frame = requestAnimationFrame(() => {
      body.current
        ?.querySelector<HTMLElement>(`#${targetId}`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(frame)
  }, [focus])

  const [open, setOpen] = useState(true)
  const close = () => setOpen(false)

  return (
    <Drawer
      open={open}
      dirty={mainDirty || inlineDirty}
      onClose={close}
      onExitComplete={onClose}
      title={t('admin:editChannel', {
        name: maskChannelName(
          channel.name,
          channel.keys.map((k) => k.account_label),
        ),
      })}
      description={t('admin:channelDrawerDesc')}
      icon={<ProviderMark provider={form.provider} />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('common:cancel')}
          </Button>
          <Button
            className="px-5"
            loading={save.isPending}
            disabled={!canSubmit || !settingsValid || save.isPending}
            onClick={() => save.mutate()}
          >
            {t('common:save')}
          </Button>
        </>
      }
    >
      <div ref={body} className="flex min-w-0 flex-col gap-4">
        <Tabs
          id={tabsId}
          className="w-full [&_[role=tablist]]:w-full [&_[role=tab]]:flex-1 [&_[role=tab]]:justify-center"
          items={EDIT_TABS.map((id) => ({
            id,
            panelId: `${tabsId}-panel-${id}`,
            label: t(
              (
                {
                  conn: 'admin:groupBasic',
                  models: 'admin:channelTabModels',
                  sched: 'admin:groupSchedule',
                  behavior: 'admin:groupBehavior',
                } as const
              )[id],
            ),
          }))}
          active={tab}
          onChange={(id) => setTab(id as EditTab)}
        />

        {inlineDirty && <Alert tone="warning">{t('admin:channelInlineUnsavedHint')}</Alert>}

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
            f={f}
            channel={channel}
            limitsOpen={focus === 'limits'}
            scheduleOpen={focus === 'schedule'}
            onDone={onDone}
          />
        </TabPanel>
        <TabPanel
          id={`${tabsId}-panel-behavior`}
          labelledBy={`${tabsId}-behavior`}
          active={tab === 'behavior'}
          className={tab === 'behavior' ? 'channel-editor' : undefined}
        >
          <BehaviorSection f={f} channel={channel} clientsOpen={focus === 'clients'} />
        </TabPanel>
      </div>
    </Drawer>
  )
}
