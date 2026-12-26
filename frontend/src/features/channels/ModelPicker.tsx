import { useQuery } from '@tanstack/react-query'
import { useCallback, useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { ErrorState } from '@/components/ui/state'
import { Label } from '@/components/ui/input'
import { SearchInput } from '@/components/ui/search-input'
import { describeError } from '@/lib/i18n'
import { configuredModelsOptions } from '@/features/models/configured-models'
import type { ConfiguredModel } from '@/features/models/configured-models'
import { VendorIcon } from '@/components/vendor-icon'
import { modelVendor } from '@/features/public-pricing/catalog-data'
import { cn } from '@/lib/utils'

export type PickerModel = ConfiguredModel

/// 模型选择器：从完整配置目录里勾选，避免手输拼错——模型名拼错的后果是
/// 请求直接 404 且不易排查。
///
/// 按供应商分组展示（vendor 由后端按模型名前缀自动归类）；未定价模型标红，
/// 因为建了渠道却没定价，请求同样会被拒。
export function ModelPicker({
  value,
  onChange,
  compact = false,
}: {
  value: string[]
  onChange: (models: string[]) => void
  compact?: boolean
}) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const deferredSearch = useDeferredValue(search)
  const [selectedOnly, setSelectedOnly] = useState(false)
  const models = useQuery(configuredModelsOptions())

  const picked = useMemo(() => new Set(value), [value])
  const toggle = useCallback(
    (name: string) => {
      const next = new Set(value)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      onChange([...next])
    },
    [value, onChange],
  )

  const catalog = models.data?.data ?? []
  const indexedCatalog = useMemo(
    () =>
      catalog.map((m) => ({
        model: m,
        searchText: `${m.model_name} ${m.display_name ?? ''} ${m.vendor ?? ''}`.normalize('NFKC').toLowerCase(),
      })),
    [catalog],
  )
  const registered = useMemo(() => new Set(catalog.map((model) => model.model_name)), [catalog])
  // 手动添加的模型也属于“已选”，不能在查看选择结果时漏掉。
  const candidates = useMemo(
    () =>
      selectedOnly
        ? [
            ...indexedCatalog,
            ...value
              .filter((name) => !registered.has(name))
              .map((model_name) => ({
                model: { model_name, vendor: null, pricing_mode: null } as PickerModel,
                searchText: model_name.normalize('NFKC').toLowerCase(),
              })),
          ]
        : indexedCatalog,
    [indexedCatalog, registered, selectedOnly, value],
  )
  const pickedFilter = selectedOnly ? picked : null
  const { matched, matchedNames, ordered } = useMemo(() => {
    const terms = deferredSearch.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean)
    const filtered: PickerModel[] = []
    for (const item of candidates) {
      if (pickedFilter && !pickedFilter.has(item.model.model_name)) continue
      if (terms.length > 0 && !terms.every((term) => item.searchText.includes(term))) continue
      filtered.push(item.model)
    }
    const names = new Set(filtered.map((m) => m.model_name))
    const groups = new Map<string, PickerModel[]>()
    for (const m of filtered) {
      const key = m.vendor ?? ''
      const list = groups.get(key)
      if (list) list.push(m)
      else groups.set(key, [m])
    }
    // 未归类的排到末尾
    const sorted = [...groups.entries()].sort(([a], [b]) => {
      if (a === '') return 1
      if (b === '') return -1
      return a.localeCompare(b)
    })
    return { matched: filtered, matchedNames: names, ordered: sorted }
  }, [candidates, pickedFilter, deferredSearch])

  if (models.isError) {
    return <ErrorState message={describeError(models.error)} onRetry={() => void models.refetch()} />
  }
  return (
    <div className="@container/picker flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
        <Label className="text-[13px] text-foreground">{t('admin:pickModels')}</Label>
        <span className="inline-flex items-center gap-2" aria-live="polite">
          <span>{t('common:resultCount', { n: matched.length })}</span>
          <span className="font-medium text-primary-ink">{t('common:selectedCount', { n: value.length })}</span>
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/70 pb-2">
        <SearchInput className="min-w-0 flex-1 basis-full @min-[36rem]/picker:basis-48" inputClassName="max-md:h-11"
          value={search} onChange={setSearch} placeholder={t('admin:pickModelsSearch')} aria-label={t('admin:pickModels')} />
        <div className="flex min-w-0 flex-auto flex-wrap items-center justify-between gap-1 @min-[36rem]/picker:flex-none [&_button]:max-md:min-h-11">
          <Button size="xs" variant={selectedOnly ? 'default' : 'outline'} aria-pressed={selectedOnly}
            onClick={() => setSelectedOnly(!selectedOnly)}>{t('admin:onlySelectedModels')}</Button>
          <div className="flex flex-wrap gap-1">
            <Button size="xs" variant="ghost" disabled={matched.every((m) => picked.has(m.model_name))}
              onClick={() => onChange([...new Set([...value, ...matchedNames])])}>{t('admin:selectMatchedModels')}</Button>
            <Button size="xs" variant="ghost" disabled={!matched.some((m) => picked.has(m.model_name))}
              onClick={() => onChange(value.filter((name) => !matchedNames.has(name)))}>{t('admin:clearMatchedModels')}</Button>
          </div>
        </div>
      </div>
      <div className="flex max-h-72 min-w-0 flex-col gap-2 overflow-y-auto pr-1 [scrollbar-gutter:stable]">
        {ordered.length === 0 ? (
          <span className="px-2 py-4 text-center text-xs leading-5 text-muted-foreground">{t(models.isPending ? 'common:loading' : search.trim() ? 'common:noResults' : selectedOnly ? 'admin:pickSelectedEmpty' : 'admin:pickModelsEmpty')}</span>
        ) : (
          ordered.map(([vendor, list]) => (
            <div key={vendor || 'other'} className="flex min-w-0 flex-col gap-1 [content-visibility:auto] [contain-intrinsic-size:auto_160px]">
              <div className="flex min-w-0 items-center gap-2 [&>span:first-child]:size-6 [&_img]:size-4">
                <VendorIcon vendor={modelVendor({ vendor })} size="sm" />
                <span className="min-w-0 flex-1 break-words text-xs font-semibold">{vendor || t('admin:vendorOther')}</span>
                <span className="text-xs text-muted-foreground tabular-nums">{list.length}</span>
              </div>
              <div className={cn('grid min-w-0 grid-cols-1', compact ? 'gap-x-3 gap-y-1 @min-[32rem]/picker:grid-cols-2' : 'gap-2 sm:grid-cols-2')}>
                {list.map((m) => (
                  <Checkbox
                    key={m.model_name}
                    label={m.model_name}
                    checked={picked.has(m.model_name)}
                    onChange={() => toggle(m.model_name)}
                    className={cn('min-w-0 font-mono transition-colors duration-150 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-ring motion-reduce:transition-none',
                      compact ? 'min-h-11 rounded-md px-2 py-1.5' : 'min-h-14 rounded-lg border border-border px-3 py-2',
                      picked.has(m.model_name) ? 'border-primary/50 bg-primary-subtle' : 'hover:bg-muted/70')}
                    description={<>
                      {m.display_name && m.display_name !== m.model_name && <span className="break-words">{m.display_name}</span>}
                      {m.pricing_mode === null && <Badge variant="destructive">{t('admin:unpriced')}</Badge>}
                    </>}
                  />
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
