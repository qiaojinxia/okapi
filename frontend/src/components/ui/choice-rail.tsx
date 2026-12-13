import { useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

export const choiceStyles = {
  track: 'inline-flex min-w-0 max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-control-border/80 bg-muted/65 p-0.5 shadow-inset scrollbar-none',
  button: 'group/choice relative inline-flex shrink-0 items-center font-medium whitespace-nowrap transition-[color,background-color] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring',
  idle: 'text-muted-foreground enabled:hover:bg-card/60 enabled:hover:text-foreground dark:enabled:hover:bg-accent',
  pill: 'pointer-events-none absolute inset-0 rounded-md bg-card shadow-control ring-1 ring-inset ring-primary-soft-border dark:bg-primary-soft forced-colors:border',
  label: 'relative z-10 inline-flex items-center gap-1.5 transition-[scale] duration-150 ease-out group-[:enabled:active]/choice:scale-[0.96]',
}

const scrollButton = 'flex w-7 shrink-0 items-center justify-center rounded-md border border-control-border/80 bg-card text-muted-foreground transition-[background-color,color,scale] duration-150 ease-out enabled:hover:bg-accent enabled:hover:text-primary-ink enabled:active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-35'
const edgeFade = 16

// 滚动按钮位于选项组之外，浏览被折叠的选项不会改变当前选择。
export function ChoiceRail({ container, contentKey, children, label, id, className }: {
  container: RefObject<HTMLDivElement | null>
  contentKey: string
  children: ReactNode
  label?: string
  id?: string
  className?: string
}) {
  const { t } = useTranslation()
  const root = useRef<HTMLDivElement>(null)
  const [scroll, setScroll] = useState({ overflow: false, back: false, forward: false })
  useLayoutEffect(() => {
    const node = container.current, outer = root.current
    if (!node || !outer) return
    const measure = () => {
      // 判断整组是否需要滚动时，使用未扣除按钮的宽度，避免变宽后按钮仍不消失。
      const overflow = node.scrollWidth + node.offsetWidth - node.clientWidth > outer.clientWidth + 1
      const next = { overflow, back: node.scrollLeft > 1, forward: node.scrollLeft + node.clientWidth < node.scrollWidth - 1 }
      setScroll((prev) => prev.overflow === next.overflow && prev.back === next.back && prev.forward === next.forward ? prev : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    observer.observe(outer)
    for (const child of node.children) observer.observe(child)
    node.addEventListener('scroll', measure, { passive: true })
    return () => { observer.disconnect(); node.removeEventListener('scroll', measure) }
  }, [container, contentKey])
  const move = (direction: number) => {
    const node = container.current
    if (!node) return
    node.scrollBy({
      left: direction * Math.max(80, node.clientWidth * 0.8),
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    })
  }
  const name = label ?? t('common:options')
  const maskImage = scroll.back || scroll.forward
    ? `linear-gradient(to right, ${scroll.back ? `transparent, black ${edgeFade}px` : 'black 0'}, ${scroll.forward ? `black calc(100% - ${edgeFade}px), transparent` : 'black 100%'})`
    : undefined
  return <div ref={root} id={id} className={cn('inline-flex min-w-0 max-w-full items-stretch gap-1', className)}>
    {scroll.overflow && <button type="button" aria-label={t('common:previousOptions', { name })} aria-controls={container.current?.id || undefined} disabled={!scroll.back} onClick={() => move(-1)} className={scrollButton}>
      <ChevronLeft aria-hidden className="h-4 w-4" />
    </button>}
    <div className="flex min-w-0 flex-1" style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}>
      {children}
    </div>
    {scroll.overflow && <button type="button" aria-label={t('common:nextOptions', { name })} aria-controls={container.current?.id || undefined} disabled={!scroll.forward} onClick={() => move(1)} className={scrollButton}>
      <ChevronRight aria-hidden className="h-4 w-4" />
    </button>}
  </div>
}

export function revealChoice(container: HTMLElement, item: HTMLElement) {
  if (container.scrollWidth <= container.clientWidth) return
  const parent = container.getBoundingClientRect(), child = item.getBoundingClientRect()
  const inset = Math.max(0, Math.min(edgeFade + 2, (parent.width - child.width) / 2))
  if (child.left < parent.left + inset) container.scrollLeft += child.left - parent.left - inset
  else if (child.right > parent.right - inset) container.scrollLeft += child.right - parent.right + inset
}
