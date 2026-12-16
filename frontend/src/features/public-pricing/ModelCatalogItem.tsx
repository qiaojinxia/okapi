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
import { cn } from '@/lib/utils'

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
  return <div className="flex min-h-6 flex-wrap items-center gap-1.5 @max-[18rem]/model:gap-1 @max-[18rem]/model:[&>span]:px-1.5">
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
  if (model.mode !== 'ratio') return <div className="flex min-h-14 flex-col justify-center gap-0.5 rounded-lg bg-muted/45 px-3 py-2 tabular-nums [overflow-wrap:anywhere]">
    <span className="text-xs text-muted-foreground">{t(`analysis:${model.mode}`, { defaultValue: t('catalog:customPricing') })}</span>
    <strong className="text-lg font-semibold tracking-tight">{model.mode === 'per_call'
      ? <>{formatUnitPrice(modelPrice(model, 'call', factor), i18n.language)} <span className="text-xs font-normal text-muted-foreground">{t('catalog:perRequest')}</span></>
      : t('catalog:variablePrice')}</strong>
  </div>
  return <div className="grid grid-cols-2 divide-x divide-border rounded-lg bg-muted/45 py-2 tabular-nums">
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
  const name = model.display_name || model.model
  const vendor = modelVendor(model)
  const copyId = <span className="relative z-10 shrink-0"><CopyButton value={model.model} label={t('catalog:copyModel')} size="xs" className="size-6 max-md:size-8" /></span>
  return <article data-model={model.model} data-compared={compared || undefined} className={cn('@container/model relative flex min-w-0 flex-col gap-1.5 rounded-xl border bg-card px-3.5 pt-3 pb-2 shadow-card transition-[border-color,box-shadow] hover:border-primary/40 hover:shadow-card-hover focus-within:border-primary/55 motion-reduce:transition-none sm:gap-2 sm:pt-3.5', compared ? 'border-primary/50 ring-1 ring-primary-soft-border' : 'border-border')}>
    <div className="flex min-w-0 items-start gap-2">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span title={vendor.name || t('catalog:otherVendor')}><VendorIcon vendor={vendor} size="sm" /></span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1">
            <h3 className="min-w-0 text-base leading-5 font-semibold tracking-tight">
              <button type="button" className="block w-full cursor-pointer rounded-sm text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70" onClick={onOpen} aria-label={t('catalog:openModel', { model: name })}>
                <span className="line-clamp-2 [overflow-wrap:anywhere]" title={name}>{name}</span>
              </button>
            </h3>
            {name === model.model && copyId}
          </div>
          <div className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <span className={name === model.model ? 'truncate' : 'sr-only'}>{vendor.name || t('catalog:otherVendor')}</span>
            {name !== model.model && <><code className="truncate" title={model.model}>{model.model}</code>{copyId}</>}
          </div>
        </div>
      </div>
      <CompareToggle model={model} compared={compared} full={compareFull} onToggle={onCompare} className="relative z-10 size-9 max-md:size-11" />
    </div>
    <div className="relative z-10 flex min-w-0 items-start [overflow-wrap:anywhere]"><ModelTags model={model} /></div>
    <div className="mt-auto"><ModelPriceSummary {...props} /></div>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-1 gap-y-0.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <ModelAvailability model={model} group={group} />
        {names.length > 0 && <span className="truncate text-xs text-muted-foreground" title={names.join(' · ')}>{names.slice(0, 2).join(' · ')}{names.length > 2 ? ` +${names.length - 2}` : ''}</span>}
      </div>
      <div className="relative z-10 flex max-w-full flex-wrap items-center justify-end gap-x-0.5 @max-[22rem]/model:w-full @max-[22rem]/model:justify-between">
        <button type="button" onClick={onOpen} className="flex min-h-9 items-center rounded-md px-1.5 text-xs font-medium text-primary-ink underline-offset-4 outline-none hover:bg-primary-subtle hover:underline focus-visible:outline-2 focus-visible:outline-primary/70 max-md:min-h-11">{t('catalog:details')}</button>
        <button type="button" onClick={onExamples} className="flex min-h-9 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium outline-none hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary/70 max-md:min-h-11"><Terminal aria-hidden className="size-3.5" />{t('catalog:examples')}</button>
      </div>
    </div>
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
