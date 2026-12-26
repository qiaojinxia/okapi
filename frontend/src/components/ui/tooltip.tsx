import { AnimatePresence, useIsPresent, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { cloneElement, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { isBehindModal } from '@/hooks/use-modal-focus'
import { REDUCED_FADE, TOOLTIP_ENTER, TOOLTIP_EXIT } from '@/lib/motion'
import { cn } from '@/lib/utils'

interface TooltipProps {
  /// 提示内容；空串 / null / undefined / false = 不显示。支持纯文本或结构化 ReactNode。
  content: ReactNode
  side?: 'top' | 'bottom' | 'right'
  openOnClick?: boolean
  disabledLabel?: string
  /// 触发元素；需能接受 mouse/focus 事件（普通 DOM 元素或透传 props 的组件）。
  children: React.ReactElement
  className?: string
}

/// 轻量 tooltip（无依赖，portal 到 body）。
///
/// 替代原生 `title`：原生提示要停留近 1s 才出现、样式不可控、暗色下是白底黑字，
/// 表格里一排图标按钮全靠它辨认动作，慢一拍就会点错。portal 而非就地渲染是因为
/// 表格容器 `overflow-auto` 会把上方弹出的提示裁掉。
/// 长说明与触发控件关联；靠近视口边缘时换行、翻转并限制位置。
///
/// 外观采用克制的浮层卡片（index.css 的 `.note` / `.note-body`）：
/// 与弹窗 / 菜单共用纸白与暗板表面、细边与轻投影，清晰易读且不过度装饰。
/// 全站同一时刻只显示一枚悬浮提示：悬停或聚焦到另一处时立刻收起上一枚，避免屏幕上同时浮出两张提示卡。
/// 鼠标悬停默认延迟 320ms 防止划过表格/工具栏乱闪；刚收起另一枚后 450ms 内热切换免等待；键盘聚焦始终 0ms 即显。
let dismissActiveTooltip: (() => void) | null = null
let lastTooltipClosedAt = 0
const HOVER_OPEN_DELAY_MS = 320
const WARM_HANDOFF_MS = 450

export function Tooltip({ content, side = 'top', openOnClick = false, disabledLabel, children, className }: TooltipProps) {
  const reduced = useReducedMotion()
  const pinned = useRef(false)
  const anchor = useRef<HTMLSpanElement>(null)
  const popup = useRef<HTMLSpanElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hovered = useRef(false)
  const id = useId()
  const [open, setOpen] = useState(false)
  // 弹层（portal + AnimatePresence）只在显示和退场动画期间挂着：表格里一行常有五六个提示，
  // 常驻的话几十行就是几百个空 portal，列表挂载和每次重渲染都要白白多走一遍。
  const [mounted, setMounted] = useState(false)
  const empty = content === '' || content === null || content === undefined || content === false
  const visible = open && !empty
  const cancelClose = () => { if (timer.current !== null) clearTimeout(timer.current); timer.current = null }
  const cancelOpen = () => { if (openTimer.current !== null) clearTimeout(openTimer.current); openTimer.current = null }
  const dismissRef = useRef(hide)
  // 重渲染后仍用同一个关闭函数，避免点开已聚焦的帮助时误关自身。
  function hide() {
    pinned.current = false
    cancelOpen()
    cancelClose()
    if (dismissActiveTooltip === dismissRef.current) {
      dismissActiveTooltip = null
      lastTooltipClosedAt = Date.now()
    }
    setOpen(false)
  }
  const show = () => {
    cancelOpen()
    cancelClose()
    if (empty) return
    if (dismissActiveTooltip && dismissActiveTooltip !== dismissRef.current) dismissActiveTooltip()
    dismissActiveTooltip = dismissRef.current
    setMounted(true)
    setOpen(true)
  }
  const showOnHover = () => {
    cancelClose()
    if (empty) return
    const warm = dismissActiveTooltip !== null || Date.now() - lastTooltipClosedAt < WARM_HANDOFF_MS
    if (warm) {
      show()
      return
    }
    cancelOpen()
    openTimer.current = setTimeout(() => {
      openTimer.current = null
      if (hovered.current) show()
    }, HOVER_OPEN_DELAY_MS)
  }
  const leave = () => {
    cancelOpen()
    cancelClose()
    timer.current = setTimeout(() => {
      if (!hovered.current && !anchor.current?.contains(document.activeElement)) hide()
    }, 120)
  }
  useEffect(() => () => {
    if (openTimer.current !== null) clearTimeout(openTimer.current)
    if (timer.current !== null) clearTimeout(timer.current)
    if (dismissActiveTooltip === dismissRef.current) dismissActiveTooltip = null
  }, [])

  useLayoutEffect(() => {
    if (empty && (open || openTimer.current !== null)) dismissRef.current()
  }, [empty, open])

  useLayoutEffect(() => {
    const tip = popup.current, trigger = anchor.current
    if (!visible || !tip || !trigger) return
    let frame = 0
    let previous = ''
    let lastBounds = ''
    let stableFrames = 0
    const startedAt = performance.now()
    const place = (settle = false) => {
      const viewport = window.visualViewport
      const left = (viewport?.offsetLeft ?? 0) + 8, top = (viewport?.offsetTop ?? 0) + 8
      const width = (viewport?.width ?? window.innerWidth) - 16
      const height = (viewport?.height ?? window.innerHeight) - 16
      const maxWidth = `${Math.max(0, Math.min(320, width))}px`
      const maxHeight = `${Math.max(0, height)}px`
      const boundsKey = `${maxWidth}:${maxHeight}`
      if (boundsKey !== lastBounds) {
        tip.style.maxWidth = maxWidth
        tip.style.maxHeight = maxHeight
        lastBounds = boundsKey
      }
      // 提示卡的尺寸取布局尺寸（offset*），不取 getBoundingClientRect：入场动画期间它缩放在 96%，
      // 按缩小后的宽度贴边夹位，放大到 100% 时会探出视口几个像素。
      const target = trigger.getBoundingClientRect(), box = { width: tip.offsetWidth, height: tip.offsetHeight }
      if (pinned.current && (target.bottom < top || target.top > top + height || target.right < left || target.left > left + width)) {
        dismissRef.current()
        return
      }
      const above = target.top - top - 6, below = top + height - target.bottom - 6
      const beside = side === 'right' && target.right + 8 + box.width <= left + width
      const onTop = side === 'bottom' ? below < box.height && above > below : above >= box.height || above >= below
      const x = beside ? target.right + 8 : Math.max(left, Math.min(target.left + (target.width - box.width) / 2, left + width - box.width))
      const y = Math.max(top, Math.min(beside ? target.top + (target.height - box.height) / 2 : onTop ? target.top - box.height - 6 : target.bottom + 6, top + height - box.height))
      const next = `${x}:${y}:${beside ? 'r' : onTop ? 't' : 'b'}`
      if (next !== previous) {
        tip.style.left = `${x}px`
        tip.style.top = `${y}px`
        tip.style.transformOrigin = beside ? 'left center' : onTop ? 'bottom center' : 'top center'
        previous = next
        stableFrames = 0
      } else if (settle) {
        stableFrames += 1
      }
      tip.style.visibility = 'visible'
      // 抽屉入场通过 transform 位移锚点且不触发 ResizeObserver：仅在刚打开且位置尚未连续稳定时短暂跟随，
      // 稳定后立即停帧，静止状态下保持 0 Hz 零重排开销。
      if (settle && stableFrames < 3 && performance.now() - startedAt < 600) {
        frame = requestAnimationFrame(() => place(true))
      }
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => place(false))
    }
    place(true)
    const observer = new ResizeObserver(schedule)
    observer.observe(trigger)
    observer.observe(tip)
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
    }
  }, [visible, side])

  // 页面滚动、离开控件或 Escape 收起；提示本身可悬停阅读。
  useEffect(() => {
    if (!visible) return
    const scroll = (e: Event) => {
      if (popup.current?.contains(e.target as Node)) return
      if (!anchor.current?.contains(document.activeElement)) hide()
    }
    const outside = (e: PointerEvent) => { if (!anchor.current?.contains(e.target as Node) && !popup.current?.contains(e.target as Node)) hide() }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return
      if (isBehindModal(anchor.current)) return hide()
      e.preventDefault()
      e.stopPropagation()
      hide()
    }
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', hide)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', hide)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [visible])

  const child = children as ReactElement<{ 'aria-label'?: string; 'aria-describedby'?: string }>
  const trigger = visible && child.props['aria-label'] !== content
    ? cloneElement(child, { 'aria-describedby': [child.props['aria-describedby'], id].filter(Boolean).join(' ') }) : children
  const activate = () => {
    hovered.current = false
    if (!openOnClick || pinned.current) return hide()
    pinned.current = true
    show()
  }

  return (
    <>
      <span
        ref={anchor}
        role={disabledLabel ? 'group' : undefined}
        aria-label={disabledLabel}
        aria-disabled={disabledLabel ? true : undefined}
        aria-describedby={disabledLabel && disabledLabel !== content && visible ? id : undefined}
        tabIndex={disabledLabel ? 0 : undefined}
        className={cn('inline-flex', disabledLabel && 'cursor-not-allowed rounded-md outline-none focus-visible:outline-2 focus-visible:outline-ring', className)}
        onMouseEnter={() => { hovered.current = true; showOnHover() }}
        onMouseLeave={() => { hovered.current = false; leave() }}
        onClickCapture={event => {
          if (disabledLabel) {
            event.stopPropagation()
            show()
          } else activate()
        }}
        onKeyDown={disabledLabel ? event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            show()
          }
        } : undefined}
        onFocus={show}
        onBlur={leave}
      >
        {trigger}
      </span>
      {(mounted || visible) && createPortal(
        <AnimatePresence onExitComplete={() => setMounted(false)}>
          {visible && (
            <TooltipPopup
              key="tooltip-popup"
              id={id}
              popup={popup}
              side={side}
              reduced={Boolean(reduced)}
              content={content}
              onMouseEnter={() => { hovered.current = true; cancelClose() }}
              onMouseLeave={() => { hovered.current = false; leave() }}
            />
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  )
}

function TooltipPopup({
  id,
  popup,
  side,
  reduced,
  content,
  onMouseEnter,
  onMouseLeave,
}: {
  id: string
  popup: React.RefObject<HTMLSpanElement | null>
  side: 'top' | 'bottom' | 'right'
  reduced: boolean
  content: ReactNode
  onMouseEnter: () => void
  onMouseLeave: () => void
}) {
  const isPresent = useIsPresent()

  return (
    <m.span
      id={id}
      ref={popup}
      role={isPresent ? 'tooltip' : undefined}
      aria-hidden={!isPresent || undefined}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      initial={reduced ? { opacity: 0 } : {
        opacity: 0, scale: 0.96, x: side === 'right' ? -4 : 0, y: side === 'right' ? 0 : side === 'top' ? 4 : -4,
      }}
      animate={reduced ? { opacity: 1, transition: REDUCED_FADE } : { opacity: 1, scale: 1, x: 0, y: 0, transition: TOOLTIP_ENTER }}
      exit={reduced ? { opacity: 0, transition: REDUCED_FADE } : { opacity: 0, scale: 0.98, transition: TOOLTIP_EXIT }}
      className={cn('note invisible fixed top-0 left-0 z-[80] w-max max-w-xs', !isPresent && 'pointer-events-none')}
    >
      {/* max-h-[inherit]：定位代码把可用高度写在外层上，内层照这个高度滚动 */}
      <span
        className={cn(
          'note-body block max-h-[inherit] overflow-auto overscroll-contain text-xs',
          typeof content === 'string'
            ? 'px-2.5 py-1.5 leading-[1.4] whitespace-pre-line [overflow-wrap:anywhere]'
            : 'p-3 leading-normal',
        )}
      >
        {content}
      </span>
    </m.span>
  )
}
