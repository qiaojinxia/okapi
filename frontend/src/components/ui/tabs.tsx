import type { LucideIcon } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SPRING_INDICATOR } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { ChoiceRail, choiceStyles, revealChoice } from './choice-rail'

export interface TabItem {
  id: string
  label: string
  shortLabel?: string
  icon?: LucideIcon
  groupLabel?: string
  /// 右侧计数徽章（待处理条数等）。
  count?: number
  dirty?: boolean
  panelId?: string
}

/// 页签：把一屏里并列的多块内容拆成"一次只看一块"。
///
/// 用在两类地方：多张数据卡纵向堆叠的页面（统计/运维——五张卡全挂会一次发五组
/// 查询且滚动无尽头），以及分段过多的编辑抽屉（渠道——六段表单滚起来找不到北）。
/// 只做受控组件：激活态由调用方持有，便于"仅挂载激活面板"以省掉隐藏面板的请求。
///
/// 两种形态：`pill`（缺省，灰底白块）用在卡片/抽屉内；`underline`（下划线）用在
/// 页级内容切换，与页头同宽时更像"本页的分区"而不是一个控件。
/// 窄屏下横向滚动而非折行：折成两行的页签栏读不出哪个是当前。
export function Tabs({
  items,
  active,
  onChange,
  variant = 'pill',
  id,
  ariaLabel,
  className,
}: {
  items: TabItem[]
  active: string
  onChange: (id: string) => void
  variant?: 'pill' | 'underline'
  id?: string
  ariaLabel?: string
  className?: string
}) {
  const { t } = useTranslation()
  const reduced = useReducedMotion()
  const [focused, setFocused] = useState(active)
  const generatedId = useId()
  const tabsId = id ?? generatedId
  const root = useRef<HTMLDivElement>(null)
  const entry = items.some((item) => item.id === focused)
    ? focused
    : items.find((item) => item.id === active)?.id ?? items[0]?.id
  const underline = variant === 'underline'
  const groupSize = items.findIndex((item, index) => index > 0 && item.groupLabel !== undefined)
  const stride = groupSize > 0 ? groupSize : 1
  const contentKey = JSON.stringify(items.map((item) => item.id))

  useEffect(() => { setFocused(active) }, [active])

  useEffect(() => {
    const list = root.current
    if (!list) return
    const reveal = () => {
      const focusedTab = document.activeElement instanceof HTMLElement && document.activeElement.getAttribute('role') === 'tab' && list.contains(document.activeElement)
        ? document.activeElement : list.querySelector<HTMLElement>('[aria-selected=true]')
      if (focusedTab) revealChoice(list, focusedTab)
    }
    reveal()
    // 语言、计数或字体变化也会改变子项宽度，即使整条的宽度不变。
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    for (const item of list.children) observer.observe(item)
    return () => observer.disconnect()
  }, [active, contentKey])

  return (
    <ChoiceRail container={root} contentKey={contentKey} label={ariaLabel} id={tabsId} className={cn(underline ? 'flex w-full' : 'self-start', className)}>
    <m.div
      ref={root}
      layoutRoot
      layoutScroll
      id={`${tabsId}-tablist`}
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(active)
      }}
      className={underline
        ? 'flex min-w-0 max-w-full flex-1 items-center gap-1 overflow-x-auto border-b border-border scrollbar-none'
        : cn(choiceStyles.track, 'self-start')}
    >
      {items.map((item, index) => {
        const on = active === item.id
        return (
          <Fragment key={item.id}>
          {item.groupLabel && <span data-slot="tab-group" aria-hidden className="px-2.5 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">{item.groupLabel}</span>}
          <button
            type="button"
            role="tab"
            id={`${tabsId}-${item.id}`}
            aria-controls={item.panelId}
            aria-label={item.shortLabel ? item.label : undefined}
            aria-description={item.dirty ? t('common:unsavedLeaveTitle') : undefined}
            aria-selected={on}
            tabIndex={entry === item.id ? 0 : -1}
            onFocus={(e) => {
              setFocused(item.id)
              // 只滚动页签条，避免长表单或页面跟着跳动。
              const list = root.current
              if (!list) return
              revealChoice(list, e.currentTarget)
            }}
            onKeyDown={(e) => {
              if (e.altKey || e.ctrlKey || e.metaKey) return
              const next = e.key === 'Home' ? 0
                : e.key === 'End' ? items.length - 1
                : e.key === 'ArrowRight' ? (index + stride) % items.length
                : e.key === 'ArrowLeft' ? (index - stride + items.length) % items.length
                : stride > 1 && e.key === 'ArrowDown' ? (index + 1) % items.length
                : stride > 1 && e.key === 'ArrowUp' ? (index - 1 + items.length) % items.length
                : null
              if (next === null) return
              e.preventDefault()
              // 手动激活：方向键仅定位，Enter / Space 交给原生按钮触发切换。
              root.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus({ preventScroll: true })
            }}
            className={cn(
              choiceStyles.button,
              'min-h-11 px-3 text-sm md:min-h-8',
              underline ? 'py-2 focus-visible:-outline-offset-2' : 'rounded-md',
              on ? 'text-primary-ink' : underline
                ? 'text-muted-foreground after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:rounded-full after:bg-transparent after:transition-[background-color] hover:text-foreground hover:after:bg-primary-soft-border'
                : choiceStyles.idle,
            )}
            onClick={() => { if (!on) onChange(item.id) }}
          >
            {on && (
              <m.span
                aria-hidden
                layoutId={reduced ? undefined : `tab-indicator-${generatedId}`}
                layoutDependency={active}
                transition={SPRING_INDICATOR}
                className={underline
                  ? 'pointer-events-none absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-primary'
                  : choiceStyles.pill}
              />
            )}
            <span className={choiceStyles.label}>
              {item.icon && (
                <item.icon
                  aria-hidden
                  strokeWidth={on ? 2.35 : 2.15}
                  className={cn(
                    'size-4 shrink-0 transition-[opacity,stroke-width] duration-150 motion-reduce:transition-none',
                    !on && 'opacity-90 group-hover/choice:opacity-100',
                  )}
                />
              )}
              {item.shortLabel ? <>
                <span className="min-w-0 truncate @min-[39rem]/tabs:hidden" title={item.label}>{item.shortLabel}</span>
                <span className="hidden @min-[39rem]/tabs:inline">{item.label}</span>
              </> : item.dirty === undefined ? item.label : <span className="max-w-[min(52vw,18rem)] truncate" title={item.label}>{item.label}</span>}
              {item.dirty && <span aria-hidden data-slot="tab-dirty" className="size-1.5 shrink-0 rounded-full bg-warning" />}
              {item.count !== undefined && <TabCount n={item.count} active={on} />}
            </span>
          </button>
          </Fragment>
        )
      })}
    </m.div>
    </ChoiceRail>
  )
}

/// 表单分区首次访问才挂载，之后切签只隐藏，保留尚未保存的输入。
export function TabPanel({ id, labelledBy, active, className, children }: {
  id: string
  labelledBy: string
  active: boolean
  className?: string
  children: React.ReactNode
}) {
  const [visited, setVisited] = useState(active)
  useEffect(() => { if (active) setVisited(true) }, [active])
  return (
    <div
      id={id}
      role="tabpanel"
      aria-labelledby={labelledBy}
      hidden={!active}
      tabIndex={0}
      className={cn(active ? 'motion-safe:animate-panel-enter' : 'hidden', className)}
    >
      {(active || visited) && children}
    </div>
  )
}

function TabCount({ n, active }: { n: number; active: boolean }) {
  return (
    <span
      className={cn(
        'rounded-full px-1.5 py-px text-[10px] font-semibold tabular-nums',
        active ? 'bg-primary-soft text-primary-ink' : 'bg-muted text-muted-foreground',
      )}
    >
      {n}
    </span>
  )
}
