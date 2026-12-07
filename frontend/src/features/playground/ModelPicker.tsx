import { Bot, Check, ChevronDown, Search } from 'lucide-react'
import { useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Popover } from '@/components/ui/popover'
import { VendorIcon } from '@/components/vendor-icon'
import { formatContextWindow, modelPrice, modelVendor, nonnegative } from '@/features/public-pricing/catalog-data'
import type { PricingModel } from '@/features/public-pricing/types'
import { formatUnitPrice } from '@/lib/money'
import { cn } from '@/lib/utils'

interface ModelPickerProps {
  value: string
  available: string[]
  catalog: PricingModel[]
  factor: number | null
  locale: string
  emptyHint: string
  onSelect: (model: string) => void
}

/// 轻量级模型选择器：顶部单按钮，点击弹出带搜索的洁净列表，支持一键切换或直接输入自定义模型 ID。
export function ModelPicker({ value, available, catalog, factor, locale, emptyHint, onSelect }: ModelPickerProps) {
  const { t } = useTranslation()
  const listId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)

  const byId = useMemo(() => new Map(catalog.map((item) => [item.model, item])), [catalog])
  const currentEntry = byId.get(value.trim())
  const currentVendor = currentEntry ? modelVendor(currentEntry) : null

  const trimmed = query.trim()
  const lower = trimmed.toLowerCase()
  const filtered = useMemo(() => {
    if (!lower) return available
    return available.filter((id) => {
      const entry = byId.get(id)
      return (
        id.toLowerCase().includes(lower) ||
        (entry?.display_name?.toLowerCase().includes(lower) ?? false) ||
        (entry ? modelVendor(entry).name.toLowerCase().includes(lower) : false)
      )
    })
  }, [available, byId, lower])

  const exactMatch = trimmed !== '' && available.some((id) => id === trimmed)

  const pick = (next: string, close: () => void) => {
    onSelect(next)
    setQuery('')
    setActiveIndex(-1)
    close()
  }

  const clampedIndex = activeIndex >= 0 && activeIndex < filtered.length ? activeIndex : -1
  const moveActive = (delta: number) => {
    if (filtered.length === 0) return
    const next = clampedIndex < 0
      ? (delta > 0 ? 0 : filtered.length - 1)
      : (clampedIndex + delta + filtered.length) % filtered.length
    setActiveIndex(next)
    listRef.current?.querySelector<HTMLElement>(`[data-option-index="${next}"]`)?.scrollIntoView({ block: 'nearest' })
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          setQuery('')
          setActiveIndex(-1)
        }
      }}
      label={t('portal:playgroundPickModel')}
      className="w-[min(22rem,calc(100dvw-2rem))] p-2"
      trigger={
        <button
          type="button"
          data-slot="playground-model-picker"
          aria-label={t('portal:playgroundPickModel')}
          title={value || t('portal:playgroundPickModel')}
          className="inline-flex h-9 max-w-[min(20rem,56vw)] items-center gap-2 rounded-lg px-2.5 text-sm font-medium text-foreground outline-none transition-[background-color] hover:bg-muted/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
        >
          {currentVendor ? (
            <VendorIcon vendor={currentVendor} size="sm" />
          ) : (
            <Bot aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">{currentEntry?.display_name || value || t('portal:playgroundPickModel')}</span>
          <ChevronDown aria-hidden className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} />
        </button>
      }
    >
      {({ close }) => (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 rounded-lg border border-input bg-background px-2.5 transition-[border-color] duration-150 focus-within:border-primary focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-primary/45">
            <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              type="text"
              data-autofocus
              spellCheck={false}
              role="combobox"
              aria-expanded={open}
              aria-controls={listId}
              aria-activedescendant={clampedIndex >= 0 ? `${listId}-${clampedIndex}` : undefined}
              value={query}
              placeholder={t('portal:playgroundModelSearch')}
              aria-label={t('portal:playgroundModelSearch')}
              onChange={(event) => {
                setQuery(event.target.value)
                setActiveIndex(-1)
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  moveActive(1)
                  return
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  moveActive(-1)
                  return
                }
                if (event.key !== 'Enter') return
                event.preventDefault()
                if (clampedIndex >= 0) {
                  pick(filtered[clampedIndex]!, close)
                } else if (filtered.length > 0 && (trimmed === '' || filtered[0] === trimmed || filtered.length === 1)) {
                  pick(filtered[0]!, close)
                } else if (trimmed !== '') {
                  pick(trimmed, close)
                }
              }}
              className="h-8 min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground md:text-xs"
            />
          </div>

          <div ref={listRef} id={listId} className="max-h-72 overflow-y-auto overscroll-contain py-0.5" role="listbox" aria-label={t('portal:playgroundPickModel')}>
            {filtered.length === 0 ? (
              <p className="px-2.5 py-3 text-center text-xs text-muted-foreground">
                {available.length === 0 ? emptyHint : t('portal:playgroundModelMatchEmpty')}
              </p>
            ) : (
              filtered.map((id, idx) => {
                const entry = byId.get(id)
                const vendor = entry ? modelVendor(entry) : null
                const selected = id === value.trim()
                const active = idx === clampedIndex
                const ctx = entry ? nonnegative(entry.context_window) : null
                const inputPrice = entry && entry.mode === 'ratio' ? modelPrice(entry, 'input', factor) : null
                const outputPrice = entry && entry.mode === 'ratio' ? modelPrice(entry, 'output', factor) : null
                const meta = [
                  inputPrice !== null && outputPrice !== null
                    ? `${formatUnitPrice(inputPrice, locale)} / ${formatUnitPrice(outputPrice, locale)} / 1M`
                    : null,
                  ctx !== null && ctx > 0 ? formatContextWindow(ctx) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')

                return (
                  <button
                    key={id}
                    id={`${listId}-${idx}`}
                    data-option-index={idx}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => pick(id, close)}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none transition-[color,background-color,border-color] hover:bg-muted/75 focus-visible:bg-muted/75',
                      (selected || active) && 'bg-muted/70',
                    )}
                  >
                    {vendor ? (
                      <VendorIcon vendor={vendor} size="sm" />
                    ) : (
                      <Bot aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-foreground">
                        {entry?.display_name || id}
                      </span>
                      <span className="flex items-center gap-2 truncate text-[11px] text-muted-foreground">
                        {entry?.display_name && entry.display_name !== id && (
                          <span className="truncate font-mono">{id}</span>
                        )}
                        {meta && <span className="ml-auto shrink-0 tabular-nums">{meta}</span>}
                      </span>
                    </span>
                    <Check aria-hidden className={cn('h-3.5 w-3.5 shrink-0 text-foreground', selected ? 'opacity-100' : 'opacity-0')} />
                  </button>
                )
              })
            )}

            {trimmed !== '' && !exactMatch && (
              <button
                type="button"
                onClick={() => pick(trimmed, close)}
                className="mt-1 flex w-full items-center gap-2 rounded-lg border border-dashed border-border px-2.5 py-2 text-left text-xs text-muted-foreground transition-[color,background-color,border-color] hover:bg-muted/60 hover:text-foreground"
              >
                <span className="truncate">{t('portal:playgroundUseCustomModel', { model: trimmed })}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </Popover>
  )
}
