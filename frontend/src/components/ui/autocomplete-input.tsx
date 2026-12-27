import { Search, X } from 'lucide-react'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { inputClass } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface InputSuggestion {
  value: string
  label?: string
  description?: string
}

export interface AutocompleteInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onSubmit' | 'list'> {
  value: string
  onChange: (value: string) => void
  options: readonly InputSuggestion[]
  onChoose?: (value: string) => void
  onSubmit?: () => void
  loading?: boolean
  error?: string
  search?: boolean
  inputClassName?: string
  /// 已选实体显示名称；编辑和选择仍通过 value 回传准确标识。
  displayValue?: string
  optionLabelFirst?: boolean
  /// Focus browses all supplied options; typing resumes text filtering.
  browseOnFocus?: boolean
  emptyHint?: string
  moreHint?: string
}

const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase()

interface IndexedSuggestion {
  option: InputSuggestion
  idNorm: string
  haystack: string
}

function computeMatches(
  indexed: readonly IndexedSuggestion[],
  value: string,
  browseOnFocus: boolean,
  filterOnInput: boolean,
): InputSuggestion[] {
  const query = browseOnFocus && !filterOnInput ? '' : normalize(value)
  if (!query) return indexed.map((item) => item.option)
  const terms = query.split(/\s+/).filter(Boolean)
  const buckets: InputSuggestion[][] = [[], [], [], []]
  for (const item of indexed) {
    if (!terms.every((term) => item.haystack.includes(term))) continue
    const rank = item.idNorm === query ? 0 : item.idNorm.startsWith(query) ? 1 : item.idNorm.includes(query) ? 2 : 3
    buckets[rank].push(item.option)
  }
  return [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]]
}

