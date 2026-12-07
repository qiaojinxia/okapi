import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useModalFocus } from '@/hooks/use-modal-focus'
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
  const { t } = useTranslation()
  const panel = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  })
  useModalFocus(open, panel, initialFocus, () => closeRef.current())
  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        aria-label={t('common:close')}
        className="absolute inset-0 bg-scrim backdrop-blur-[2px] animate-fade-in"
        onClick={onClose}
      />
      <div
        ref={panel}
        role={role}
        aria-modal="true"
        aria-label={ariaLabel}
        data-slot={dataSlot}
        className={cn(
          'relative z-10 flex max-h-[min(36rem,calc(100dvh-2rem))] w-full max-w-lg flex-col rounded-xl border border-border/90 bg-card shadow-popover animate-zoom-in',
          className,
        )}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}
