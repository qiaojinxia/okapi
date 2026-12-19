import { AlertTriangle, CheckCircle2, Clock3, Info, X, XCircle } from 'lucide-react'
import { AnimatePresence, useIsPresent, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMediaQuery } from '@/hooks/use-media-query'
import { POPOVER_EXIT, REDUCED_FADE, SPRING_SNAPPY } from '@/lib/motion'
import { cn } from '@/lib/utils'

export type ToastTone = keyof typeof TONE

export interface ToastItem extends ToastInput {
  id: number
  tone: ToastTone
  duration: number
}

interface ToastInput {
  title: string
  description?: string
  tone?: ToastTone
  duration?: number
  action?: string
  save?: { group: string; label: string }
}

/// 模块级消息队列：mutation 回调、工具函数里都能直接 `toast.success()`，
/// 不必把 setMsg 一层层传下去。`<Toaster />` 挂在路由根，订阅并渲染。
///
/// 为什么需要：此前每页各自一个 `msg` 状态，渲染成一行 12px 灰字塞在工具栏下方——
/// 保存成功与保存失败长得一样，且看完不会自己消失，下一次操作前得先分辨这是新消息
/// 还是上次遗留的。
const listeners = new Set<(items: ToastItem[]) => void>()
let items: ToastItem[] = []
let seq = 0
const MAX_VISIBLE = 5

function emit() {
  for (const l of listeners) l(items)
}

function push(input: ToastInput): number {
  const tone = input.tone ?? 'info'
  const id = ++seq
  const item: ToastItem = {
    ...input,
    id,
    tone,
    duration: input.duration ?? (tone === 'error' ? 6_000 : 3_600),
  }
  items = [
    item,
    ...items.filter((existing) => {
      if (item.action || existing.action) return item.action !== existing.action
      return existing.tone !== item.tone || existing.title !== item.title || existing.description !== item.description
    }),
  ].slice(0, MAX_VISIBLE)
  emit()
  return id
}

function dismissGroup(ids: number[]) {
  items = items.filter(item => !ids.includes(item.id))
  emit()
}

export function dismissToast(id: number) {
  dismissGroup([id])
}

export const toast = Object.assign(
  (title: string, opts?: Omit<ToastInput, 'title'>) => push({ title, ...opts }),
  {
    success: (title: string, description?: string) =>
      push({ title, description, tone: 'success' }),
    error: (title: string, description?: string) => push({ title, description, tone: 'error' }),
    info: (title: string, description?: string) => push({ title, description, tone: 'info' }),
    warning: (title: string, description?: string) =>
      push({ title, description, tone: 'warning' }),
  },
)

const TONE = {
  success: { icon: CheckCircle2, cls: 'text-success-ink', border: 'border-success-subtle-border' },
  error: { icon: XCircle, cls: 'text-destructive-ink', border: 'border-destructive-subtle-border' },
  warning: { icon: AlertTriangle, cls: 'text-warning-ink', border: 'border-warning-subtle-border' },
  pending: { icon: Clock3, cls: 'text-warning-ink', border: 'border-warning-subtle-border' },
  info: { icon: Info, cls: 'text-info-ink', border: 'border-info-subtle-border' },
} as const

export function Toaster() {
  const [list, setList] = useState<ToastItem[]>(items)
  const { t } = useTranslation()
  const narrow = useMediaQuery('(width < 40rem)')
  const [expandedId, setExpandedId] = useState<number>()
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    listeners.add(setList)
    return () => {
      listeners.delete(setList)
    }
  }, [])
  useLayoutEffect(() => {
    const host = root.current
    if (!host || !list.length) return
    const avoidFocus = () => {
      const focused = document.activeElement
      if (host.contains(focused)) return
      host.style.top = ''
      if (!(focused instanceof HTMLElement) || !focused.matches(':focus-visible')) return
      const rect = focused.getBoundingClientRect()
      const overlaps = Array.from(host.children).some(card => {
        const b = card.getBoundingClientRect()
        return rect.left < b.right && rect.right > b.left && rect.top < b.bottom && rect.bottom > b.top
      })
      if (overlaps) host.style.top = `${Math.ceil(rect.bottom)}px`
    }
    const observer = new ResizeObserver(avoidFocus)
    observer.observe(host)
    document.addEventListener('focusin', avoidFocus)
    return () => {
      document.removeEventListener('focusin', avoidFocus)
      observer.disconnect()
      host.style.top = ''
    }
  }, [list])
  const grouped = new Map<string, ToastItem[]>()
  for (const item of list) {
    if (!item.save) continue
    const { group } = item.save
    grouped.set(group, [...(grouped.get(group) ?? []), item])
  }
  const canExpand = (narrow && list.length > 1) || Array.from(grouped.values()).some(batch => batch.length > 2)
  const showAll = canExpand && expandedId === list[0]?.id
  return (
    <div
      ref={root}
      data-slot="toaster"
      className="pointer-events-none fixed top-0 inset-x-0 z-[70] flex flex-col items-end gap-2 pt-[max(var(--inset),env(safe-area-inset-top))] pr-[max(var(--inset),env(safe-area-inset-right))] pl-[max(var(--inset),env(safe-area-inset-left))] [--inset:0.75rem] sm:[--inset:1.25rem]"
      aria-live="polite"
      aria-relevant="additions text"
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {list.map((item, index) => {
          const batch = !showAll && item.save ? grouped.get(item.save.group) : undefined
          const hidden = !showAll && ((narrow && index > 0) || (batch && batch[0] !== item))
          const ids = batch?.map(entry => entry.id) ?? [item.id]
          const title = ids.length > 2 ? t('common:toastSavedCount', { n: ids.length })
            : batch?.length === 2 ? t('common:toastSavedGroup', {
              first: batch[1].save?.label, second: batch[0].save?.label,
            }) : item.title
          const toggle = index === 0 && canExpand && (showAll || ids.length !== list.length || ids.length > 2)
          return <ToastCard key={item.id} item={item} title={title} hidden={!!hidden} onClose={() => dismissGroup(ids)}
            more={toggle ? list.length : 0} expanded={showAll} onToggle={() => setExpandedId(showAll ? undefined : item.id)} />
        })}
      </AnimatePresence>
    </div>
  )
}

