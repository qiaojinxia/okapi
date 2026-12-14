import { AlertTriangle } from 'lucide-react'
import { AnimatePresence, useIsPresent, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { isTopModal, useModalFocus } from '@/hooks/use-modal-focus'
import { MODAL_EXIT, OVERLAY_ENTER, OVERLAY_EXIT, REDUCED_FADE, SPRING_MODAL } from '@/lib/motion'
import { cn } from '@/lib/utils'

interface ConfirmRequest {
  /// 标题（已本地化的文案）。
  title: string
  /// 补充说明：讲清后果，而不是只问"确定吗"。
  description?: string
  /// 高危操作要求手输该串才放行（如渠道名/模型名），防手滑点穿。
  requireText?: string
  confirmLabel?: string
  /// 非破坏性确认（如"重投"）用主色按钮；缺省按删除处理。
  tone?: 'destructive' | 'default'
  onConfirm: () => void
}

/// 危险操作二次确认。
///
/// 为什么需要：删除渠道/模型/角色都是不可逆或影响面很大的动作，此前点即执行——
/// 列表里相邻两行的删除按钮只差几十像素，误点没有任何挽回机会。
///
/// 用 hook + 单实例弹层而非每处自己写 state：调用方只关心"确认后做什么"。
export function useConfirm() {
  const [req, setReq] = useState<ConfirmRequest | null>(null)
  const confirm = useCallback((r: ConfirmRequest) => setReq(r), [])
  const dialog = <ConfirmDialog req={req} onClose={() => setReq(null)} />
  return { confirm, dialog }
}

/// 进场焦点：要手输名称时给输入框；破坏性操作优先聚焦「取消」防回车误删；常规确认聚焦主按钮。
const firstControl = (root: HTMLElement) =>
  root.querySelector<HTMLElement>('input:not([disabled])') ??
  root.querySelector<HTMLElement>('button:not([disabled])[data-initial-focus]') ??
  root.querySelector<HTMLElement>('button:not([disabled])[data-confirm]')

export function ConfirmDialog({ req, onClose }: { req: ConfirmRequest | null; onClose: () => void }) {
  const reduced = useReducedMotion()
  const [typed, setTyped] = useState('')
  const panel = useRef<HTMLDivElement>(null)
  // 确认框常开在抽屉之上：焦点必须关在这一层里，否则 Tab 会走回底下那张表单

  const needText = req !== null && req.requireText !== undefined && req.requireText !== ''
  const ready = req !== null && (!needText || typed.trim() === req.requireText)

  const close = useCallback(() => {
    setTyped('')
    onClose()
  }, [onClose])

  useModalFocus(req !== null, panel, firstControl, close)

  // Esc 取消；需手输名称时在输入框里回车即确认（无需手输时确认按钮自带焦点，
  // 原生回车触发点击，这里不再重复处理以免执行两次）
  useEffect(() => {
    if (req === null) return undefined
    const onKey = (e: KeyboardEvent) => {
      if (!isTopModal(panel) || e.isComposing) return
      if (e.key === 'Enter' && needText && ready && e.target instanceof HTMLInputElement && panel.current?.contains(e.target)) {
        e.preventDefault()
        req.onConfirm()
        close()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [req, needText, ready, close])

  const destructive = (req?.tone ?? 'destructive') === 'destructive'

  return createPortal(
    <AnimatePresence>
      {req !== null && (
        <ConfirmLayer
          key="confirm-root"
          req={req}
          panel={panel}
          reduced={Boolean(reduced)}
          destructive={destructive}
          needText={needText}
          ready={ready}
          typed={typed}
          onTyped={setTyped}
          onClose={close}
        />
      )}
    </AnimatePresence>,
    document.body,
  )
}

function ConfirmLayer({
  req,
  panel,
  reduced,
  destructive,
  needText,
  ready,
  typed,
  onTyped,
  onClose,
}: {
  req: ConfirmRequest
  panel: React.RefObject<HTMLDivElement | null>
  reduced: boolean
  destructive: boolean
  needText: boolean
  ready: boolean
  typed: string
  onTyped: (value: string) => void
  onClose: () => void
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
        aria-label={t('common:cancel')}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, transition: reduced ? REDUCED_FADE : OVERLAY_ENTER }}
        exit={{ opacity: 0, transition: reduced ? REDUCED_FADE : OVERLAY_EXIT }}
        className="absolute inset-0 bg-scrim backdrop-blur-[2px]"
        onClick={onClose}
      />
      <m.div
        ref={panel}
        role={isPresent ? 'alertdialog' : undefined}
        aria-modal={isPresent ? 'true' : undefined}
        aria-label={req.title}
        initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.98, y: 6 }}
        animate={reduced ? { opacity: 1, transition: REDUCED_FADE } : { opacity: 1, scale: 1, y: 0, transition: SPRING_MODAL }}
        exit={reduced ? { opacity: 0, transition: REDUCED_FADE } : { opacity: 0, scale: 0.99, y: -4, transition: MODAL_EXIT }}
        className="relative z-10 flex w-full max-w-md flex-col gap-4 overflow-hidden overscroll-contain rounded-xl border border-border/90 bg-popover p-5 text-popover-foreground shadow-popover"
      >
        <div className="flex items-start gap-3">
          <span
            className={
              destructive
                ? 'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-destructive-soft text-destructive-ink ring-1 ring-inset ring-destructive-soft-border'
                : 'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary-soft-border'
            }
          >
            <AlertTriangle aria-hidden className="h-4 w-4" />
          </span>
          <div className="flex min-w-0 flex-col gap-1 pt-0.5">
            <h2 className="text-sm font-semibold break-words">{req.title}</h2>
            {req.description !== undefined && (
              <p className="text-xs leading-5 text-muted-foreground">{req.description}</p>
            )}
          </div>
        </div>

        {needText && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="confirm-text" className="text-xs text-muted-foreground">
              {t('common:confirmTypeHint', { text: req.requireText })}
            </label>
            <Input
              id="confirm-text"
              value={typed}
              autoFocus
              autoComplete="off"
              className="font-mono text-base md:text-xs"
              onChange={(e) => onTyped(e.target.value)}
            />
          </div>
        )}

        <div className="-mx-5 -mb-5 mt-1 flex justify-end gap-2 border-t border-border/65 bg-muted/25 px-5 py-3.5">
          <Button
            variant="ghost"
            size="sm"
            data-initial-focus={destructive && !needText ? '' : undefined}
            autoFocus={destructive && !needText}
            onClick={onClose}
          >
            {t('common:cancel')}
          </Button>
          <Button
            data-confirm
            data-initial-focus={!destructive && !needText ? '' : undefined}
            variant={destructive ? 'destructive' : 'default'}
            size="sm"
            disabled={!ready}
            autoFocus={!destructive && !needText}
            onClick={() => {
              req.onConfirm()
              onClose()
            }}
          >
            {req.confirmLabel ?? t('common:delete')}
          </Button>
        </div>
      </m.div>
    </div>
  )
}
