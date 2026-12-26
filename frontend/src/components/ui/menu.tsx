import { Check, type LucideIcon } from 'lucide-react'
import { AnimatePresence, useIsPresent, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { cloneElement, createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { POPOVER_ENTER, POPOVER_EXIT, REDUCED_FADE } from '@/lib/motion'
import { Tooltip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

function revealMenuItem(container: HTMLElement | null, item: HTMLElement | undefined) {
  if (!container || !item || container.scrollHeight <= container.clientHeight) return
  const parent = container.getBoundingClientRect()
  const child = item.getBoundingClientRect()
  if (child.top < parent.top + 6) container.scrollTop += child.top - parent.top - 6
  else if (child.bottom > parent.bottom - 6) container.scrollTop += child.bottom - parent.bottom + 6
}

interface MenuCtx {
  close: () => void
}
const Ctx = createContext<MenuCtx>({ close: () => undefined })

interface MenuProps {
  /// 单个按钮或透传原生按钮 props 的组件（如 Button）。
  trigger: React.ReactElement<React.ButtonHTMLAttributes<HTMLButtonElement>>
  align?: 'start' | 'end'
  /// `fixed`：面板按触发器的屏幕坐标浮出，不会被表格这类 `overflow` 容器裁掉；
  /// 下方放不下而上方放得下就翻到上方，页面滚动或窗口缩放时收起。
  /// 缺省 `absolute` 跟随触发器所在的定位容器（顶栏菜单）。
  strategy?: 'absolute' | 'fixed'
  /// 弹层最小宽度类，如 `min-w-56`。
  className?: string
  children: React.ReactNode
}

/// 下拉菜单（无依赖）：点击切换、外点关闭、Esc 关闭、选中后自动关闭。
///
/// 用在顶栏身份菜单与表格行的"更多"动作——五个以上的行动作平铺成一排图标已经
/// 认不出谁是谁，折进菜单给文字。方向键定位，Enter / Space 选择，Esc 返回触发器。
export function Menu({ trigger, align = 'end', strategy = 'absolute', className, children }: MenuProps) {
  const reduced = useReducedMotion()
  const [open, setOpen] = useState(false)
  // 懒挂载弹层（同 Tooltip）：关闭静止时不挂空闲 Portal 与 AnimatePresence，避免每表格行白养一份子树
  const [mounted, setMounted] = useState(false)
  const openMenu = () => {
    setMounted(true)
    setOpen(true)
  }
  const [place, setPlace] = useState<{
    top?: number
    bottom?: number
    left?: number
    width?: number
    maxHeight?: number
  }>({})
  const root = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const startAtEnd = useRef(false)
  const id = useId()
  const focusTrigger = () => root.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
  const close = () => {
    focusTrigger()
    setOpen(false)
  }

  useEffect(() => {
    if (!open) return undefined
    const items = panel.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)')
    const first = startAtEnd.current ? items?.[items.length - 1] : items?.[0]
    ;(first ?? panel.current)?.focus({ preventScroll: true })
    revealMenuItem(panel.current, first)
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!root.current?.contains(target) && !panel.current?.contains(target)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => {
      document.removeEventListener('pointerdown', onDown)
    }
  }, [open])

  // fixed 浮层：打开时按触发器位置定位（绘制前完成，不闪）；
  // 下方放不下时优先翻到更宽敞的上方，若两侧均略紧则限制最大高度并内部滚动，绝不裁出视口。
  useLayoutEffect(() => {
    if (!open || strategy !== 'fixed') return
    const anchor = root.current?.getBoundingClientRect()
    if (!anchor) return
    const height = panel.current?.offsetHeight ?? 0
    const gap = 6
    const margin = 8
    const spaceBelow = window.innerHeight - anchor.bottom - gap - margin
    const spaceAbove = anchor.top - gap - margin
    const flip = spaceBelow < height && spaceAbove > spaceBelow
    const available = Math.max(0, flip ? spaceAbove : spaceBelow)
    const clampedHeight = Math.min(height, Math.max(available, 80))
    const rawBottom = window.innerHeight - anchor.top + gap
    // 向上翻转且触发器靠近顶沿时，防止弹层顶边越出视口（top < margin）
    const safeBottom = Math.min(rawBottom, Math.max(margin, window.innerHeight - clampedHeight - margin))
    const width = panel.current?.offsetWidth ?? 0
    const left = align === 'end' ? anchor.right - width : anchor.left
    setPlace({
      width,
      ...(flip ? { bottom: safeBottom } : { top: Math.min(anchor.bottom + gap, Math.max(margin, window.innerHeight - clampedHeight - margin)) }),
      left: Math.max(margin, Math.min(left, window.innerWidth - width - margin)),
      maxHeight: Math.max(available, 80),
    })
  }, [open, strategy, align])

  // 浮层脱离了触发器所在的滚动容器，触发器一动它就会悬在半空：触发器位置变了就收起。
  // 只看位置、不看滚动事件本身——打开前刚发生的滚动（点击前滚到可见）事件会在打开后才送达，
  // 那种滚动并没有让触发器离开浮层。
  useEffect(() => {
    if (!open || strategy !== 'fixed') return undefined
    const anchor = root.current?.getBoundingClientRect()
    let frame = 0
    const dismiss = () => setOpen(false)
    const dismissIfMoved = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        const now = root.current?.getBoundingClientRect()
        if (!anchor || !now || Math.abs(now.top - anchor.top) > 1 || Math.abs(now.left - anchor.left) > 1) setOpen(false)
      })
    }
    window.addEventListener('resize', dismiss)
    window.addEventListener('scroll', dismissIfMoved, { capture: true, passive: true })
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('scroll', dismissIfMoved, true)
    }
  }, [open, strategy])

  const handleBlur = (e: React.FocusEvent) => {
    const next = e.relatedTarget as Node | null
    if (!root.current?.contains(next) && !panel.current?.contains(next)) setOpen(false)
  }

  const flipped = strategy === 'fixed' && place.bottom !== undefined
  const showPortal = open || mounted
  const menuPanel = showPortal ? (
    <AnimatePresence onExitComplete={() => setMounted(false)}>
      {open && (
        <MenuPanel
          key="menu-panel"
          id={id}
          panel={panel}
          labelledBy={trigger.props.id ?? `${id}-trigger`}
          strategy={strategy}
          align={align}
          flipped={flipped}
          place={place}
          reduced={Boolean(reduced)}
          className={className}
          onClose={close}
          onBlur={handleBlur}
        >
          {children}
        </MenuPanel>
      )}
    </AnimatePresence>
  ) : null

  const button = cloneElement(trigger, {
    id: trigger.props.id ?? `${id}-trigger`,
    'aria-haspopup': 'menu',
    'aria-expanded': open,
    'aria-controls': open ? id : undefined,
    onClick: (e) => {
      trigger.props.onClick?.(e)
      if (e.defaultPrevented) return
      startAtEnd.current = false
      if (open) setOpen(false)
      else openMenu()
    },
    onKeyDown: (e) => {
      trigger.props.onKeyDown?.(e)
      if (e.defaultPrevented || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return
      e.preventDefault()
      startAtEnd.current = e.key === 'ArrowUp'
      openMenu()
    },
  })
  const label = trigger.props['aria-label']
  return (
    <div ref={root} className="relative inline-flex" onBlur={handleBlur}>
      {label ? <Tooltip content={open ? '' : label} side={strategy === 'fixed' ? 'top' : 'bottom'}>{button}</Tooltip> : button}
      {showPortal && (strategy === 'fixed' ? createPortal(menuPanel, document.body) : menuPanel)}
    </div>
  )
}