// 手输保持原值；只有显式选择才替换为目录中的准确 ID。
export function AutocompleteInput({
  value, onChange, options, onChoose, onSubmit, loading, error, search = false,
  displayValue, optionLabelFirst = false, browseOnFocus = false, emptyHint, moreHint,
  className, inputClassName, onKeyDown, onFocus, onBlur, disabled, readOnly, ...props
}: AutocompleteInputProps) {
  const { t } = useTranslation()
  const listId = useId()
  const hintId = useId()
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  const [filterOnInput, setFilterOnInput] = useState(false)
  const expanded = open && !disabled && !readOnly
  // 预去重并预计算 NFKC 归一化索引：目录不变时零重复 normalize，消除每次按键 O(N log N) NFKC 排序开销
  const indexed = useMemo(() => {
    const seen = new Set<string>()
    const out: Array<{ option: InputSuggestion; idNorm: string; haystack: string }> = []
    for (const option of options) {
      if (seen.has(option.value)) continue
      seen.add(option.value)
      const idNorm = normalize(option.value)
      const haystack = option.label || option.description
        ? `${idNorm} ${normalize(`${option.label ?? ''} ${option.description ?? ''}`)}`
        : idNorm
      out.push({ option, idNorm, haystack })
    }
    return out
  }, [options])
  const matches = useMemo(
    () => (expanded ? computeMatches(indexed, value, browseOnFocus, filterOnInput) : ([] as InputSuggestion[])),
    [expanded, indexed, value, browseOnFocus, filterOnInput],
  )
  const visible = matches.slice(0, 40)
  const activeIndex = visible.findIndex((option) => option.value === active)

  // 原生 top layer 避开抽屉的 overflow 裁切；DOM 仍属于表单，焦点始终留在输入框。
  useLayoutEffect(() => {
    if (!expanded || !panel.current) return
    const element = panel.current
    let previousPosition = ''
    let frame = 0
    let stableFrames = 0
    const startedAt = performance.now()
    const position = (settle = false) => {
      const bounds = input.current?.getBoundingClientRect()
      if (!bounds) return
      const viewport = window.visualViewport
      const top = viewport?.offsetTop ?? 0
      const bottom = top + (viewport?.height ?? window.innerHeight)
      const left = viewport?.offsetLeft ?? 0
      const width = Math.min(bounds.width, (viewport?.width ?? window.innerWidth) - 16)
      const x = Math.max(left + 8, Math.min(bounds.left, left + (viewport?.width ?? window.innerWidth) - width - 8))
      const below = bottom - bounds.bottom - 8
      const above = bounds.top - top - 8
      const upwards = below < 220 && above > below
      const height = Math.min(320, Math.max(0, upwards ? above : below))
      const signature = [x, width, bounds.top, bounds.bottom, height, upwards].join(',')
      if (signature !== previousPosition) {
        previousPosition = signature
        stableFrames = 0
        Object.assign(element.style, {
          width: `${width}px`, left: `${x}px`, maxHeight: `${height}px`,
          top: upwards ? `${bounds.top - 4}px` : `${bounds.bottom + 4}px`,
          transform: upwards ? 'translateY(-100%)' : 'none',
        })
      } else if (settle) {
        stableFrames += 1
      }
      // 抽屉入场通过 transform 位移锚点且不触发 ResizeObserver：仅在刚展开且位置未连续稳定时短暂跟随，
      // 稳定后立即停帧，后续交由滚动、视口与尺寸事件按需重定位，空闲态保持 0 Hz。
      if (settle && stableFrames < 3 && performance.now() - startedAt < 600) {
        frame = requestAnimationFrame(() => position(true))
      }
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => position(false))
    }
    position(true)
    element.showPopover()
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const observer = new ResizeObserver(schedule)
    if (input.current) observer.observe(input.current)
    document.addEventListener('pointerdown', outside)
    window.addEventListener('scroll', schedule, { capture: true, passive: true })
    window.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    return () => {
      if (element.matches(':popover-open')) element.hidePopover()
      cancelAnimationFrame(frame)
      observer.disconnect()
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
    }
  }, [expanded])

  useLayoutEffect(() => {
    const option = list.current?.children[activeIndex] as HTMLElement | undefined
    option?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const choose = (option: InputSuggestion) => {
    setOpen(false)
    setActive(null)
    setFilterOnInput(false)
    onChange(option.value)
    onChoose?.(option.value)
  }

  return (
    <div ref={root} className={cn('relative min-w-0', className)}>
      {search && <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />}
      <input
        {...props}
        ref={input}
        title={props.title ?? props.placeholder}
        value={displayValue ?? value}
        disabled={disabled}
        readOnly={readOnly}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={Boolean(expanded)}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={expanded && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
        aria-describedby={[props['aria-describedby'], expanded ? hintId : undefined].filter(Boolean).join(' ') || undefined}
        autoComplete="off"
        className={cn(
          inputClass,
          'h-9 w-full px-3',
          search && 'pl-8',
          search && value && !disabled && !readOnly && 'pr-11 md:pr-9',
          inputClassName,
        )}
        onChange={(event) => {
          onChange(event.target.value)
          setFilterOnInput(true)
          setActive(null)
          setOpen(true)
        }}
        onFocus={(event) => { setOpen(true); setFilterOnInput(false); onFocus?.(event) }}
        onBlur={(event) => { setOpen(false); setActive(null); onBlur?.(event) }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
            // Escape 先交给中文输入法，不传到抽屉的关闭快捷键。
            event.stopPropagation()
            return
          }
          if (!disabled && !readOnly && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault()
            const candidates = expanded ? visible : computeMatches(indexed, value, browseOnFocus, filterOnInput).slice(0, 40)
            setOpen(true)
            if (candidates.length === 0) {
              setActive(null)
              return
            }
            const cur = candidates.findIndex((option) => option.value === active)
            const index = event.key === 'ArrowDown' ? (cur + 1) % candidates.length
              : cur <= 0 ? candidates.length - 1 : cur - 1
            setActive(candidates[index]?.value ?? null)
            return
          }
          if (expanded && event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
            setActive(null)
            return
          }
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (expanded && activeIndex >= 0 && event.key === 'Enter') {
            event.preventDefault()
            choose(visible[activeIndex])
            return
          }
          onKeyDown?.(event)
          if (event.key === 'Tab' || event.key === 'Enter') setOpen(false)
          if (event.key === 'Enter' && !event.defaultPrevented && onSubmit) {
            event.preventDefault()
            onSubmit()
          }
        }}
      />
      {search && value && !disabled && !readOnly && (
        <button type="button" aria-label={t('common:clear')} className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded text-muted-foreground transition-[color,background-color,scale] duration-150 ease-out motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring enabled:active:scale-[0.96] md:w-9"
          onClick={() => { onChange(''); setActive(null); input.current?.focus(); setOpen(true) }}>
          <X aria-hidden className="h-3.5 w-3.5" />
        </button>
      )}
      {expanded && (
        <div ref={panel} popover="manual" className={cn('fixed inset-auto m-0 overflow-auto overscroll-contain rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-popover transition-opacity duration-150 ease-[cubic-bezier(0.2,0,0,1)] starting:opacity-0', visible.length === 0 && 'pointer-events-none')}>
          <p className="px-2 py-1.5 text-xs text-muted-foreground" id={hintId}>
            {loading ? t('common:loading') : error ?? (visible.length ? t('common:suggestionsHint') : emptyHint ?? t('common:freeTextHint'))}
          </p>
          <ul ref={list} id={listId} role="listbox" aria-label={t('common:suggestions')} aria-busy={loading}>
            {visible.map((option, index) => (
              <li key={option.value} id={`${listId}-${index}`} role="option" aria-selected={index === activeIndex}
                className={cn('flex min-h-11 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-2 text-sm transition-[background-color] duration-100 hover:bg-accent', index === activeIndex && 'bg-accent')}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => choose(option)}>
                <span className={cn('break-all text-xs', optionLabelFirst ? 'font-medium' : 'font-mono')}>{optionLabelFirst ? option.label || option.value : option.value}</span>
                {(option.label || option.description) && <span className="break-words text-xs text-muted-foreground">{[optionLabelFirst ? `ID ${option.value}` : option.label, option.description].filter(Boolean).join(' · ')}</span>}
              </li>
            ))}
          </ul>
          {matches.length > visible.length && <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('common:suggestionsMore', { n: matches.length })}</p>}
          {moreHint && <p className="px-2 py-1.5 text-xs text-muted-foreground">{moreHint}</p>}
        </div>
      )}
    </div>
  )
}
