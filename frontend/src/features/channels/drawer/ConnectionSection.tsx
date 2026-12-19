import { Sparkles, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/channels/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { Field } from '@/components/ui/field'
import { OptionalSection } from '@/components/ui/optional-section'
import { ChannelEgress, NewChannelEgress } from '@/features/channels/ChannelEgress'
import { ProviderMark } from '@/features/channels/ProviderChip'
import {
  CHANNEL_VENDOR_PRESETS,
  type ChannelVendorPreset,
  type VendorPresetCategory,
} from '@/features/channels/presets'
import {
  PROVIDERS,
  apiBasePlaceholder,
  needsVersionSegment,
} from '@/features/channels/types'
import { Select } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import type { ChannelForm } from './use-channel-form'
import { ChannelCredentialSection } from './ChannelCredentialSection'
import { CredentialStatus } from './key-panels'
import { providerFormSpec } from './provider-form-spec'

export const PROVIDER_LABELS: Record<string, string> = {
  anthropic_max: 'admin:providerClaudeSubscription',
  codex: 'admin:providerCodexSubscription',
}

const VENDOR_CATEGORIES: readonly ('all' | VendorPresetCategory)[] = [
  'all',
  'cn',
  'global',
  'self_hosted',
  'bridge',
]

/// 「接入信息」：名称、协议、地址、凭证 / 订阅登录、出口。
export function ConnectionSection({
  f,
  channel,
  showQuickProviders = false,
  rotate,
  onDone,
  onEgressDirtyChange,
  egressOnly,
}: {
  egressOnly?: boolean
  f: ChannelForm
  channel: ChannelRow | undefined
  /// 页内引导工作区展示带品牌图标的协议快捷卡片，同时与下方 `#d-provider` 下拉保持同步。
  showQuickProviders?: boolean
  rotate: { isPending: boolean; mutate: () => void }
  onDone: () => void
  onEgressDirtyChange?: (dirty: boolean) => void
}) {
  const { t } = useTranslation()
  const isEdit = channel !== undefined
  const { form, setForm, account, models, setModels, setCredential, setOauthInput, setSessionAuthMode, settings, setSettings, newEgress, setNewEgress, defaultBase, endpointRequired } = f
  const providerIds = account.data?.data.length ? account.data.data.map((item) => item.id) : [...PROVIDERS]
  const selectProviderIds = providerIds.includes(form.provider)
    ? providerIds
    : [...providerIds, form.provider]
  const formSpec = providerFormSpec(form.provider)
  const extraSetting = formSpec.extraSetting
  const providerLabel = (p: string) => (PROVIDER_LABELS[p] ? t(PROVIDER_LABELS[p]!) : p)
  const [vendorCategory, setVendorCategory] = useState<'all' | VendorPresetCategory>('all')
  const [appliedPreset, setAppliedPreset] = useState<ChannelVendorPreset | null>(null)
  const [vendorCatalogOpen, setVendorCatalogOpen] = useState(false)

  const clearPresetPatch = (prev: ChannelVendorPreset | null) => {
    const patch = prev?.settingsPatch
    if (!patch) return
    setSettings((s) => {
      const next = { ...s }
      if (patch.extra_headers !== undefined) delete next.extra_headers
      if (patch.advanced_routes !== undefined) delete next.advanced_routes
      if (patch.request_overrides !== undefined) delete next.request_overrides
      if (patch.inject_request_fields !== undefined) delete next.inject_request_fields
      if (patch.responses_native !== undefined) delete next.responses_native
      return next
    })
  }

  const selectProvider = (v: string) => {
    clearPresetPatch(appliedPreset)
    setAppliedPreset(null)
    setForm((prev) => ({ ...prev, provider: v }))
    setCredential('')
    setOauthInput('login')
    setSessionAuthMode('oauth')
    setSettings(({ extensions: _drop, ...s }) => s)
  }

  const applyVendorPreset = (preset: ChannelVendorPreset) => {
    const prevPreset = appliedPreset
    const shouldReplaceName =
      form.name.trim() === '' || (prevPreset !== null && form.name === prevPreset.defaultName)
    const shouldReplaceModels =
      models.length === 0 ||
      (prevPreset !== null &&
        models.length === prevPreset.models.length &&
        models.every((m, idx) => m === prevPreset.models[idx]))

    if (form.provider !== preset.provider) {
      setCredential('')
      setOauthInput('login')
      setSessionAuthMode('oauth')
    }
    setForm((prev) => ({
      ...prev,
      provider: preset.provider,
      api_base: preset.api_base,
      ...(shouldReplaceName ? { name: preset.defaultName } : {}),
    }))
    if (shouldReplaceModels) {
      setModels([...preset.models])
    }
    setSettings((s) => {
      const next = { ...s }
      const prevPatch = prevPreset?.settingsPatch
      if (prevPatch) {
        if (prevPatch.extra_headers !== undefined) delete next.extra_headers
        if (prevPatch.advanced_routes !== undefined) delete next.advanced_routes
        if (prevPatch.request_overrides !== undefined) delete next.request_overrides
        if (prevPatch.inject_request_fields !== undefined) delete next.inject_request_fields
        if (prevPatch.responses_native !== undefined) delete next.responses_native
      }
      delete next.extensions
      const patch = preset.settingsPatch
      if (patch) {
        if (patch.extra_headers !== undefined) next.extra_headers = structuredClone(patch.extra_headers)
        if (patch.advanced_routes !== undefined) next.advanced_routes = structuredClone(patch.advanced_routes)
        if (patch.request_overrides !== undefined) next.request_overrides = structuredClone(patch.request_overrides)
        if (patch.inject_request_fields !== undefined) {
          next.inject_request_fields = structuredClone(patch.inject_request_fields)
        }
        if (patch.responses_native !== undefined) next.responses_native = patch.responses_native
      }
      return next
    })
    setAppliedPreset(preset)
  }

  const clearVendorPreset = () => {
    if (!appliedPreset) return
    const prev = appliedPreset
    clearPresetPatch(prev)
    setForm((cur) => ({
      ...cur,
      api_base: cur.api_base === prev.api_base ? '' : cur.api_base,
      name: cur.name === prev.defaultName ? '' : cur.name,
    }))
    if (
      models.length === prev.models.length &&
      models.every((m, idx) => m === prev.models[idx])
    ) {
      setModels([])
    }
    setAppliedPreset(null)
  }

  const filteredVendors =
    vendorCategory === 'all'
      ? CHANNEL_VENDOR_PRESETS
      : CHANNEL_VENDOR_PRESETS.filter((p) => p.category === vendorCategory)
  const baseField = <div className="flex flex-col gap-1.5">
    <Field htmlFor="d-base" label={t('admin:apiBase')} error={isEdit && !f.endpointValid ? t('admin:channelStepNeedEndpoint') : undefined}>
      <Input id="d-base" value={form.api_base} placeholder={defaultBase ?? apiBasePlaceholder(form.provider, account.descriptor)} required={endpointRequired}
        className={isEdit ? 'max-md:min-h-11' : undefined}
        onChange={(e) => setForm((f) => ({ ...f, api_base: e.target.value }))} />
    </Field>
    {needsVersionSegment(form.provider, form.api_base, account.descriptor) && (
      <p role="note" className="text-xs text-warning-ink">{t('admin:apiBaseVersionHint', { example: apiBasePlaceholder(form.provider, account.descriptor) })}</p>
    )}
    {/^http:\/\//i.test(form.api_base.trim()) && <p role="note" className="text-xs text-warning-ink">{t('admin:apiBaseHttpWarning')}</p>}
    {formSpec.apiBaseHintKey && <p className="text-xs text-muted-foreground">{t(formSpec.apiBaseHintKey)}</p>}
  </div>
  return (
    <>
      {!egressOnly && <>
      <FieldGroup
        title={t('admin:groupBasic')}
        hint={isEdit ? undefined : t('admin:groupBasicHint')}
        className={isEdit ? '[&>div:first-child]:sr-only' : undefined}
      >
        {!isEdit && showQuickProviders && (
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('admin:channelQuickProviders')}</span>
            <div
              role="group"
              aria-label={t('admin:channelQuickProviders')}
              className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5"
            >
              {providerIds.map((p) => {
                const active = form.provider === p && appliedPreset === null
                return (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectProvider(p)}
                    className={cn(
                      'flex min-w-0 cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition-[background-color,border-color,color,box-shadow] duration-150 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
                      active
                        ? 'border-primary/50 bg-primary-subtle shadow-xs ring-1 ring-inset ring-primary-soft-border'
                        : 'border-border/80 bg-card hover:border-muted-foreground/35 hover:bg-muted/30',
                    )}
                  >
                    <ProviderMark provider={p} size="sm" className="h-7 w-7 rounded-lg" />
                    <span className={cn('min-w-0 truncate text-xs', active ? 'font-semibold text-foreground' : 'font-medium text-foreground/85')}>
                      {providerLabel(p)}
                    </span>
                  </button>
                )
              })}
            </div>

            <div
              data-slot="channel-vendor-presets"
              className="mt-1 flex min-w-0 flex-col gap-2 border-y border-border py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Sparkles aria-hidden className="h-3.5 w-3.5 text-primary-ink" />
                  <span className="text-xs font-medium text-foreground">
                    {t('admin:vendorPresetsTitle')}
                  </span>
                  <Badge variant="muted" className="min-h-5 px-1.5 py-0 text-[10.5px] tabular-nums">
                    {CHANNEL_VENDOR_PRESETS.length}
                  </Badge>
                </div>
                <div className="flex items-center gap-1.5">
                  {appliedPreset && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-muted-foreground"
                      onClick={clearVendorPreset}
                    >
                      <X aria-hidden className="h-3 w-3" />
                      {t('admin:vendorPresetClear')}
                    </Button>
                  )}
                  <button type="button" className="disclosure-trigger disclosure-inline text-muted-foreground"
                    aria-expanded={vendorCatalogOpen} onClick={() => setVendorCatalogOpen(v => !v)}>
                    {vendorCatalogOpen ? t('admin:vendorPresetsHide') : t('admin:vendorPresetsBrowse')}
                  </button>
                </div>
              </div>

              <p className="text-xs leading-5 text-muted-foreground">
                {t('admin:vendorPresetsHint')}
              </p>

              {appliedPreset && (
                <div
                  role="status"
                  data-slot="vendor-preset-active"
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-primary-soft-border bg-primary-subtle px-2.5 py-1.5 text-xs text-foreground"
                >
                  <span className="font-medium">{t(appliedPreset.labelKey)}</span>
                  <code className="truncate font-mono text-[11px] text-muted-foreground">
                    {appliedPreset.api_base}
                  </code>
                  {appliedPreset.settingsPatch?.advanced_routes?.length ? (
                    <Badge variant="info" className="min-h-5 px-1.5 py-0 text-[10.5px]">
                      {t('admin:vendorPresetBadgeRoute')}
                    </Badge>
                  ) : null}
                  {appliedPreset.settingsPatch?.extra_headers ? (
                    <Badge variant="muted" className="min-h-5 px-1.5 py-0 text-[10.5px]">
                      {t('admin:vendorPresetBadgeHeaders')}
                    </Badge>
                  ) : null}
                </div>
              )}

              {vendorCatalogOpen && (
                <div className="flex flex-col gap-2.5 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('admin:vendorPresetCategories')}>
                    {VENDOR_CATEGORIES.map((cat) => {
                      const selected = vendorCategory === cat
                      return (
                        <button
                          key={cat}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setVendorCategory(cat)}
                          className="disclosure-choice"
                        >
                          {t(`admin:vendorPresetCat_${cat}`)}
                        </button>
                      )
                    })}
                  </div>
                  <div
                    role="group"
                    aria-label={t('admin:vendorPresetsTitle')}
                    className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
                  >
                    {filteredVendors.map((preset) => {
                      const active = appliedPreset?.id === preset.id
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={active}
                          data-vendor-preset={preset.id}
                          onClick={() => applyVendorPreset(preset)}
                          className={cn(
                            'flex min-w-0 cursor-pointer flex-col gap-1 border-b p-2.5 text-left outline-none transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
                            active ? 'border-primary bg-primary-subtle' : 'border-border/70 hover:bg-muted/45',
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-xs font-semibold text-foreground">
                              {t(preset.labelKey)}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              {preset.settingsPatch?.advanced_routes?.length ? (
                                <Badge variant="info" className="min-h-4 px-1.5 py-0 text-[10px]">
                                  {t('admin:vendorPresetBadgeRoute')}
                                </Badge>
                              ) : null}
                              {preset.settingsPatch?.extra_headers ? (
                                <Badge variant="muted" className="min-h-4 px-1.5 py-0 text-[10px]">
                                  {t('admin:vendorPresetBadgeHeaders')}
                                </Badge>
                              ) : null}
                            </div>
                          </div>
                          <span className="line-clamp-1 text-[11px] text-muted-foreground">
                            {t(preset.descKey)}
                          </span>
                          <code className="truncate font-mono text-[10.5px] text-muted-foreground/85">
                            {preset.api_base}
                          </code>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
        <div className={cn('grid grid-cols-1 gap-4 sm:grid-cols-2', isEdit && 'max-sm:gap-y-3')}>
          <Field htmlFor="d-name" label={t('admin:channelName')}
            error={isEdit && form.name.trim() === '' ? t('admin:channelNameRequired') : undefined}>
            <Input id="d-name" value={form.name} className={isEdit ? 'max-md:min-h-11' : undefined}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </Field>
          {isEdit ? (
            <div className="flex min-w-0 items-baseline gap-2 sm:flex-col sm:items-start sm:gap-1.5">
              <Label htmlFor="d-provider" className="shrink-0">{t('admin:provider')}</Label>
              <div className="flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 sm:py-3 md:py-2">
                <input id="d-provider" readOnly value={providerLabel(form.provider)} aria-describedby="d-provider-hint"
                  className="peer sr-only" onFocus={(event) => event.currentTarget.select()} />
                <span aria-hidden className="min-w-0 rounded-sm text-sm font-medium select-all [overflow-wrap:anywhere] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring">
                  {providerLabel(form.provider)}
                </span>
                <span id="d-provider-hint" className="text-xs text-muted-foreground">{t('admin:channelProtocolFixed')}</span>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="d-provider">{t('admin:provider')}</Label>
              <Select
                id="d-provider"
                value={form.provider}
                onChange={selectProvider}
                options={selectProviderIds.map((p) => ({ value: p, label: providerLabel(p) }))}
              />
            </div>
          )}
          {endpointRequired && <div className="sm:col-span-2">{baseField}</div>}
        </div>
      </FieldGroup>
      {(!endpointRequired || extraSetting !== undefined) && (
        <OptionalSection
          key={`${form.provider}:${appliedPreset?.id ?? ''}`}
          id="channel-connection-options"
          title={t('admin:channelConnectionOptions')}
          defaultOpen={appliedPreset !== null}
          summary={t(!endpointRequired && form.api_base.trim() !== '' && form.api_base.replace(/\/$/, '') !== defaultBase?.replace(/\/$/, '')
            || (extraSetting !== undefined && Boolean(settings[extraSetting.key]))
            ? 'admin:channelOptionsCustomized' : endpointRequired ? 'admin:channelOptionsDefault' : 'admin:channelConnectionDefault')}
          hint={t('admin:channelConnectionOptionsHint')}>
          {!endpointRequired && baseField}
          {formSpec.endpointNoteKey && <p role="note" className="text-xs leading-5 text-muted-foreground">{t(formSpec.endpointNoteKey)}</p>}
          {extraSetting && (
            <div className="col-span-2">
              <Field
                label={t(extraSetting.labelKey)}
                htmlFor={extraSetting.id}
                hint={t(extraSetting.hintKey)}
              >
                <Input
                  id={extraSetting.id}
                  className={cn('w-56', isEdit && 'max-w-full max-md:min-h-11')}
                  value={settings[extraSetting.key] ?? ''}
                  placeholder={extraSetting.placeholder}
                  onChange={(e) => {
                    const v = e.target.value.trim()
                    // 空 = 跟随后端缺省/主机解析：把键删掉，而不是存一个空串
                    setSettings((s) => {
                      const next = { ...s }
                      if (v === '') {
                        delete next[extraSetting.key]
                      } else {
                        next[extraSetting.key] = v
                      }
                      return next
                    })
                  }}
                />
              </Field>
            </div>
          )}
        </OptionalSection>
      )}

      <ChannelCredentialSection f={f} channel={channel} rotate={rotate} onDone={onDone} />
      {isEdit && <CredentialStatus channel={channel} onDone={onDone} />}
      </>}
      {/* 出口与凭证同属「接入」：订阅账号的登录、刷新、额度查询、测活都从这个出口出去 */}
      {isEdit ? <ChannelEgress channel={channel} onDone={onDone} onDirtyChange={onEgressDirtyChange} />
        : <NewChannelEgress value={newEgress} onChange={setNewEgress} />}
    </>
  )
}