function MenuPanel({
  id,
  panel,
  labelledBy,
  strategy,
  align,
  flipped,
  place,
  reduced,
  className,
  onClose,
  onBlur,
  children,
}: {
  id: string
  panel: React.RefObject<HTMLDivElement | null>
  labelledBy: string
  strategy: 'absolute' | 'fixed'
  align: 'start' | 'end'
  flipped: boolean
  place: { top?: number; bottom?: number; left?: number; width?: number; maxHeight?: number }
  reduced: boolean
  className?: string
  onClose: () => void
  onBlur: (e: React.FocusEvent) => void
  children: React.ReactNode
}) {
  const isPresent = useIsPresent()

  return (
    <Ctx.Provider value={{ close: onClose }}>
      <m.div
        ref={panel}
        id={id}
        role={isPresent ? 'menu' : undefined}
        aria-hidden={!isPresent || undefined}
        aria-labelledby={labelledBy}
        tabIndex={-1}
        onBlur={onBlur}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onClose()
            return
          }
          if (e.key === 'Tab') {
            // 从触发器继续自然 Tab 顺序；Shift+Tab 则回到触发器。
            if (e.shiftKey) e.preventDefault()
            onClose()
            return
          }
          const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)')]
          if (items.length === 0) return
          const index = items.indexOf(document.activeElement as HTMLButtonElement)
          const next = e.key === 'Home' ? 0
            : e.key === 'End' ? items.length - 1
            : e.key === 'ArrowDown' ? (index + 1) % items.length
            : e.key === 'ArrowUp' ? (index - 1 + items.length) % items.length
            : null
          if (next === null) return
          e.preventDefault()
          items[next]?.focus({ preventScroll: true })
          revealMenuItem(panel.current, items[next])
        }}
        style={strategy === 'fixed' ? place : undefined}
        initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1, transition: reduced ? REDUCED_FADE : POPOVER_ENTER }}
        exit={reduced ? { opacity: 0, transition: REDUCED_FADE } : { opacity: 0, scale: 0.98, transition: POPOVER_EXIT }}
        className={cn(
          'z-50 flex min-w-48 flex-col gap-0.5 overflow-y-auto overscroll-contain rounded-xl border border-border/85 bg-popover p-1.5 shadow-popover [&>button]:shrink-0',
          !isPresent && 'pointer-events-none',
          strategy === 'fixed' ? 'fixed' : cn('absolute top-full mt-1.5', align === 'end' ? 'right-0' : 'left-0'),
          flipped
            ? align === 'end' ? 'origin-bottom-right' : 'origin-bottom-left'
            : align === 'end' ? 'origin-top-right' : 'origin-top-left',
          className,
        )}
      >
        {children}
      </m.div>
    </Ctx.Provider>
  )
}

