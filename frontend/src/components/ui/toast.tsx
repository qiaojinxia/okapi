import { AlertTriangle, CheckCircle2, Clock3, Info, X, XCircle } from 'lucide-react'
import { AnimatePresence, useIsPresent, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { POPOVER_EXIT, REDUCED_FADE, SPRING_SNAPPY } from '@/lib/motion'
import { cn } from '@/lib/utils'

export type ToastTone = keyof typeof TONE

export interface ToastItem {
  id: number
  tone: ToastTone
  title: string
  description?: string
  /// 毫秒；0 = 不自动消失（需要用户处理的错误）。
  duration: number
}

interface ToastInput {
  title: string
  description?: string
  tone?: ToastTone
  duration?: number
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
    id,
    tone,
    title: input.title,
    description: input.description,
    duration: input.duration ?? (tone === 'error' ? 6_000 : 3_600),
  }
  items = [
    item,
    ...items.filter(
      (existing) =>
        existing.tone !== item.tone ||
        existing.title !== item.title ||
        existing.description !== item.description,
    ),
  ].slice(0, MAX_VISIBLE)
  emit()
  return id
}

export function dismissToast(id: number) {
  items = items.filter((t) => t.id !== id)
  emit()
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
  useEffect(() => {
    listeners.add(setList)
    return () => {
      listeners.delete(setList)
    }
  }, [])
  return (
    <div
      data-slot="toaster"
      className="pointer-events-none fixed top-0 inset-x-0 z-[70] flex flex-col items-end gap-2 pt-[max(var(--inset),env(safe-area-inset-top))] pr-[max(var(--inset),env(safe-area-inset-right))] pl-[max(var(--inset),env(safe-area-inset-left))] [--inset:0.75rem] sm:[--inset:1.25rem]"
      aria-live="polite"
      aria-relevant="additions text"
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {list.map((t) => (
          <ToastCard key={t.id} item={t} />
        ))}
      </AnimatePresence>
    </div>
  )
}

function ToastCard({ item, ref }: { item: ToastItem; ref?: React.Ref<HTMLDivElement> }) {
  const { t } = useTranslation()
  const isPresent = useIsPresent()
  const reduced = useReducedMotion()
  const [paused, setPaused] = useState(false)
  const Icon = TONE[item.tone].icon
  const pausable = item.tone === 'error' || item.tone === 'warning' || item.description !== undefined

  useEffect(() => {
    if (item.duration === 0 || paused) return undefined
    const timer = window.setTimeout(() => dismissToast(item.id), item.duration)
    return () => window.clearTimeout(timer)
  }, [item.id, item.duration, paused])

  return (
    <m.div
      ref={ref}
      layout={reduced ? false : 'position'}
      role={isPresent ? (item.tone === 'error' ? 'alert' : 'status') : undefined}
      aria-hidden={!isPresent || undefined}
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
        'flex w-fit min-w-[min(13rem,100%)] max-w-full origin-top-right items-start gap-3 rounded-xl border bg-popover p-3.5 pr-2.5 text-sm shadow-popover sm:max-w-sm',
        isPresent ? 'pointer-events-auto' : 'pointer-events-none',
        TONE[item.tone].border,
      )}
    >
      <Icon aria-hidden className={cn('mt-0.5 h-4 w-4 shrink-0', TONE[item.tone].cls)} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium leading-5 break-words">{item.title}</span>
        {item.description !== undefined && (
          <span className="text-xs leading-5 text-muted-foreground break-words">
            {item.description}
          </span>
        )}
      </div>
      <button
        type="button"
        aria-label={t('common:close')}
        className="-my-1.5 grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring motion-reduce:transition-none"
        onClick={() => dismissToast(item.id)}
      >
        <X aria-hidden className="h-3.5 w-3.5" />
      </button>
    </m.div>
  )
}
