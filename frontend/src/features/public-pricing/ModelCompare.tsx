import { ArrowLeft, Check, Scale, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { PricingModel, TokenUnit } from './types'
import { capabilityKeys, formatContextWindow, modelCapabilities, modelPrice, modelVendor, nonnegative } from './catalog-data'
import type { PriceField } from './catalog-data'
import { ModelAvailability, ModelId } from './ModelCatalogItem'
import { VendorIcon } from '@/components/vendor-icon'
import { MAX_COMPARE } from './CompareToggle'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Table } from '@/components/ui/table'
import { formatUnitPrice } from '@/lib/money'
import { cn } from '@/lib/utils'

/// 底部托盘：选中的模型（可逐个移出）、计数、清空与"开始对比"。至少 2 个才能开始。
/// `embedded`（门户内）：吸附在内容区底部的浮条，不铺满视口——否则会盖住左侧导航栏底部的个人中心入口。
export function CompareTray({ models, onRemove, onClear, onStart, embedded = false }: {
  models: PricingModel[]; onRemove: (model: string) => void; onClear: () => void; onStart: () => void; embedded?: boolean
}) {
  const { t } = useTranslation()
  return <div id="model-compare-tray" tabIndex={-1} role="region" aria-label={t('catalog:compareTrayLabel')}
    className={embedded
      ? 'sticky bottom-4 z-20 mt-6 rounded-xl border border-border bg-card shadow-popover'
      : 'fixed inset-x-0 bottom-0 z-30 border-t border-border bg-card shadow-tray'}>
    <div className={cn('mx-auto flex flex-wrap items-center gap-x-4 gap-y-2 py-3', embedded ? 'px-4' : 'max-w-[1480px] px-4 sm:px-8')}>
      <span className="text-sm font-medium tabular-nums">{t('catalog:compareTray', { n: models.length, max: MAX_COMPARE })}</span>
      {/* 保持 DOM 与视觉顺序一致，避免窄屏焦点回跳；窄屏芯片单行横滑 */}
      <ul className="flex w-full min-w-0 gap-2 overflow-x-auto sm:w-auto sm:flex-1 sm:flex-wrap sm:overflow-visible">
        {models.map((model) => {
          const name = model.display_name || model.model
          return <li key={model.model} className="inline-flex max-w-56 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background py-1 pl-1.5 pr-1 text-xs">
            <VendorIcon vendor={modelVendor(model)} size="sm" />
            <span className="truncate font-medium" title={name}>{name}</span>
            <button type="button" onClick={() => onRemove(model.model)} aria-label={t('catalog:compareRemoveFor', { model: name })}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-[color,background-color] hover:bg-muted sm:h-6 sm:w-6 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"><X aria-hidden className="h-3.5 w-3.5" /></button>
          </li>
        })}
      </ul>
      {models.length < 2 && <span className="w-full text-xs text-muted-foreground sm:w-auto">{t('catalog:compareNeedTwo')}</span>}
      <div className="ml-auto flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onClear}>{t('catalog:compareClear')}</Button>
        <Button id="model-compare-start" size="sm" disabled={models.length < 2} onClick={onStart}><Scale className="h-3.5 w-3.5" />{t('catalog:compareStart')}</Button>
      </div>
    </div>
  </div>
}

type Cell = { node: React.ReactNode; value?: number | null }
interface Row { key: string; label: string; best?: 'low' | 'high'; cells: Cell[] }

interface CompareWorkspaceProps {
  models: PricingModel[]
  group: string
  factor: number | null
  unit: TokenUnit
  pricingControls: React.ReactNode
  onRemove: (model: string) => void
  onBack: () => void
}

