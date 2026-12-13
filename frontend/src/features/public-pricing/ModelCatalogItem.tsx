import { ChevronRight, Terminal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { PricingGroup, PricingModel, TokenUnit } from './types'
import { formatContextWindow, isAvailable, modelCapabilities, modelPrice, modelVendor } from './catalog-data'
import { CompareToggle } from './CompareToggle'
import { VendorIcon } from '@/components/vendor-icon'
import { Badge } from '@/components/ui/badge'
import { CopyButton } from '@/components/ui/copy-button'
import { IconButton } from '@/components/ui/icon-button'
import { Td, Tr } from '@/components/ui/table'
import { Tooltip } from '@/components/ui/tooltip'
import { formatUnitPrice } from '@/lib/money'

export interface ModelItemProps {
  model: PricingModel
  groups: PricingGroup[]
  group: string
  factor: number | null
  unit: TokenUnit
  onOpen: () => void
  onExamples: () => void
  /// 是否在对比中、对比是否已满员、切换对比。
  compared: boolean
  compareFull: boolean
  onCompare: () => void
}

export function ModelIdentity({ model }: { model: PricingModel }) {
  const { t } = useTranslation()
  const vendor = modelVendor(model)
  return <div className="flex min-w-0 items-start gap-3">
    <VendorIcon vendor={vendor} />
    <div className="min-w-0 flex-1">
      <span className="block truncate text-xs text-muted-foreground">{vendor.name || t('catalog:otherVendor')}</span>
      <h3 title={model.display_name || model.model} className="mt-1 line-clamp-2 text-base leading-snug font-semibold tracking-tight [overflow-wrap:anywhere]">{model.display_name || model.model}</h3>
    </div>
  </div>
}

export function ModelId({ model }: { model: PricingModel }) {
  const { t } = useTranslation()
  return <div className="flex min-w-0 items-center gap-1">
    <code className="min-w-0 truncate text-xs text-muted-foreground" title={model.model}>{model.model}</code>
    <CopyButton value={model.model} label={t('catalog:copyModel')} size="xs" />
  </div>
}

export function ModelAvailability({ model, group }: Pick<ModelItemProps, 'model' | 'group'>) {
  const { t } = useTranslation()
  const available = isAvailable(model, group)
  return <Badge dot variant={available ? 'success' : 'warning'}>
    {available ? t('catalog:connected') : group ? t('pricing:notInGroup') : t('catalog:notConnected')}
  </Badge>
}

export function ModelTags({ model }: { model: PricingModel }) {
  const { t, i18n } = useTranslation()
  const caps = modelCapabilities(model)
  return <div className="flex min-h-6 flex-wrap items-center gap-1.5">
    {model.context_window != null && model.context_window > 0 && <Badge variant="outline" title={t('catalog:contextExact', { n: model.context_window.toLocaleString(i18n.language) })}>
      {formatContextWindow(model.context_window)} {t('catalog:contextShort')}
    </Badge>}
    {caps.slice(0, 3).map((cap) => <Badge key={cap} variant="muted">{t(`catalog:cap_${cap}`)}</Badge>)}
    {caps.length > 3 && (
      <Tooltip openOnClick content={caps.slice(3).map((cap) => t(`catalog:cap_${cap}`)).join(' · ')}>
        <button
          type="button"
          className="inline-flex min-h-7 min-w-8 cursor-pointer items-center justify-center rounded-md bg-primary-subtle px-2 py-0.5 text-xs font-medium text-primary-ink ring-1 ring-inset ring-primary-soft-border hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:min-h-6"
          aria-label={caps.slice(3).map((cap) => t(`catalog:cap_${cap}`)).join(' · ')}
        >
          +{caps.length - 3}
        </button>
      </Tooltip>
    )}
    {caps.length === 0 && !(model.context_window && model.context_window > 0) && <span className="text-xs text-muted-foreground">{t(`analysis:${model.mode}`, { defaultValue: t('catalog:customPricing') })}</span>}
  </div>
}

export function ModelPriceSummary({ model, factor, unit }: Pick<ModelItemProps, 'model' | 'factor' | 'unit'>) {
  const { t, i18n } = useTranslation()
  if (model.mode !== 'ratio') return <div className="flex min-h-[76px] flex-col justify-center gap-1 rounded-lg bg-muted/45 px-3 py-2 tabular-nums [overflow-wrap:anywhere]">
    <span className="text-xs text-muted-foreground">{t(`analysis:${model.mode}`, { defaultValue: t('catalog:customPricing') })}</span>
    <strong className="text-lg font-semibold tracking-tight">{model.mode === 'per_call'
      ? <>{formatUnitPrice(modelPrice(model, 'call', factor), i18n.language)} <span className="text-xs font-normal text-muted-foreground">{t('catalog:perRequest')}</span></>
      : t('catalog:variablePrice')}</strong>
  </div>
  return <div className="grid min-h-[76px] grid-cols-2 divide-x divide-border rounded-lg bg-muted/45 py-3 tabular-nums">
    {(['input', 'output'] as const).map((field) => <div key={field} className="min-w-0 px-2 sm:px-3">
      <div className="flex flex-wrap items-center justify-between gap-x-1 text-xs text-muted-foreground"><span>{t(field === 'input' ? 'pricing:promptPrice' : 'pricing:completionPrice')}</span><span>/ {unit}</span></div>
      <strong className="mt-1 block text-base font-semibold tracking-tight [overflow-wrap:anywhere] @min-[18rem]/model:text-lg">{formatUnitPrice(modelPrice(model, field, factor, unit), i18n.language)}</strong>
    </div>)}
  </div>
}

export function ModelCard(props: ModelItemProps) {
  const { model, group, groups, onOpen, onExamples, compared, compareFull, onCompare } = props
  const { t } = useTranslation()
  const names = model.groups.map((code) => groups.find((g) => g.code === code)?.name || (code === 'default' ? t('flow:defaultGroup') : code))
  return <article data-model={model.model} data-compared={compared || undefined} className={`@container/model relative flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-card transition-[border-color,box-shadow] hover:border-primary/40 hover:shadow-card-hover focus-within:border-primary/55 motion-reduce:transition-none sm:p-5 ${compared ? 'border-primary/50 ring-1 ring-primary-soft-border' : 'border-border'}`}>
    <CompareToggle model={model} compared={compared} full={compareFull} onToggle={onCompare} className="absolute right-4 top-4 z-10" />
    <button type="button" className="min-w-0 cursor-pointer rounded-md pr-10 text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70" onClick={onOpen} aria-label={t('catalog:openModel', { model: model.display_name || model.model })}>
      <ModelIdentity model={model} />
    </button>
    <div className="relative z-10"><ModelId model={model} /></div>
    <div className="relative z-10"><ModelTags model={model} /></div>
    <div className="mt-auto"><ModelPriceSummary {...props} /></div>
    <div className="flex min-w-0 items-center gap-2">
      <ModelAvailability model={model} group={group} />
      <span className="truncate text-xs text-muted-foreground" title={names.join(' · ')}>{names.slice(0, 2).join(' · ')}{names.length > 2 ? ` +${names.length - 2}` : ''}</span>
    </div>
    <div className="relative z-10 -mx-1 -mb-1 flex items-center justify-between gap-2"><button type="button" onClick={onOpen} className="flex min-h-9 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-primary-ink underline-offset-4 hover:bg-primary-subtle hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary/70">
      {t('catalog:details')}
    </button>
    <button type="button" onClick={onExamples} className="flex min-h-9 items-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"><Terminal className="h-3.5 w-3.5" />{t('catalog:examples')}</button></div>
  </article>
}

export function ModelTableRow(props: ModelItemProps) {
  const { model, group, factor, unit, onOpen, onExamples, compared, compareFull, onCompare } = props
  const { t, i18n } = useTranslation()
  return <Tr data-model={model.model} data-compared={compared || undefined}>
    <Td className="min-w-64 max-w-96"><button type="button" onClick={onOpen} className="w-full rounded-md text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70" aria-label={t('catalog:openModel', { model: model.display_name || model.model })}><ModelIdentity model={model} /></button><div className="mt-2"><ModelId model={model} /></div></Td>
    <Td><ModelTags model={model} /></Td>
    <Td><span className="text-xs text-muted-foreground">{t(`analysis:${model.mode}`, { defaultValue: t('catalog:customPricing') })}</span></Td>
    {model.mode === 'ratio' ? <><Td numeric>{formatUnitPrice(modelPrice(model, 'input', factor, unit), i18n.language)}</Td><Td numeric>{formatUnitPrice(modelPrice(model, 'output', factor, unit), i18n.language)}</Td></>
      : <Td colSpan={2} className="text-center">{model.mode === 'per_call' ? `${formatUnitPrice(modelPrice(model, 'call', factor), i18n.language)} ${t('catalog:perRequest')}` : t('catalog:variablePrice')}</Td>}
    <Td><ModelAvailability model={model} group={group} /></Td>
    <Td><div className="flex items-center gap-1"><CompareToggle model={model} compared={compared} full={compareFull} onToggle={onCompare} /><IconButton icon={Terminal} label={t('catalog:examples')} onClick={onExamples} /><IconButton icon={ChevronRight} label={t('catalog:openModel', { model: model.display_name || model.model })} onClick={onOpen} className="text-primary-ink hover:bg-primary-soft hover:text-primary-ink" /></div></Td>
  </Tr>
}