interface ToastCardProps {
  item: ToastItem
  title: string
  hidden: boolean
  more: number
  expanded: boolean
  onToggle: () => void
  onClose: () => void
  ref?: React.Ref<HTMLDivElement>
}

function ToastCard({ item, ref, title, hidden, more, expanded, onToggle, onClose }: ToastCardProps) {
  const { t } = useTranslation()
  const isPresent = useIsPresent()
  const reduced = useReducedMotion()
  const [paused, setPaused] = useState(false)
  const Icon = TONE[item.tone].icon
  const pausable = item.tone === 'error' || item.tone === 'warning' || item.description !== undefined

  useEffect(() => {
    if (item.duration === 0 || (paused && !hidden)) return undefined
    const timer = window.setTimeout(() => dismissToast(item.id), item.duration)
    return () => window.clearTimeout(timer)
  }, [item.id, item.duration, paused, hidden])

  return (
    <m.div
      ref={ref}
      layout={reduced ? false : 'position'}
      role={isPresent && !hidden ? (item.tone === 'error' ? 'alert' : 'status') : undefined}
      aria-hidden={!isPresent || hidden || undefined}
      inert={!isPresent || hidden}
      onMouseEnter={pausable ? () => setPaused(true) : undefined}
      onMouseLeave={pausable ? () => setPaused(false) : undefined}
      onFocus={pausable ? () => setPaused(true) : undefined}
      onBlur={pausable ? () => setPaused(false) : undefined}
      initial={reduced ? { opacity: 0 } : { opacity: 0, x: 12, y: -8, scale: 0.98 }}
      animate={reduced ? { opacity: 1, transition: REDUCED_FADE } : { opacity: 1, x: 0, y: 0, scale: 1, transition: SPRING_SNAPPY }}
      exit={
        reduced
          ? { opacity: 0, transition: REDUCED_FADE }
          : { opacity: 0, x: 8, y: -4, scale: 0.98, transition: POPOVER_EXIT }
      }
      className={cn(
        'flex w-fit min-w-[min(13rem,100%)] max-w-full origin-top-right items-start gap-2 rounded-xl border bg-popover px-3.5 py-2.5 pr-2.5 text-sm shadow-popover sm:max-w-sm sm:gap-3 sm:py-3.5',
        isPresent ? 'pointer-events-auto' : 'pointer-events-none',
        hidden && 'hidden',
        TONE[item.tone].border,
      )}
    >
      <Icon aria-hidden className={cn('mt-0.5 h-4 w-4 shrink-0', TONE[item.tone].cls)} />
      <div id={`toast-${item.id}`} className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium leading-5 break-words">{title}</span>
        {item.description !== undefined && (
          <span className="text-xs leading-5 text-muted-foreground break-words">
            {item.description}
          </span>
        )}
      </div>
      {more > 0 && <button type="button" onClick={onToggle} aria-expanded={expanded}
        aria-label={expanded ? t('common:toastLess') : t('common:toastMore', { n: more })}
        className="-my-1.5 -mr-2 h-8 min-w-8 rounded-md px-1 text-xs font-medium text-primary-ink tabular-nums hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
        {expanded ? t('common:toastLess') : `+${more - 1}`}
      </button>}
      <button
        type="button"
        aria-describedby={`toast-${item.id}`}
        aria-label={t('common:close')}
        className="-my-1.5 grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring motion-reduce:transition-none"
        onClick={onClose}
      >
        <X aria-hidden className="h-3.5 w-3.5" />
      </button>
    </m.div>
  )
}
