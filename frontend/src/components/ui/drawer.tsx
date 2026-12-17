import { X } from 'lucide-react'
import { AnimatePresence, useIsPresent, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useModalFocus } from '@/hooks/use-modal-focus'
import { DRAWER_EXIT, MODAL_EXIT, OVERLAY_ENTER, OVERLAY_EXIT, REDUCED_FADE, SPRING_DRAWER, SPRING_MODAL } from '@/lib/motion'
import { cn } from '@/lib/utils'

interface DrawerProps {
  id?: string
  // 条件挂载时省略 open，退场完成再让父组件卸载，避免动画被截断。
  open?: boolean
  onClose: () => void
  onExitComplete?: () => void
  /// 表单存在未保存修改时置 true：点遮罩、按 Esc 或点右上角 × 前会弹出放弃确认。
  dirty?: boolean
  title: string
  /// 一句话说明这个抽屉在做什么。表单字段再清楚，也不如先告诉用户"这一步是干什么的"。
  description?: string
  /// 标题前的实体标识（如渠道品牌），帮助用户在浮层里确认正在编辑的对象。
  icon?: React.ReactNode
  /// 底部固定操作区（保存/取消）。放在底部而非表单末尾，长表单滚动时按钮始终可达。
  footer?: React.ReactNode | ((requestClose: () => void) => React.ReactNode)
  busy?: boolean
  size?: 'md' | 'lg' | 'xl'
  presentation?: 'side' | 'compact' | 'standard' | 'wide'
  subject?: string
  children: React.ReactNode
}

const SIZE = { md: 'max-w-xl', lg: 'max-w-2xl', xl: 'max-w-4xl' } as const

/// 进场焦点：优先第一个可输入控件（多页签抽屉则是当前页签），而不是标题旁的关闭按钮。
const firstField = (root: HTMLElement) =>
  root.querySelector<HTMLElement>(
    'input:not([type=hidden]):not([disabled]), textarea:not([disabled]), select:not([disabled]), [role=tab][aria-selected=true]',
  )