export function MenuItem({
  icon: Icon,
  children,
  onSelect,
  destructive = false,
  disabled = false,
  current = false,
  trailing,
}: {
  icon?: LucideIcon
  children: React.ReactNode
  onSelect?: () => void
  destructive?: boolean
  disabled?: boolean
  current?: boolean
  trailing?: React.ReactNode
}) {
  const { close } = useContext(Ctx)
  return (
    <button
      type="button"
      role="menuitem"
      aria-current={current || undefined}
      tabIndex={-1}
      disabled={disabled}
      onClick={() => {
        close()
        onSelect?.()
      }}
      className={cn(
        'group/item flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 motion-reduce:transition-none md:min-h-9',
        'focus-visible:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50',
        destructive ? 'text-destructive-ink hover:bg-destructive-soft focus-visible:bg-destructive-soft focus-visible:outline-destructive' : 'hover:bg-accent',
        current && 'bg-primary-soft font-medium text-primary-ink hover:bg-primary-soft focus-visible:bg-primary-soft',
      )}
    >
      {Icon && <Icon aria-hidden strokeWidth={current ? 2.4 : 2.15} className={cn('size-[17px] shrink-0 transition-colors motion-reduce:transition-none', !current && !destructive && 'text-muted-foreground group-hover/item:text-primary-ink group-focus-visible/item:text-primary-ink')} />}
      <span className="min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]">{children}</span>
      {trailing !== undefined && <span className="text-xs text-muted-foreground">{trailing}</span>}
      {current && <Check aria-hidden strokeWidth={2.5} className="size-4 shrink-0" />}
    </button>
  )
}

export function MenuLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2.5 pt-1.5 pb-1 text-[11.5px] font-medium text-muted-foreground">
      {children}
    </div>
  )
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 h-px bg-border/70" />
}
