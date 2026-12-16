import { useEffect, useId, useRef, useState } from 'react'
import type { LucideIcon } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { SPRING_INDICATOR } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { ChoiceRail, choiceStyles, revealChoice } from './choice-rail'

export interface SegmentedOption<T extends string | number> {
  value: T
  label: string
  icon?: LucideIcon
  disabled?: boolean
}

interface SegmentedProps<T extends string | number> {
  options: SegmentedOption<T>[]
  value: T
  onChange: (value: T) => void
  /// `field`：整条分段控件与同一行的 `h-9` 输入框等高（36px），工具栏里并排放时用。
  size?: 'sm' | 'md' | 'field'
  /// 给屏幕阅读器的分组名。
  ariaLabel?: string
  /// 可选槽位标识，便于布局定位与 E2E 测试。
  dataSlot?: string
  className?: string
}

/// 分段选择器：一组互斥的短选项（时间窗 7/30/90 天、本密钥/全账户、1K/1M）。
///
/// 替代此前"几个实心按钮并排、选中的那个换成主色"的做法——那种写法让选项看起来
/// 像一排可以各自点的动作按钮，而不是一个单选。用 `<button aria-pressed>` 而非
/// radio：语义足够，且不会与页面上的页签（role=tab）混淆。
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  size = 'md',
  ariaLabel,
  dataSlot,
  className,
}: SegmentedProps<T>) {
  const reduced = useReducedMotion()
  const container = useRef<HTMLDivElement>(null)
  const id = useId()
  const [focused, setFocused] = useState(value)
  const enabled = options.filter((option) => !option.disabled)
  const contentKey = JSON.stringify(options.map((option) => option.value))
  const entry = enabled.some((option) => option.value === focused) ? focused : enabled.find((option) => option.value === value)?.value ?? enabled[0]?.value
  useEffect(() => { setFocused(value) }, [value])
  useEffect(() => {
    const node = container.current
    if (!node) return
    const reveal = () => {
      const selected = node.contains(document.activeElement) ? document.activeElement as HTMLElement : node.querySelector<HTMLElement>('[aria-pressed="true"]')
      if (!selected) return
      revealChoice(node, selected)
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(node)
    for (const option of node.children) observer.observe(option)
    return () => observer.disconnect()
  }, [value, contentKey])
  return (
    <ChoiceRail container={container} contentKey={contentKey} label={ariaLabel}>
    <m.div ref={container}
      layoutRoot
      layoutScroll
      id={id}
      role="group"
      data-slot={dataSlot}
      aria-label={ariaLabel}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(value) }}
      className={cn(choiceStyles.track, className)}
    >
      {options.map((o) => {
        const active = o.value === value
        return (
          <button
            key={String(o.value)}
            type="button"
            aria-pressed={active}
            disabled={o.disabled}
            tabIndex={entry === o.value ? 0 : -1}
            onFocus={(e) => { setFocused(o.value); if (container.current) revealChoice(container.current, e.currentTarget) }}
            onKeyDown={(e) => {
              if (e.altKey || e.ctrlKey || e.metaKey) return
              const index = enabled.findIndex((item) => item.value === o.value)
              const next = e.key === 'Home' ? 0 : e.key === 'End' ? enabled.length - 1
                : e.key === 'ArrowRight' ? (index + 1) % enabled.length
                  : e.key === 'ArrowLeft' ? (index - 1 + enabled.length) % enabled.length : null
              if (next === null) return
              e.preventDefault()
              container.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')[next]?.focus({ preventScroll: true })
            }}
            onClick={() => { if (!active) onChange(o.value) }}
            className={cn(
              choiceStyles.button,
              'justify-center rounded-md disabled:pointer-events-none disabled:opacity-50',
              size === 'sm' ? 'h-11 px-2.5 text-xs md:h-7' : size === 'field' ? 'h-11 px-3 text-sm md:h-7.5' : 'h-11 px-3 text-sm md:h-8',
              active ? 'text-primary-ink' : choiceStyles.idle,
            )}
          >
            {active && (
              <m.span
                aria-hidden
                layoutId={reduced ? undefined : `segmented-pill-${id}`}
                layoutDependency={value}
                transition={SPRING_INDICATOR}
                className={choiceStyles.pill}
              />
            )}
            <span className={choiceStyles.label}>
              {o.icon && <o.icon aria-hidden strokeWidth={active ? 2.45 : 2.15} className={cn('shrink-0 transition-[stroke-width] duration-150 motion-reduce:transition-none', size === 'sm' ? 'size-4' : 'size-[17px]')} />}
              {o.icon ? <span data-slot="choice-text">{o.label}</span> : o.label}
            </span>
          </button>
        )
      })}
    </m.div>
    </ChoiceRail>
  )
}
