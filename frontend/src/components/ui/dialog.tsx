import { AnimatePresence, useIsPresent, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useModalFocus } from '@/hooks/use-modal-focus'
import { MODAL_EXIT, OVERLAY_ENTER, OVERLAY_EXIT, REDUCED_FADE, SPRING_MODAL } from '@/lib/motion'
import { cn } from '@/lib/utils'

export interface ModalDialogProps {
  open: boolean
  onClose: () => void
  ariaLabel: string
  role?: 'dialog' | 'alertdialog'
  dataSlot?: string
  initialFocus?: (root: HTMLElement) => HTMLElement | null
  className?: string
  children: React.ReactNode
}

/// 居中模态对话框原语：统一 Portal、遮罩（`bg-scrim`）、Esc/遮罩关闭与焦点回退。
///
/// 用于阅读类或轻量居中弹层（如公告弹窗）；表单编辑用 `<Drawer>`，破坏性确认用 `<ConfirmDialog>`。
export function ModalDialog({
  open,
  onClose,
  ariaLabel,
  role = 'dialog',
  dataSlot,
  initialFocus,
  className,
  children,
}: ModalDialogProps) {
  const reduced = useReducedMotion()
  const panel = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  })
  useModalFocus(open, panel, initialFocus, () => closeRef.current())
  return createPortal(
    <AnimatePresence>
      {open && (
        <ModalLayer
          key="modal-root"
          panel={panel}
          reduced={Boolean(reduced)}
          ariaLabel={ariaLabel}
          role={role}
          dataSlot={dataSlot}
          className={className}
          onClose={onClose}
        >
          {children}
        </ModalLayer>
      )}
    </AnimatePresence>,
    document.body,
  )
}

function ModalLayer({
  panel,
  reduced,
  ariaLabel,
  role,
  dataSlot,
  className,
  onClose,
  children,
}: {
  panel: React.RefObject<HTMLDivElement | null>
  reduced: boolean
  ariaLabel: string
  role: 'dialog' | 'alertdialog'
  dataSlot?: string
  className?: string
  onClose: () => void
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  const isPresent = useIsPresent()

  return (
    <div
      aria-hidden={!isPresent || undefined}
      // 退场动画期间整层不可聚焦：只设 aria-hidden 时 Tab 仍能落到即将消失的按钮上（同 drawer）
      inert={!isPresent || undefined}
      className={cn(
        'fixed inset-0 z-50 flex items-center justify-center p-4',
        !isPresent && 'pointer-events-none',
      )}
    >
      <m.button
        type="button"
        aria-label={t('common:close')}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, transition: reduced ? REDUCED_FADE : OVERLAY_ENTER }}
        exit={{ opacity: 0, transition: reduced ? REDUCED_FADE : OVERLAY_EXIT }}
        className="absolute inset-0 bg-scrim backdrop-blur-[2px]"
        onClick={onClose}
      />
      <m.div
        ref={panel}
        role={isPresent ? role : undefined}
        aria-modal={isPresent ? 'true' : undefined}
        aria-label={ariaLabel}
        data-slot={dataSlot}
        initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.98, y: 6 }}
        animate={reduced ? { opacity: 1, transition: REDUCED_FADE } : { opacity: 1, scale: 1, y: 0, transition: SPRING_MODAL }}
        exit={reduced ? { opacity: 0, transition: REDUCED_FADE } : { opacity: 0, scale: 0.99, y: -4, transition: MODAL_EXIT }}
        className={cn(
          'relative z-10 flex max-h-[min(36rem,calc(100dvh-2rem))] w-full max-w-lg flex-col overscroll-contain rounded-xl border border-border/90 bg-popover text-popover-foreground shadow-popover',
          className,
        )}
      >
        {children}
      </m.div>
    </div>
  )
}
