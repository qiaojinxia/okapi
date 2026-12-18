import { X } from 'lucide-react'
import { AnimatePresence, useIsPresent, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { POPOVER_EXIT, REDUCED_FADE, SPRING_SNAPPY } from '@/lib/motion'
import { cn } from '@/lib/utils'

interface SelectionBarProps {
  count: number
  onClear: () => void
  onReview?: () => void
  children: React.ReactNode
  className?: string
}

// 桌面表格独立滚动，操作条在分页下方占位；手机整页滚动，操作条吸底。
export function SelectionBar({ count, onClear, onReview, children, className }: SelectionBarProps) {
  const reduced = useReducedMotion()
  const lastCount = useRef(count)
  if (count > 0) lastCount.current = count
  const displayCount = count > 0 ? count : lastCount.current

  return (
    <AnimatePresence>
      {count > 0 && (
        <SelectionBarLayer
          key="selection-bar"
          displayCount={displayCount}
          reduced={Boolean(reduced)}
          className={className}
          onClear={onClear}
          onReview={onReview}
        >
          {children}
        </SelectionBarLayer>
      )}
    </AnimatePresence>
  )
}

function SelectionBarLayer({
  displayCount,
  reduced,
  className,
  onClear,
  onReview,
  children,
}: {
  displayCount: number
  reduced: boolean
  className?: string
  onClear: () => void
  onReview?: () => void
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  const isPresent = useIsPresent()

  return (
    <div
      aria-hidden={!isPresent || undefined}
      inert={!isPresent || undefined}
      className="pointer-events-none flex justify-center max-md:sticky max-md:bottom-2 max-md:z-40 md:px-4"
    >
      <m.div
        role={isPresent ? 'toolbar' : undefined}
        aria-label={t('common:selectedCount', { n: displayCount })}
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.97 }}
        animate={reduced ? { opacity: 1, transition: REDUCED_FADE } : { opacity: 1, y: 0, scale: 1, transition: SPRING_SNAPPY }}
        exit={reduced ? { opacity: 0, transition: REDUCED_FADE } : { opacity: 0, y: 10, scale: 0.98, transition: POPOVER_EXIT }}
        className={cn(
          'flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-border/90 bg-popover px-3 py-2 shadow-popover ring-1 ring-primary-soft-border',
          isPresent ? 'pointer-events-auto' : 'pointer-events-none',
          className,
        )}
      >
        {onReview ? (
          <button type="button" aria-haspopup="dialog" onClick={onReview} className="min-h-8 rounded-md bg-primary-soft px-2.5 text-xs font-semibold text-primary-ink tabular-nums underline decoration-dotted underline-offset-4 ring-1 ring-inset ring-primary-soft-border hover:decoration-solid focus-visible:outline-2 focus-visible:outline-ring">
            {t('common:selectedCount', { n: displayCount })}
          </button>
        ) : <span className="rounded-md bg-primary-soft px-2.5 py-1 text-xs font-semibold text-primary-ink ring-1 ring-inset ring-primary-soft-border tabular-nums">
          {t('common:selectedCount', { n: displayCount })}
        </span>}
        <span className="mx-1 hidden h-5 w-px bg-border sm:block" aria-hidden />
        {children}
        <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={t('common:clearSelection')} onClick={onClear}>
          <X aria-hidden className="h-4 w-4" />
        </Button>
      </m.div>
    </div>
  )
}