// Keep the same focus scope and draft mounted when a dialog changes placement.
export function Drawer({
  id,
  open,
  onClose,
  onExitComplete,
  dirty = false,
  busy = false,
  title,
  description,
  icon,
  footer,
  size = 'md',
  presentation = 'side',
  subject,
  children,
}: DrawerProps) {
  const { t } = useTranslation()
  const reduced = useReducedMotion()
  const panel = useRef<HTMLElement>(null)
  const { confirm, dialog } = useConfirm()
  const [visible, setVisible] = useState(true)
  const shown = open ?? visible
  const requestClose = useCallback(() => {
    if (busy || !shown) return
    const dismiss = () => {
      if (open === undefined && !reduced) setVisible(false)
      else onClose()
    }
    if (!dirty) return dismiss()
    confirm({
      title: t('common:unsavedLeaveTitle'),
      description: t('common:unsavedLeaveDesc'),
      confirmLabel: t('common:discardChanges'),
      onConfirm: dismiss,
    })
  }, [busy, shown, open, reduced, dirty, onClose, confirm, t])
  useModalFocus(open ?? true, panel, firstField, requestClose)

  return (
    <>
      {dialog}
      {createPortal(
        <AnimatePresence onExitComplete={open === undefined ? onClose : onExitComplete}>
          {shown && (
            <DrawerLayer
              key="drawer-root"
              id={id}
              panel={panel}
              reduced={Boolean(reduced)}
              title={title}
              description={description}
              icon={icon}
              footer={typeof footer === 'function' ? footer(requestClose) : footer}
              busy={busy}
              size={size}
              presentation={presentation}
              subject={subject}
              dirty={dirty}
              onRequestClose={requestClose}
            >
              {children}
            </DrawerLayer>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  )
}

function DrawerLayer({
  id,
  panel,
  reduced,
  title,
  description,
  icon,
  footer,
  busy,
  size,
  presentation,
  subject,
  dirty,
  onRequestClose,
  children,
}: {
  id?: string
  panel: React.RefObject<HTMLElement | null>
  reduced: boolean
  title: string
  description?: string
  icon?: React.ReactNode
  footer?: React.ReactNode
  busy: boolean
  size: 'md' | 'lg' | 'xl'
  presentation: NonNullable<DrawerProps['presentation']>
  subject?: string
  dirty: boolean
  onRequestClose: () => void
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  const isPresent = useIsPresent()
  const narrow = useMediaQuery('(width < 48rem)')
  const side = presentation === 'side'
  const sheet = narrow && presentation === 'compact'
  const full = narrow && !side && !sheet
  const layer = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    const root = layer.current
    if (!viewport || !root || side || !narrow) return
    const fit = () => {
      const resized = viewport.scale === 1 && viewport.height < window.innerHeight
      root.style.height = resized ? `${viewport.height}px` : ''
      root.style.top = resized ? `${viewport.offsetTop}px` : ''
      root.toggleAttribute('data-short', viewport.scale === 1 && viewport.height < 320)
      if (resized && document.activeElement instanceof HTMLElement && root.contains(document.activeElement)) {
        document.activeElement.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
      }
    }
    fit()
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    return () => {
      viewport.removeEventListener('resize', fit)
      viewport.removeEventListener('scroll', fit)
      root.style.height = ''
      root.style.top = ''
      root.removeAttribute('data-short')
    }
  }, [side, narrow])
  const motion = reduced || full ? {
    initial: { opacity: 0 },
    animate: { opacity: 1, scale: 1, y: 0, transition: reduced ? REDUCED_FADE : OVERLAY_ENTER },
    exit: { opacity: 0, transition: reduced ? REDUCED_FADE : MODAL_EXIT },
  } : side ? {
    initial: { x: '100%' }, animate: { x: 0, transition: SPRING_DRAWER }, exit: { x: '100%', transition: DRAWER_EXIT },
  } : {
    initial: { opacity: 0, scale: narrow ? 1 : 0.98, y: sheet ? 28 : 6 },
    animate: { opacity: 1, scale: 1, y: 0, transition: SPRING_MODAL },
    exit: { opacity: 0, scale: narrow ? 1 : 0.99, y: sheet ? 20 : -4, transition: MODAL_EXIT },
  }

  return (
    <div
      ref={layer}
      aria-hidden={!isPresent || undefined}
      className={cn('fixed inset-0 z-40 flex transition-none [&>aside]:transition-none [&>aside>footer]:transition-none [&_[data-slot=drawer-body]]:transition-none', side ? 'justify-end' : sheet ? 'items-end' : 'items-center justify-center md:p-6',
        'data-short:[&>aside]:overflow-y-auto data-short:[&>aside]:overscroll-contain data-short:[&>aside]:scroll-pb-16',
        'data-short:[&_[data-slot=drawer-body]]:flex-none data-short:[&_[data-slot=drawer-body]]:overflow-visible',
        'data-short:[&>aside>footer]:sticky data-short:[&>aside>footer]:bottom-0 data-short:[&>aside>footer]:z-20 data-short:[&>aside>footer]:py-1.5')}
    >
      <m.button
        type="button"
        aria-label={t('common:close')}
        tabIndex={-1}
        disabled={busy || !isPresent}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, transition: reduced ? REDUCED_FADE : OVERLAY_ENTER }}
        exit={{ opacity: 0, transition: reduced ? REDUCED_FADE : OVERLAY_EXIT }}
        className="absolute inset-0 bg-scrim backdrop-blur-[2px]"
        onClick={onRequestClose}
      />
      <m.aside
        id={id}
        ref={panel}
        inert={!isPresent || undefined}
        role={isPresent ? 'dialog' : undefined}
        aria-modal={isPresent ? 'true' : undefined}
        aria-label={subject ? `${title} · ${subject}` : title}
        data-presentation={presentation}
        data-placement={side ? 'right' : sheet ? 'bottom' : full ? 'fullscreen' : 'center'}
        {...motion}
        className={cn(
          'relative z-10 flex min-h-0 w-full flex-col bg-card',
          side ? cn('h-dvh border-l border-border shadow-drawer', SIZE[size]) : 'max-h-full overflow-hidden border-border shadow-popover',
          full && 'h-full',
          sheet && 'max-h-[calc(100%-0.75rem)] rounded-t-2xl border-t',
          !side && !narrow && 'rounded-2xl border',
          !narrow && presentation === 'compact' && SIZE[size],
          !narrow && presentation === 'standard' && 'max-w-[44rem]',
          !narrow && presentation === 'wide' && 'max-w-[65rem]',
        )}
      >
        <header className={cn('flex shrink-0 items-start justify-between gap-3 bg-card px-4 py-4 sm:px-6',
          presentation !== 'compact' && 'border-b border-border/85', !side && 'max-md:py-3')}>
          <div className="flex min-w-0 flex-1 items-start gap-3">
            {icon}
            <div className="flex min-w-0 flex-col gap-1 pt-0.5">
              <h2 className="line-clamp-2 text-[17px] leading-6 font-semibold tracking-[-0.015em] [overflow-wrap:anywhere]" title={title}>
                {title}
                {dirty && <span className="ml-2 inline-block size-2 rounded-full bg-warning align-middle" title={t('common:unsavedLeaveTitle')}><span className="sr-only">{t('common:unsavedLeaveTitle')}</span></span>}
              </h2>
              {subject && <p className="line-clamp-2 text-[13px] text-muted-foreground [overflow-wrap:anywhere]" title={subject}>{subject}</p>}
              {description !== undefined && (
                <p className="text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{description}</p>
              )}
            </div>
          </div>
          <Button disabled={busy} size="icon" variant="ghost" className="-mt-1 -mr-2 size-11 shrink-0 text-muted-foreground hover:text-foreground md:size-10" aria-label={t('common:close')} onClick={onRequestClose}>
            <X aria-hidden className="h-4 w-4" />
          </Button>
        </header>

        <div data-slot="drawer-body" inert={busy} aria-busy={busy || undefined} className={cn(
          'min-h-0 overflow-y-auto overscroll-contain px-4 py-5 [scrollbar-gutter:stable] sm:px-6',
          side || full ? 'flex-1' : 'flex-auto',
          presentation === 'compact' && 'pt-1',
          !side && 'max-md:[&_input:not([type=checkbox]):not([type=radio]):not([type=hidden])]:min-h-11 max-md:[&_select]:min-h-11',
        )}>{children}</div>

        {footer !== undefined && (
          <footer className={cn('flex shrink-0 flex-wrap items-center justify-end border-t border-border/85 bg-card px-4 pt-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:px-6 [&>button]:min-h-11 sm:[&>button]:min-h-9',
            side ? 'gap-3 shadow-[0_-4px_16px_-12px_var(--muted-fg)] max-sm:[&>button]:flex-1'
              : 'gap-2 max-md:[&>button]:min-h-11 max-sm:[&>button:not([data-expand])]:flex-1 max-sm:[&>button:not([data-expand])]:px-2 max-sm:[&>button]:text-[13px]')}>
            {footer}
          </footer>
        )}
      </m.aside>
    </div>
  )
}

/// 抽屉内的字段分区：把十几个字段按语义切成"基本/调度/计费行为/可见性"这类段落。
/// 一长条无分隔的表单，用户无法判断哪些字段该一起考虑。
export function FieldGroup({
  title,
  hint,
  className,
  children,
}: {
  title: string
  hint?: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <section data-slot="field-group" className={cn('flex min-w-0 flex-col gap-2.5 border-t border-border py-4 first:border-t-0 first:pt-0 last:pb-0', className)}>
      <div className="flex flex-col gap-0.5">
        <h3 data-slot="field-group-title" className="text-sm leading-5 font-semibold text-foreground">
          {title}
        </h3>
        {hint !== undefined && <p className="text-xs leading-5 text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  )
}
