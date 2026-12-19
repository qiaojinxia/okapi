import { ChevronRight } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { EASE_OUT, SPRING_SNAPPY } from '@/lib/motion'
import { cn } from '@/lib/utils'

const CLOSE_TRANSITION = { duration: 0.2, ease: EASE_OUT } as const
const INSTANT_TRANSITION = { duration: 0.01 } as const

interface OptionalSectionProps {
  id: string
  title: ReactNode
  summary: string
  hint?: string
  error?: string
  dirtyLabel?: string
  hideSummaryWhenOpen?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  children: ReactNode
}

export function OptionalSection({ id, title, summary, hint, error, dirtyLabel, hideSummaryWhenOpen, defaultOpen, onOpenChange, children }: OptionalSectionProps) {
  const reduced = useReducedMotion()
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const [domOpen, setDomOpen] = useState(Boolean(defaultOpen))
  const [settled, setSettled] = useState(Boolean(defaultOpen))
  const [measured, setMeasured] = useState(0)
  const openRef = useRef(open)
  openRef.current = open
  const innerRef = useRef<HTMLDivElement>(null)

  const setExpanded = (next: boolean) => {
    if (next === open) return
    if (next) {
      setDomOpen(true)
      setSettled(false)
    } else {
      if (innerRef.current) setMeasured(innerRef.current.offsetHeight)
      setSettled(false)
    }
    setOpen(next)
    onOpenChange?.(next)
  }

  useLayoutEffect(() => {
    if (open && domOpen && !settled && innerRef.current) {
      setMeasured(innerRef.current.offsetHeight)
    }
  }, [open, domOpen, settled])

  return <section data-slot="optional-section" className="min-w-0 border-t border-border first:border-t-0">
    <details
      id={id}
      className="group/optional"
      open={domOpen || undefined}
      onToggle={(event) => {
        const next = event.currentTarget.open
        if (next !== domOpen) {
          setDomOpen(next)
          setOpen(next)
          setSettled(next)
          onOpenChange?.(next)
        }
      }}
    >
      <summary
        tabIndex={0}
        onClick={(event) => {
          event.preventDefault()
          setExpanded(!open)
        }}
        aria-expanded={open}
        className="disclosure-trigger disclosure-with-icon flex w-full"
      >
        <ChevronRight aria-hidden className={cn('absolute start-1.5 size-4 shrink-0 text-muted-foreground transition-[rotate,color] duration-200 ease-out motion-reduce:transition-none', open && 'rotate-90 text-primary-ink')} />
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-4 gap-y-0.5">
          <span data-slot="optional-section-title" className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{title}</span>
          {summary && summary !== error && !(hideSummaryWhenOpen && open) && <span data-slot="optional-summary" className="min-w-0 text-xs leading-5 text-balance text-muted-foreground tabular-nums [overflow-wrap:anywhere] md:text-[13px]">{summary}</span>}
        </span>
        {dirtyLabel && !error && <span className="shrink-0 text-xs font-medium text-warning-ink">{dirtyLabel}</span>}
      </summary>
      <m.div
        initial={false}
        inert={!open || undefined}
        animate={{ height: open ? (settled ? 'auto' : measured) : 0, opacity: open ? 1 : 0 }}
        transition={reduced ? INSTANT_TRANSITION : open ? SPRING_SNAPPY : CLOSE_TRANSITION}
        onAnimationComplete={() => {
          if (openRef.current) {
            setSettled(true)
            const section = innerRef.current?.closest('details')
            const workspace = section?.closest<HTMLElement>('[data-slot$="-workspace"]')
            const viewport = workspace?.parentElement
            const footer = workspace?.querySelector('footer')
            if (section && footer && viewport && section.firstElementChild === document.activeElement) {
              const { top, bottom } = section.getBoundingClientRect()
              const tabs = workspace?.querySelector<HTMLElement>('[data-slot="workspace-section-tabs"]')
              const visibleTop = Math.max(viewport.getBoundingClientRect().top, tabs?.getBoundingClientRect().bottom ?? 0)
              const shift = Math.min(top - visibleTop - 8, bottom - footer.getBoundingClientRect().top + 8)
              if (shift > 0) viewport.scrollBy({ top: shift, behavior: reduced ? 'instant' : 'smooth' })
            }
          } else {
            setDomOpen(false)
            setSettled(false)
          }
        }}
        className={cn(settled && open ? 'overflow-visible' : 'overflow-hidden', !open && 'pointer-events-none')}
      >
        <div ref={innerRef} className="flex min-w-0 flex-col gap-3 pt-1 pb-4 [overflow-wrap:anywhere] sm:pl-[1.875rem]">
          {hint && <p className="text-xs leading-5 text-muted-foreground">{hint}</p>}
          {children}
        </div>
      </m.div>
    </details>
    {error && <p role="alert" className="pb-2 pl-7 text-xs leading-5 text-destructive-ink [overflow-wrap:anywhere]">{error}</p>}
  </section>
}
