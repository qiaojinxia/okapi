import { BookOpen, LockKeyhole, Plus, Trash2, X } from 'lucide-react'
import { useMutation } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ModelListRow } from '@/features/models/types'
import { AXIS_LABEL, INDEPENDENT_AXES, MODAL_AXES } from '@/features/models/types'
import { metadataDraft, metadataPayload, priceFromMicro, pricingAxes, pricesFromRatios, ratiosFromPrices, usdMicro, validLimit, validRatio } from './model-config'
import { ModelMetadataFields } from './ModelMetadataFields'
import { ModelCapabilityTags } from './ModelCapabilityTags'
import { ModelOptionsSection, type ModelPane } from './ModelOptionsSection'
import { ModalDialog } from '@/components/ui/dialog'
import { numberFormat } from '@/lib/intl-cache'
import { ModelTemplatePicker } from './ModelTemplatePicker'
import { ModelPresetSummary } from './ModelPresetSummary'
import { CatalogSuggestionCard } from './CatalogSuggestionCard'
import { deviates, mergeCatalogSpecs, priceRatio, useCatalogSearch, useCatalogSuggestion } from './catalog'
import { ModelPriceOverview } from './ModelPriceOverview'
import { ModelRateField } from './ModelRateField'
import { pricingDisabledReason, type PricingAxis } from './model-pricing-availability'
import { MODEL_PRESETS, findModelPreset, presetCache, presetMetadata, referencePriceAvailable, type ModelPreset } from './model-presets'
import { AutocompleteInput } from '@/components/ui/autocomplete-input'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { EditorSurface, type EditorModeProps } from '@/components/ui/workspace-panel'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { IconButton } from '@/components/ui/icon-button'
import { Input, Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { ModelTagsInput } from '@/features/models/model-input'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'

/// Presets only change this draft. Catalog declarations never enable a channel.
export function ModelDrawer({
  model,
  basePriceMicro = 2_000_000,
  onDone,
  onCancel,
  ...surface
}: EditorModeProps & {
  model: ModelListRow | undefined
  basePriceMicro?: number
  onCancel: () => void
  onDone: () => void
}) {
  const { t, i18n } = useTranslation()
  const [info, setInfo] = useState<'rules' | 'unavailable' | null>(null)
  const [name, setName] = useState(model?.model_name ?? '')
  const [metadata, setMetadata] = useState(() => metadataDraft(model))
  const [mode, setMode] = useState(model?.pricing_mode ?? 'ratio')
  const [callPrice, setCallPrice] = useState(priceFromMicro(model?.per_call_price_micro))
  const [independent, setIndependent] = useState<Record<string, string>>(model?.modality_ratios ?? {})
  const [axes, setAxes] = useState(() => pricingAxes(model))
  const [prices, setPrices] = useState(() => pricesFromRatios(basePriceMicro, axes.model_ratio, axes.completion_ratio))
  const [templateSource, setTemplateSource] = useState('')
  const [appliedPreset, setAppliedPreset] = useState<ModelPreset | null>(null)
  const [presetVendor, setPresetVendor] = useState('')
  const presetVendors = [...new Set(MODEL_PRESETS.map((preset) => preset.vendor))]
  const matchingPresets = MODEL_PRESETS.filter((preset) => presetVendor === '' || preset.vendor === presetVendor)
  const referencePreset = appliedPreset ?? (model ? findModelPreset(model.model_name) : undefined)
  // 手工核对过的预设优先；没有预设的名字才去问内置价目目录（只是建议，点了才进表单草稿）
  const lookup = useCatalogSuggestion(referencePreset ? '' : name)
  const catalog = referencePreset ? undefined : lookup.query.data?.suggestion ?? undefined
  const catalogHits = useCatalogSearch(name, model === undefined && presetVendor === '' && !referencePreset)
  // 预设是人工核对过的，排在前面；目录联想只补预设里没有的名字（同一个 ID 两边都有时只留预设）
  const presetOptions = matchingPresets.flatMap((preset) => [
    { value: preset.id, label: preset.displayName, description: preset.vendor },
    ...(preset.aliases ?? []).map((alias) => ({ value: alias, label: preset.displayName,
      description: t('admin:modelPreset.snapshotId', { vendor: preset.vendor }) })),
  ])
  const presetIds = new Set(presetOptions.map((option) => option.value))
  const nameOptions = [
    ...presetOptions,
    ...(catalogHits.data?.data ?? []).filter((hit) => !presetIds.has(hit.id)).map((hit) => ({ value: hit.id,
      description: `${hit.provider}${hit.input_per_1m !== null ? ` · $${hit.input_per_1m}${hit.output_per_1m !== null ? ` / $${hit.output_per_1m}` : ''}` : ''}` })),
  ]
  // 档位行带稳定 id 作 key / 标签关联：用下标的话删掉中间一档，后一档的输入框会接过焦点，倍率写到别的档位上
  const nextTierId = useRef(0)
  const [tiers, setTiers] = useState<{ id: number; tier: string; ratio: string }[]>(() => Object.entries(model?.tier_ratios ?? {}).map(([tier, ratio]) => ({ id: nextTierId.current++, tier, ratio: String(ratio) })))
  // 阶梯计价表 "0:2.5,128000:5"（from_tokens:USD_per_1M）。空串 = ratio 模式。
  // 与 model_ratio 互斥：填了阶梯，每 token 基准单价改由查表得出，model_ratio 不再参与。
  const [tierExpr, setTierExpr] = useState(model?.tier_expr ?? '')
  // 从现值起手：编辑倍率时不该顺手清掉已配的降级链（后端 None=不改动，
  // 但始终回传现值让"清空"也是显式操作）
  const [fallbacks, setFallbacks] = useState<string[]>(model?.fallback_models ?? [])
  const namedTiers = tiers.filter((x) => x.tier.trim() !== '')
  const conversion = ratiosFromPrices(basePriceMicro, prices.input, prices.output)
  const invalidLimits = !validLimit(metadata.context_window) || !validLimit(metadata.max_output)
  const tierNames = new Set<string>()
  const duplicateTiers = new Set<string>()
  for (const { tier } of namedTiers) {
    const key = tier.trim()
    if (tierNames.has(key)) duplicateTiers.add(key)
    tierNames.add(key)
  }
  const invalidTiers = duplicateTiers.size > 0 || namedTiers.some(x => !validRatio(x.ratio) || x.tier.trim().length > 64)
  const valid = name.trim() !== '' && name.trim().length <= 128
    && !invalidLimits && !invalidTiers
    && Object.values(axes).every(validRatio)
    && Object.values(independent).every((v) => v.trim() === '' || validRatio(v))
    && (mode !== 'per_call' || usdMicro(callPrice) !== null)
    && (mode !== 'tiered' || tierExpr.trim() !== '')
    && (mode !== 'ratio' || conversion !== null)

  const upsert = useMutation({
    mutationFn: () =>
      apiFetch('/admin/models', {
        method: 'POST',
        body: {
          model_name: name.trim(),
          ...Object.fromEntries(Object.entries(axes).map(([key, value]) => [key, value.trim()])),
          metadata: metadataPayload(metadata),
          pricing_mode: mode,
          per_call_price_micro: mode === 'per_call' ? usdMicro(callPrice) : undefined,
          modality_ratios: Object.fromEntries(Object.entries(independent).filter(([, v]) => v.trim() !== '').map(([k, v]) => [k, v.trim()])),
          // {} explicitly clears tiers; omission would preserve a deleted old tier.
          tier_ratios: Object.fromEntries(namedTiers.map((x) => [x.tier.trim(), x.ratio.trim()])),
          fallback_models: fallbacks,
          // 始终回传：空串是"切回 ratio"的显式表达，undefined 才是"不改动"
          tier_expr: mode === 'tiered' ? tierExpr.trim() : '',
        },
      }),
    onSuccess: () => {
      toast.success(t('catalog:modelMeta.saved'))
      onDone()
      surface.onClose()
    },
  })

  const changePrices = (key: 'input' | 'output', value: string) => {
    const next = { ...prices, [key]: value }
    setPrices(next)
    const converted = ratiosFromPrices(basePriceMicro, next.input, next.output)
    if (converted) setAxes((previous) => ({ ...previous, model_ratio: converted.model_ratio, completion_ratio: converted.completion_ratio }))
  }
  const changeAxis = (key: string, value: string) => {
    const next = { ...axes, [key]: value }
    setAxes(next)
    if (key === 'model_ratio' || key === 'completion_ratio') setPrices(pricesFromRatios(basePriceMicro, next.model_ratio, next.completion_ratio))
  }
  const applyTemplate = (source: ModelListRow) => {
    const next = pricingAxes(source)
    setMetadata(metadataDraft(source)); setAxes(next)
    setPrices(pricesFromRatios(basePriceMicro, next.model_ratio, next.completion_ratio))
    setMode(source.pricing_mode ?? 'ratio')
    setCallPrice(priceFromMicro(source.per_call_price_micro))
    setIndependent(source.modality_ratios ?? {})
    setTiers(Object.entries(source.tier_ratios ?? {}).map(([tier, ratio]) => ({ id: nextTierId.current++, tier, ratio: String(ratio) })))
    setTierExpr(source.tier_expr ?? ''); setTemplateSource(source.model_name)
    setAppliedPreset(null)
    // Identity and fallback routing are not copied by a pricing template.
  }
  const changePresetCache = (preset?: ModelPreset) => {
    const cache = preset ? presetCache(preset) : { cache_ratio: '1', cache_write_ratio: '1', ttl: {} }
    setAxes((previous) => ({ ...previous, cache_ratio: cache.cache_ratio, cache_write_ratio: cache.cache_write_ratio }))
    setIndependent((previous) => ({ ...Object.fromEntries(Object.entries(previous)
      .filter(([key]) => key !== 'cache_write_5m' && key !== 'cache_write_1h')), ...cache.ttl }))
  }
  // `id` may be an official alias of the preset (e.g. a dated Claude snapshot ID); keep what was chosen.
  const applyPreset = (preset: ModelPreset, id = preset.id) => {
    setName(id); setMetadata(presetMetadata(preset)); setAppliedPreset(preset); setTemplateSource('')
    changePresetCache(preset)
    // Selecting a specification never replaces entered input/output prices or routing.
  }
  const changeName = (value: string) => {
    setName(value)
    if (appliedPreset && value !== appliedPreset.id && !appliedPreset.aliases?.includes(value)) {
      setAppliedPreset(null); setMetadata(metadataDraft()); changePresetCache()
    }
  }
  const applyReferencePrice = () => {
    if (!referencePreset || !referencePriceAvailable(referencePreset) || mode !== 'ratio') return
    const price = referencePreset.referencePrice!
    const converted = ratiosFromPrices(basePriceMicro, price.input, price.output)
    setPrices({ input: price.input, output: price.output })
    if (converted) setAxes((previous) => ({ ...previous, model_ratio: converted.model_ratio, completion_ratio: converted.completion_ratio }))
  }
  // 目录建议只改这份草稿：价格、缓存倍率（目录给了才改）；其余价格轴、路由、降级链不动
  const applyCatalogPrice = () => {
    if (!catalog) return
    if (catalog.billing === 'per_call' && catalog.per_call_usd) {
      setMode('per_call'); setCallPrice(catalog.per_call_usd)
      return
    }
    if (catalog.billing !== 'ratio' || !catalog.input_per_1m || mode !== 'ratio') return
    const output = catalog.output_per_1m ?? prices.output
    const converted = ratiosFromPrices(basePriceMicro, catalog.input_per_1m, output)
    setPrices({ input: catalog.input_per_1m, output })
    setAxes((previous) => ({
      ...previous,
      ...(converted ? { model_ratio: converted.model_ratio, completion_ratio: converted.completion_ratio } : {}),
      ...(catalog.cache_read_ratio ? { cache_ratio: catalog.cache_read_ratio } : {}),
      ...(catalog.cache_write_ratio ? { cache_write_ratio: catalog.cache_write_ratio } : {}),
    }))
    const oneHour = catalog.cache_write_1h_ratio
    if (oneHour) setIndependent((previous) => ({ ...previous, cache_write_1h: oneHour }))
  }
  const applyCatalogSpecs = () => { if (catalog) setMetadata((previous) => mergeCatalogSpecs(previous, catalog)) }
  const catalogCanApply = catalog !== undefined && (catalog.billing === 'per_call' ? mode !== 'tiered' : mode === 'ratio')
  // 校验基准：填的价与参考价（预设核对价优先，其次目录）差一倍以上 / 不到一半时提醒，不拦保存
  const presetPrice = referencePreset && referencePriceAvailable(referencePreset) ? referencePreset.referencePrice : undefined
  const benchmark: { input: string | null; output: string | null; source: 'preset' | 'catalog' } | undefined = presetPrice
    ? { input: presetPrice.input, output: presetPrice.output, source: 'preset' }
    : catalog ? { input: catalog.input_per_1m, output: catalog.output_per_1m, source: 'catalog' } : undefined
  const deviations = mode === 'ratio' && benchmark
    ? (['input', 'output'] as const).map((lane) => ({ lane, ratio: priceRatio(prices[lane], benchmark[lane]) })).filter((row) => deviates(row.ratio))
    : []
  const cacheLabels: Partial<Record<PricingAxis, string>> = {
    cache_ratio: t('admin:modelSimple.cacheRead'), cache_write_ratio: t('admin:modelSimple.cacheWrite'),
    cache_write_5m: t('admin:modelSimple.cache5m'), cache_write_1h: t('admin:modelSimple.cache1h'),
  }
  const rateField = (key: PricingAxis) => {
    const separate = !(key in AXIS_LABEL)
    const label = separate ? t(`admin:modelIndependent.${key}`) : t(AXIS_LABEL[key as keyof typeof AXIS_LABEL])
    const inherit = (key === 'cache_write_5m' || key === 'cache_write_1h') && validRatio(axes.cache_write_ratio)
      ? t('admin:modelSimple.inheritedRate', { rate: axes.cache_write_ratio }) : t('catalog:modelMeta.inherit')
    return <ModelRateField key={key} id={`${separate ? 'ind' : 'ax'}-${key}`} label={cacheLabels[key] ?? label}
      value={separate ? independent[key] ?? '' : axes[key] ?? '1'} placeholder={separate ? inherit : undefined}
      disabledReason={pricingDisabledReason(metadata, key)} onChange={value => {
        if (separate) setIndependent(previous => ({ ...previous, [key]: value }))
        else changeAxis(key, value)
      }} />
  }
  const applicable = <T extends PricingAxis>(keys: readonly T[]) => keys.filter((key) => !pricingDisabledReason(metadata, key))
  const cacheAxes = applicable(['cache_ratio', 'cache_write_ratio'] as const)
  const ttlAxes = applicable(INDEPENDENT_AXES.slice(0, 2))
  const modalAxes = applicable([...MODAL_AXES, 'image_output'] as const)
  const modalCacheAxes = applicable(INDEPENDENT_AXES.slice(2, -1))
  const unavailableAxes = (['cache_ratio', 'cache_write_ratio', ...MODAL_AXES, ...INDEPENDENT_AXES] as const)
    .filter((key) => pricingDisabledReason(metadata, key))
  const overrideCount = (keys: PricingAxis[]) => keys.filter(key => key in AXIS_LABEL ? Number(axes[key]) !== 1 : Boolean(independent[key]?.trim())).length
  const hasUnavailableValues = overrideCount(unavailableAxes) > 0

  const metadataState = JSON.stringify(metadata)
  const pricingState = JSON.stringify({ axes, independent, tiers, fallbacks })
  const [original] = useState({ metadataState, pricingState, name, mode, callPrice, prices, tierExpr })
  const specsChanged = metadataState !== original.metadataState
  const pricingChanged = pricingState !== original.pricingState
  const dirty = specsChanged || pricingChanged || name !== original.name || mode !== original.mode || callPrice !== original.callPrice
    || tierExpr !== original.tierExpr || prices.input !== original.prices.input || prices.output !== original.prices.output
  const { quick } = surface
  const context = Number(metadata.context_window)
  const limit = numberFormat(i18n.language)
  const formattedContext = context > 0 && context % 1000 === 0
    ? t('admin:modelSimple.thousands', { value: limit.format(context / 1000) }) : limit.format(context)
  const specs = [
    metadata.vendor.trim() || metadata.display_name.trim(),
    metadata.kind && t(`catalog:modelKinds.${metadata.kind}`, { defaultValue: metadata.kind }),
    metadata.context_window.trim() && !invalidLimits && t('admin:modelSimple.contextBrief', { value: formattedContext }),
    !metadata.context_window.trim() && metadata.max_output.trim() && !invalidLimits && t('admin:modelSimple.outBrief', { value: limit.format(Number(metadata.max_output)) }),
  ].filter(Boolean)
  const capabilities = Object.keys(metadata.capabilities).length
  const hasSpecs = metadata.description.trim() || metadata.input_modalities.length || metadata.output_modalities.length
  const metadataSummary = specs.join(' · ') || (capabilities ? t('admin:modelSimple.capabilityCount', { n: capabilities })
    : hasSpecs ? t('admin:modelSimple.specsSet') : t('admin:modelSimple.noSpecs'))
  const perToken = mode !== 'per_call'
  const modal = [...modalAxes, ...modalCacheAxes]
  const cache = [...cacheAxes, ...ttlAxes]
  const customTtl = overrideCount(ttlAxes)
  const customModal = overrideCount(modal)
  const firstPricePane = (perToken && cache.length && 'model-cache-section')
    || (perToken && modal.length && 'model-modal-section') || (mode === 'ratio' && 'model-ratio-editor')
    || (model?.fallback_models?.length ? 'model-fallback-section' : 'model-tiers-section')
  const summary = [
    perToken && cacheAxes.length > 0 && t('admin:modelSimple.readRate', { rate: axes.cache_ratio }),
    perToken && cacheAxes.length > 0 && t('admin:modelSimple.writeRate', { rate: axes.cache_write_ratio }),
    perToken && customTtl > 0 && t('admin:modelSimple.independentCount', { n: customTtl }),
    perToken && customModal > 0 && t('admin:modelSimple.modalityCount', { n: customModal }),
    namedTiers.length > 0 && t('admin:modelSimple.tierCount', { n: namedTiers.length }),
    fallbacks.length > 0 && t('admin:modelSimple.fallbackCount', { n: fallbacks.length }),
    perToken && hasUnavailableValues && t('admin:modelSimple.oldValues'),
  ].filter(Boolean).join(' · ') || (mode === 'ratio'
    ? t('admin:modelSimple.ratioBrief', { model: axes.model_ratio, completion: axes.completion_ratio })
    : t('admin:modelSimple.defaultRules'))
  const invalidAxis = (key: PricingAxis) => key in AXIS_LABEL ? !validRatio(axes[key]) : Boolean(independent[key]?.trim()) && !validRatio(independent[key])
  const rateError = (keys: PricingAxis[], section: string) => keys.some(invalidAxis) ? t('admin:modelSimple.invalidRates', { section }) : undefined
  const inactiveError = unavailableAxes.some(invalidAxis) || mode !== 'ratio' && invalidAxis('model_ratio')
    || !perToken && [...cache, ...modal, 'completion_ratio' as const].some(invalidAxis)
  const pricePanes: ModelPane[] = []
  if (mode === 'ratio') pricePanes.push({
    id: 'model-ratio-editor', label: t('admin:modelSimple.ratioEditor'), shortLabel: t('admin:modelSimple.ratioShort'),
    error: rateError(['model_ratio', 'completion_ratio'], t('admin:modelSimple.ratioEditor')),
    content: <>
      <div className="grid max-w-xl grid-cols-2 gap-3">{rateField('model_ratio')}{rateField('completion_ratio')}</div>
      <p className="text-xs leading-5 text-muted-foreground">{t('admin:modelSimple.ratioHelp')}</p>
    </>,
  })
  if (perToken && cache.length) pricePanes.push({
    id: 'model-cache-section', label: t('admin:modelSimple.cacheTitle'), shortLabel: t('admin:modelSimple.cacheShort'),
    error: rateError(cache, t('admin:modelSimple.cacheTitle')),
    content: <>
      <div className="grid grid-cols-2 gap-3 @min-[38rem]/model-options:grid-cols-4">{cache.map(rateField)}</div>
      <p className="text-xs leading-5 text-muted-foreground">{t('admin:modelSimple.cacheHelp')}</p>
    </>,
  })
  if (perToken && modal.length) pricePanes.push({
    id: 'model-modal-section', label: t('admin:modelSimple.modalTitle'), shortLabel: t('admin:modelSimple.modalShort'),
    error: rateError(modal, t('admin:modelSimple.modalTitle')),
    content: <>
      <div className="grid grid-cols-2 gap-3 @min-[38rem]/model-options:grid-cols-4">{modal.map(rateField)}</div>
      <p className="text-xs leading-5 text-muted-foreground">{t('admin:axesModalHint')} {t('catalog:modelMeta.independentHint')}</p>
    </>,
  })
  const unavailableTitle = t('admin:modelSimple.unavailableTitle', { n: unavailableAxes.length })
  const rulesTitle = t('admin:modelSimple.billingNotes')
  const toolClass = 'flex min-h-11 items-center gap-1.5 rounded-sm text-xs text-muted-foreground outline-none hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-ring md:min-h-9'
  const reference = referencePreset ? <ModelPresetSummary preset={referencePreset} metadata={metadata} applied={Boolean(appliedPreset)}
    canApplyPrice={mode === 'ratio'} onApplyPrice={applyReferencePrice} /> : null
  return (
    <EditorSurface
      {...surface}
      id="pricing-edit" labelledBy="pricing-tabs-edit" dataSlot="model-workspace"
      busy={upsert.isPending}
      onEscape={onCancel}
      dirty={dirty} expandLabel={t('admin:workspacePrice')}
      quickPresentation={mode === 'tiered' ? 'standard' : 'compact'}
      quickTitle={t('admin:workspaceQuickPrice')}
      quickSubject={name}
      title={model ? t('admin:editModel', { name: model.model_name }) : t('admin:createModel')}
      hint={dirty ? t('admin:regUnsaved') : t('admin:publishHint')}
      aside={<div className="space-y-4">
        {reference}
        <GuidedSummaryCard title={t('admin:workspaceSummary')} subtitle={model ? t('admin:publishHint') : t('admin:modelSimple.drawerHint')}>
          <GuidedSummaryRow label={t('admin:modelName')} value={name || '—'} mono />
          <GuidedSummaryRow label={t('admin:pricingMode')} value={t(`admin:modelSimple.mode_${mode}`)} />
          {mode === 'ratio' && conversion && <ModelPriceOverview basePriceMicro={basePriceMicro} axes={axes} independent={independent}
            cacheApplicable={!pricingDisabledReason(metadata, 'cache_ratio')} preset={referencePreset} />}
          {mode === 'per_call' && <GuidedSummaryRow label={t('catalog:modelMeta.callPrice')} value={callPrice || '—'} />}
          <GuidedSummaryRow label={t('admin:fallbackModels')} value={fallbacks.length} />
        </GuidedSummaryCard>
      </div>}
      footer={
        <>
          <Button variant="ghost" disabled={upsert.isPending} onClick={onCancel}>
            {t('common:cancel')}
          </Button>
          <Button disabled={!valid || upsert.isPending} loading={upsert.isPending} onClick={() => upsert.mutate()}>
            {t('common:save')}
          </Button>
        </>
      }
    >
      <div className="min-w-0 space-y-3 [&>[data-slot=field-group]]:gap-2 [&>[data-slot=field-group]]:py-2.5">
      {!quick && <section className="space-y-3" aria-label={t('common:basicInfo')}>
        <div className={model ? '' : 'grid items-end gap-3 sm:grid-cols-[11rem_minmax(0,1fr)]'}>
        {!model && <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor="m-preset-vendor">{t('admin:modelPreset.vendorFilter')}</Label>
          <Select id="m-preset-vendor" className="w-full" value={presetVendor} onChange={setPresetVendor}
            placeholder={t('admin:modelPreset.allVendors')}
            options={presetVendors.map((vendor) => ({ value: vendor,
              label: `${t(`admin:modelPreset.vendors.${vendor}`, { defaultValue: vendor })} (${MODEL_PRESETS.filter((preset) => preset.vendor === vendor).length})` }))} />
        </div>}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="m-name">{t('admin:modelName')}</Label>
          <AutocompleteInput
            key={presetVendor}
            id="m-name"
            inputClassName="font-mono text-sm"
            value={name}
            readOnly={model !== undefined}
            browseOnFocus
            placeholder={t('admin:modelPreset.placeholder')}
            onChange={changeName}
            onChoose={(id) => {
              const preset = matchingPresets.find((preset) => preset.id === id || preset.aliases?.includes(id))
              if (preset) applyPreset(preset, id)
            }}
            options={nameOptions}
            emptyHint={t('admin:modelPreset.customHint')}
          />
        </div>
        </div>
        {catalog && lookup.query.data && <CatalogSuggestionCard suggestion={catalog} snapshot={lookup.query.data.snapshot}
          canApplyPrice={catalogCanApply} onApplyPrice={applyCatalogPrice} onApplySpecs={applyCatalogSpecs} />}
        {!referencePreset && lookup.settled && lookup.query.isSuccess && lookup.query.data.suggestion === null
          && <p className="text-xs leading-5 text-muted-foreground" data-testid="model-catalog-none">{t('admin:modelCatalog.none')}</p>}
        {!referencePreset && lookup.settled && lookup.query.isError
          && <p className="text-xs leading-5 text-muted-foreground" data-testid="model-catalog-failed">{t('admin:modelCatalog.failed')}</p>}
        {!model && !appliedPreset && <p className="text-xs leading-5 text-muted-foreground">{t('admin:modelPreset.selectHint', { n: matchingPresets.length })}</p>}
      </section>}
      <FieldGroup title={t('admin:modelSimple.basicPricing')} hint={t('admin:modelSimple.priceHint')}>
        {!quick && <div className="grid gap-1.5 sm:w-1/2 sm:pr-1.5">
          <Label htmlFor="m-pricing-mode">{t('catalog:modelMeta.billingMode')}</Label>
          <Select id="m-pricing-mode" className="w-full" value={mode}
            onChange={(value) => {
              setMode(value)
              if (value === 'ratio') { setTierExpr(''); setPrices(pricesFromRatios(basePriceMicro, axes.model_ratio, axes.completion_ratio)) }
            }} options={['ratio', 'per_call', 'tiered'].map((value) => ({ value, label: t(`admin:modelSimple.mode_${value}`) }))} />
        </div>}
        {mode === 'per_call' && <div className="flex flex-col gap-1.5"><Label htmlFor="m-call-price">{t('catalog:modelMeta.callPrice')}</Label>
          <Input id="m-call-price" value={callPrice} inputMode="decimal" onChange={(e) => setCallPrice(e.target.value)} placeholder="0.01" />
        </div>}
        {mode === 'ratio' && <>
          <div className="grid grid-cols-2 gap-3">{(['input', 'output'] as const).map((key) => <div className="flex min-w-0 flex-col gap-1.5" key={key}>
            <Label htmlFor={`price-${key}`}>{t(`admin:modelSimple.price_${key}`)}</Label>
            <Input id={`price-${key}`} value={prices[key]} inputMode="decimal" onChange={(e) => changePrices(key, e.target.value)} />
          </div>)}</div>
          {!conversion && <p role="alert" className="text-xs leading-5 text-destructive-ink">{t('admin:modelSimple.priceInvalid')}</p>}
          {conversion?.approximate && <p role="status" className="rounded-lg bg-muted/60 p-3 text-xs leading-5 text-muted-foreground">
            {t('admin:modelSimple.priceRounded', { input: conversion.effective.input, output: conversion.effective.output })}</p>}
          {benchmark && deviations.length > 0 && <div role="status" className="space-y-0.5 text-xs leading-5 text-warning-ink" data-testid="price-deviation">
            {deviations.map((row) => <p key={row.lane}>{t('admin:modelCatalog.deviation', {
              lane: t(`admin:modelPriceOverview.${row.lane}`),
              source: t(benchmark.source === 'preset' ? 'admin:modelCatalog.deviationSourcePreset' : 'admin:modelCatalog.deviationSourceCatalog'),
              ratio: row.ratio === null ? '' : row.ratio.toLocaleString('en-US', { maximumFractionDigits: 2 }),
            })}</p>)}
          </div>}
          {quick && conversion && <ModelPriceOverview basePriceMicro={basePriceMicro} axes={axes} independent={independent}
            cacheApplicable={!pricingDisabledReason(metadata, 'cache_ratio')} preset={referencePreset}
            note={t('admin:modelSimple.baseHint', { price: basePriceMicro / 1_000_000 })} />}
          {!quick && <p className="text-xs leading-5 text-muted-foreground">{t('admin:modelSimple.baseHint', { price: basePriceMicro / 1_000_000 })}</p>}
        </>}
        {mode === 'tiered' && <>
          <div className="flex flex-col gap-1.5"><Label htmlFor="m-tier-expr">{t('admin:tierExpr')}</Label>
            <Input id="m-tier-expr" className="font-mono" placeholder="0:2.5,128000:5" value={tierExpr} onChange={(e) => setTierExpr(e.target.value)} /></div>
          <p className="text-xs leading-5 text-muted-foreground">{t('admin:tierExprHint')}</p>
          <div className="grid grid-cols-2 gap-3">{rateField('completion_ratio')}</div>
        </>}
      </FieldGroup>

      {!quick && <div data-slot="model-options" className="min-w-0 border-y border-border max-md:[&_input:not([type=checkbox])]:min-h-11 max-md:[&_select]:min-h-11">
        <ModelOptionsSection id="model-metadata-section" title={t('admin:modelSimple.metadataTitle')}
          summary={metadataSummary} dirty={specsChanged} initial="model-specs" panes={[
            {
              id: 'model-specs', label: t('admin:modelSimple.specs'),
              error: invalidLimits ? t('admin:modelSimple.invalidLimits') : undefined,
              content: <>
                {model && referencePreset && <div className="flex flex-wrap items-center justify-between gap-2 text-xs leading-5 text-muted-foreground">
                  <p>{t('admin:modelPreset.replaceHint')}</p>
                  <Button size="sm" variant="outline" onClick={() => {
                    setMetadata(previous => ({ ...presetMetadata(referencePreset), display_name: previous.display_name || referencePreset.displayName,
                      description: previous.description }))
                    setAppliedPreset(referencePreset)
                  }}>{t('admin:modelPreset.replaceSpecs')}</Button>
                </div>}
                <ModelMetadataFields value={metadata} onChange={setMetadata} />
              </>,
            },
            { id: 'model-capability-editor', label: t('admin:modelSimple.caps'), content: <ModelCapabilityTags value={metadata} onChange={setMetadata} /> },
            ...(!model ? [{
              id: 'model-template-section', label: t('admin:modelSimple.template'),
              content: <>
                <p className="text-xs leading-5 text-muted-foreground">{templateSource ? t('admin:modelSimple.templateSource', { name: templateSource }) : t('admin:modelSimple.templateHint')}</p>
                <ModelTemplatePicker onApply={applyTemplate} />
              </>,
            }] : []),
          ]} />
        <ModelOptionsSection id="model-advanced-section" title={t('admin:modelSimple.advancedTitle')}
          summary={summary} dirty={pricingChanged} error={inactiveError ? t('admin:modelSimple.inactiveInvalid') : undefined}
          initial={firstPricePane}
          tools={perToken && <>
            {unavailableAxes.length > 0 && <button id="model-unavailable-section" type="button" aria-haspopup="dialog" className={toolClass} onClick={() => setInfo('unavailable')}>
              <LockKeyhole aria-hidden className="size-3.5" />{unavailableTitle}
            </button>}
            <button id="model-billing-notes" type="button" aria-haspopup="dialog" className={toolClass} onClick={() => setInfo('rules')}>
              <BookOpen aria-hidden className="size-3.5" />{rulesTitle}
            </button>
          </>}
          panes={[...pricePanes, {
            id: 'model-tiers-section', label: t('admin:modelSimple.tiers'), shortLabel: t('admin:modelSimple.tiersShort'),
            error: invalidTiers ? t('admin:modelSimple.invalidTiers') : undefined,
            content: <div className="flex min-w-0 flex-col gap-3">
              <p className="text-xs leading-5 text-muted-foreground">{t('admin:tierRatiosHint')}</p>
              {tiers.map(row => (
                <div key={row.id} className="flex min-w-0 max-w-xl items-end gap-2">
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <Label htmlFor={`tier-${row.id}`}>{t('admin:tierName')}</Label>
                    <Input id={`tier-${row.id}`} value={row.tier} placeholder="flex"
                      aria-invalid={row.tier.trim().length > 64 || duplicateTiers.has(row.tier.trim()) || undefined}
                      onChange={e => { const value = e.target.value; setTiers(ts => ts.map(x => x.id === row.id ? { ...x, tier: value } : x)) }} />
                  </div>
                  <div className="flex w-28 min-w-0 flex-col gap-1.5">
                    <Label htmlFor={`tratio-${row.id}`}>{t('admin:ruleMultiplier')}</Label>
                    <Input id={`tratio-${row.id}`} value={row.ratio} inputMode="decimal"
                      aria-invalid={!!row.tier.trim() && !validRatio(row.ratio) || undefined}
                      onChange={e => { const value = e.target.value; setTiers(ts => ts.map(x => x.id === row.id ? { ...x, ratio: value } : x)) }} />
                  </div>
                  <IconButton icon={Trash2} label={t('common:delete')} variant="destructive" onClick={() => setTiers(ts => ts.filter(x => x.id !== row.id))} />
                </div>
              ))}
              <Button size="sm" variant="outline" className="self-start max-md:min-h-11"
                onClick={() => setTiers(ts => [...ts, { id: nextTierId.current++, tier: '', ratio: '1' }])}>
                <Plus aria-hidden className="size-4" />{t('admin:tierAdd')}
              </Button>
            </div>,
          }, {
            id: 'model-fallback-section', label: t('admin:modelSimple.fallback'), shortLabel: t('admin:modelSimple.fallbackShort'),
            content: <>
              <Label htmlFor="m-fallbacks">{t('admin:modelSimple.fallback')}</Label>
              <ModelTagsInput id="m-fallbacks" value={fallbacks} onChange={setFallbacks} placeholder="gpt-4o-mini" />
              <p className="text-xs leading-5 text-muted-foreground">{t('admin:fallbackModelsHint')}</p>
            </>,
          }]} />
        <ModalDialog open={info !== null} onClose={() => setInfo(null)} ariaLabel={info === 'rules' ? rulesTitle : unavailableTitle}>
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
            <h3 className="text-base font-semibold">{info === 'rules' ? rulesTitle : unavailableTitle}</h3>
            <Button variant="ghost" size="icon" className="max-md:size-11" aria-label={t('common:close')} onClick={() => setInfo(null)}><X aria-hidden className="size-4" /></Button>
          </div>
          <div tabIndex={0} className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4 text-[13px] leading-5 text-muted-foreground outline-none [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
            {info === 'unavailable' ? <>
              <p>{t('catalog:modelMeta.rateAvailabilityHint')}</p>
              <div className="grid gap-3 sm:grid-cols-2">{unavailableAxes.map(rateField)}</div>
            </> : <>
              <p>{t('admin:cachePricingHint', { read: axes.cache_ratio, write: axes.cache_write_ratio })}</p>
              <p>{t('catalog:modelMeta.independentHint')}</p>
              <p>{t('catalog:modelMeta.ttlHint')}</p>
              <p>{t('admin:axesModalHint')}</p>
            </>}
          </div>
        </ModalDialog>
      </div>}
      {!valid && name.trim() !== '' && <p role="status" className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">{t('catalog:modelMeta.validationHint')}</p>}
      </div>
    </EditorSurface>
  )
}
