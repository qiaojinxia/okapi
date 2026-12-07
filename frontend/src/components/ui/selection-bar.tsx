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
  children: React.ReactNode
  className?: string
}

/// 批量操作条：选中若干行后从底部浮起，承载"对这 N 条做什么"。
///
/// 此前批量按钮塞在顶部工具栏右侧：勾选发生在表格中下部，动作却在屏幕顶上，
/// 勾到第 20 行时按钮早滚出视野。浮条固定在视口底部，勾到哪都够得着；
/// 无选中时平滑退场，不存在"这是对全部还是对选中生效"的歧义。
export function SelectionBar({ count, onClear, children, className }: SelectionBarProps) {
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
  children,
}: {
  displayCount: number
  reduced: boolean
  className?: string
  onClear: () => void
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  const isPresent = useIsPresent()

  return (
    <div aria-hidden={!isPresent || undefined} className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4">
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
        <span className="rounded-md bg-primary-soft px-2.5 py-1 text-xs font-semibold text-primary-ink ring-1 ring-inset ring-primary-soft-border tabular-nums">
          {t('common:selectedCount', { n: displayCount })}
        </span>
        <span className="mx-1 hidden h-5 w-px bg-border sm:block" aria-hidden />
        {children}
        <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={t('common:clearSelection')} onClick={onClear}>
          <X aria-hidden className="h-4 w-4" />
        </Button>
      </m.div>
    </div>
  )
}