export function CompareWorkspace({ models, group, factor, unit, pricingControls, onRemove, onBack }: CompareWorkspaceProps) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const dash = <span className="text-muted-foreground">—</span>
  const price = (field: PriceField, label: string): Row => ({
    key: field, label: `${label} / ${unit}`, best: 'low',
    cells: models.map((model) => {
      const micro = model.mode === 'ratio' ? modelPrice(model, field, factor, unit) : null
      return { value: micro, node: model.mode === 'tiered' && field === 'input' ? t('catalog:variablePrice') : micro === null ? dash : formatUnitPrice(micro, locale) }
    }),
  })
  const rows: Row[] = [
    { key: 'mode', label: t('catalog:billingMode'), cells: models.map((model) => ({ node: t(`analysis:${model.mode}`, { defaultValue: t('catalog:customPricing') }) })) },
    price('input', t('pricing:promptPrice')), price('output', t('pricing:completionPrice')),
    price('cache', t('pricing:cachedPrice')), price('cacheWrite', t('pricing:cacheWritePrice')),
    ...(models.some((model) => model.mode === 'per_call') ? [{
      key: 'call', label: t('catalog:comparePerRequest'), best: 'low' as const,
      cells: models.map((model) => {
        const micro = model.mode === 'per_call' ? modelPrice(model, 'call', factor) : null
        return { value: micro, node: micro === null ? dash : `${formatUnitPrice(micro, locale)} ${t('catalog:perRequest')}` }
      }),
    }] : []),
    ...([['context', t('catalog:context'), 'context_window'], ['maxOutput', t('catalog:maxOutput'), 'max_output']] as const).map(([key, label, field]): Row => ({
      key, label, best: 'high',
      cells: models.map((model) => {
        const value = nonnegative(model[field])
        return { value: value && value > 0 ? value : null, node: value && value > 0 ? <span title={`${value.toLocaleString(locale)} tokens`}>{formatContextWindow(value)}</span> : dash }
      }),
    })),
    ...capabilityKeys.filter((cap) => models.some((model) => modelCapabilities(model).includes(cap))).map((cap): Row => ({
      key: `cap:${cap}`, label: t(`catalog:cap_${cap}`),
      cells: models.map((model) => ({ node: modelCapabilities(model).includes(cap)
        ? <span className="inline-flex items-center gap-1 text-success-ink"><Check aria-hidden className="h-4 w-4" /><span className="sr-only">{t('catalog:compareSupported')}</span></span>
        : <span className="text-muted-foreground" title={t('catalog:compareUnsupported')}>—</span> })),
    })),
    { key: 'availability', label: t('catalog:availability'), cells: models.map((model) => ({ node: <ModelAvailability model={model} group={group} /> })) },
  ]
  // 同行最优：至少两个有值且不全相同才标——全部相同或只有一个值时标"最优"没有意义。
  const bestIndexes = (row: Row) => {
    const values = row.cells.map((cell) => cell.value ?? null)
    const known = values.filter((value): value is number => value !== null)
    if (!row.best || known.length < 2) return new Set<number>()
    const target = row.best === 'low' ? Math.min(...known) : Math.max(...known)
    if (known.every((value) => value === target)) return new Set<number>()
    return new Set(values.flatMap((value, index) => value === target ? [index] : []))
  }
  return <section data-slot="model-compare-workspace" aria-label={t('catalog:compareTitle')} className="@container/compare min-w-0 space-y-3 sm:space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <h2 className="text-sm font-semibold tabular-nums sm:text-base">{t('catalog:compareTray', { n: models.length, max: MAX_COMPARE })}</h2>
        <p className="hidden text-xs leading-5 text-muted-foreground sm:block">{t('catalog:compareHint')}</p>
      </div>
      <Button variant="outline" size="sm" className="max-md:h-11 @max-[22rem]/compare:hidden" onClick={onBack}>
        <ArrowLeft aria-hidden className="size-4" />{t('catalog:compareBack')}
      </Button>
    </div>
    {pricingControls}
    <Table stickyHeader stickyFirstColumn aria-label={t('catalog:compareTable')}
      wrapperClassName="max-h-[max(22rem,calc(100dvh-16rem))]" style={{ minWidth: `${6 + models.length * 11}rem` }}
      className="table-fixed border-separate border-spacing-0 text-sm">
        <thead>
          <tr>
            <th scope="col" className="w-24 border-b border-border px-3 py-4 text-left align-bottom text-xs font-medium text-muted-foreground sm:w-36">{t('pricing:model')}</th>
            {models.map((model) => <th key={model.model} scope="col" className="border-b border-border px-3 py-4 text-left align-top font-normal sm:px-4">
              {/* 图标与"移出"同一行、名称与 ID 在其下占满整列：四列并排时名字不再被截成 "Claude So..." */}
              <div className="flex items-center justify-between">
                <VendorIcon vendor={modelVendor(model)} size="sm" />
                <button type="button" onClick={() => onRemove(model.model)} aria-label={t('catalog:compareRemoveFor', { model: model.display_name || model.model })}
                  className="-mr-1 flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 md:size-8"><X aria-hidden className="size-4" /></button>
              </div>
              <p className="mt-2 truncate text-xs text-muted-foreground">{modelVendor(model).name || t('catalog:otherVendor')}</p>
              <p className="text-sm font-semibold leading-snug [overflow-wrap:anywhere]">{model.display_name || model.model}</p>
              <ModelId model={model} />
            </th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const best = bestIndexes(row)
            return <tr key={row.key} className="group">
              <th scope="row" className="border-b border-border/60 px-3 py-3 text-left text-xs font-medium leading-snug text-muted-foreground [overflow-wrap:anywhere]">{row.label}</th>
              {row.cells.map((cell, index) => <td key={models[index].model}
                className={cn('border-b border-border/60 px-3 py-3 tabular-nums [overflow-wrap:anywhere] sm:px-4', best.has(index) && 'bg-success-soft/40 font-semibold text-success-ink')}
                title={best.has(index) ? t(row.best === 'low' ? 'catalog:compareLowest' : 'catalog:compareHighest') : undefined}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>{cell.node}</span>
                  {best.has(index) && <Badge variant="success">{t(row.best === 'low' ? 'catalog:compareLowest' : 'catalog:compareHighest')}</Badge>}
                </div>
              </td>)}
            </tr>
          })}
        </tbody>
    </Table>
  </section>
}
