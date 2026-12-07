import { ChevronRight } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { EASE_OUT, SPRING_SNAPPY } from '@/lib/motion'
import { cn } from '@/lib/utils'

const CLOSE_TRANSITION = { duration: 0.2, ease: EASE_OUT } as const
const INSTANT_TRANSITION = { duration: 0.01 } as const

/** Optional fields remain mounted when folded, so folding never resets a draft. */
export function OptionalSection({ id, title, summary, hint, error, defaultOpen, onOpenChange, children }: {
  id: string
  title: string
  summary: string
  hint?: string
  error?: string
  /** Start expanded, e.g. when the section is the only content of its tab. */
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  children: ReactNode
}) {
  const reduced = useReducedMotion()
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const [domOpen, setDomOpen] = useState(Boolean(defaultOpen))
  const [height, setHeight] = useState<number | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const innerRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!domOpen || !innerRef.current) return
    setHeight(innerRef.current.offsetHeight)
  }, [domOpen])

  useEffect(() => {
    if (!domOpen || !innerRef.current) return
    const node = innerRef.current
    const observer = new ResizeObserver(() => setHeight(node.offsetHeight))
    observer.observe(node)
    return () => observer.disconnect()
  }, [domOpen])

  return <section data-slot="optional-section" className="border-t border-border py-4 first:border-t-0 first:pt-0 last:pb-0">
    <details
      id={id}
      className="group/optional"
      open={domOpen || undefined}
      onToggle={(event) => {
        const next = event.currentTarget.open
        if (next !== domOpen) {
          setDomOpen(next)
          setOpen(next)
          onOpenChange?.(next)
        }
      }}
    >
      <summary
        tabIndex={0}
        onClick={(event) => {
          event.preventDefault()
          const next = !open
          if (next) setDomOpen(true)
          setOpen(next)
          onOpenChange?.(next)
        }}
        className="-mx-1.5 flex cursor-pointer list-none items-start gap-2 rounded-lg px-1.5 py-0.5 outline-none transition-[color,background-color,border-color] duration-150 hover:bg-muted/45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 [&::-webkit-details-marker]:hidden"
      >
        <ChevronRight
          aria-hidden
          className={cn(
            'mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/80 transition-transform duration-200 ease-[cubic-bezier(0.2,0,0,1)]',
            open && 'rotate-90',
          )}
        />
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span data-slot="optional-section-title" className="text-sm font-medium">{title}</span>
          <span className="min-w-0 break-words text-xs leading-5 text-muted-foreground">{summary}</span>
        </span>
      </summary>
      <m.div
        initial={false}
        animate={{ height: open ? (height !== null ? height : defaultOpen ? 'auto' : 0) : 0, opacity: open ? 1 : 0 }}
        transition={reduced ? INSTANT_TRANSITION : open ? SPRING_SNAPPY : CLOSE_TRANSITION}
        onAnimationComplete={() => {
          if (!openRef.current) {
            setDomOpen(false)
            setHeight(null)
          }
        }}
        className="overflow-hidden"
      >
        <div ref={innerRef} className="flex min-w-0 flex-col gap-3 pt-3">
          {hint && <p className="text-xs leading-5 text-muted-foreground">{hint}</p>}
          {children}
        </div>
      </m.div>
    </details>
    {error && <p role="alert" className="mt-2 text-xs leading-5 text-destructive-ink">{error}</p>}
  </section>
}
