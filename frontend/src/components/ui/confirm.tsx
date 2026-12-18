import { AlertTriangle } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

interface ConfirmRequest {
  title: string
  description?: React.ReactNode
  disabled?: boolean
  requireText?: string
  confirmLabel?: string
  tone?: 'destructive' | 'default'
  onConfirm: () => void
}

export function useConfirm() {
  const [req, setReq] = useState<ConfirmRequest | null>(null)
  const confirm = useCallback((r: ConfirmRequest) => setReq(r), [])
  const dialog = <ConfirmDialog req={req} onClose={() => setReq(null)} />
  return { confirm, dialog }
}

const firstControl = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-initial-focus]')

export function ConfirmDialog({ req, onClose }: { req: ConfirmRequest | null; onClose: () => void }) {
  const { t } = useTranslation()
  const [typed, setTyped] = useState('')
  const needText = Boolean(req?.requireText)
  const ready = req !== null && !req.disabled && (!needText || typed.trim() === req.requireText)
  const destructive = req?.tone !== 'default'
  const close = () => {
    setTyped('')
    onClose()
  }
  const submit = () => {
    if (!ready) return
    req.onConfirm()
    close()
  }
  return (
    <ModalDialog open={req !== null} role="alertdialog" ariaLabel={req?.title ?? ''} onClose={close}
      dataSlot="confirm-dialog" initialFocus={firstControl} className="max-w-md overflow-hidden">
      {req && <>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere] sm:p-5">
          <div className="flex items-start gap-3">
            <span className={destructive
              ? 'grid size-9 shrink-0 place-items-center rounded-xl bg-destructive-soft text-destructive-ink ring-1 ring-inset ring-destructive-soft-border'
              : 'grid size-9 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary-soft-border'}>
              <AlertTriangle aria-hidden className="size-4" />
            </span>
            <div className="flex min-w-0 flex-col gap-1 pt-0.5">
              <h2 className="text-sm font-semibold">{req.title}</h2>
              {req.description && <div className="text-xs leading-5 text-muted-foreground">{req.description}</div>}
            </div>
          </div>
          {needText && <div className="flex flex-col gap-1.5">
            <label htmlFor="confirm-text" className="text-xs text-muted-foreground">
              {t('common:confirmTypeHint', { text: req.requireText })}
            </label>
            <Input id="confirm-text" data-initial-focus="" autoComplete="off" value={typed}
              className="font-mono text-base max-md:h-11 md:text-xs" onChange={e => setTyped(e.target.value)}
              onKeyDown={e => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.repeat) return
                e.preventDefault()
                submit()
              }} />
          </div>}
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border/65 bg-muted/25 px-4 py-3 sm:px-5 [&>button]:h-auto [&>button]:min-h-11 [&>button]:max-w-full [&>button]:whitespace-normal [&>button]:py-2 md:[&>button]:min-h-9">
          <Button variant="ghost" size="sm" data-initial-focus={destructive && !needText ? '' : undefined} onClick={close}>
            {t('common:cancel')}
          </Button>
          <Button data-confirm data-initial-focus={!destructive && !needText ? '' : undefined}
            variant={destructive ? 'destructive' : 'default'} size="sm" disabled={!ready} onClick={submit}>
            {req.confirmLabel ?? t('common:delete')}
          </Button>
        </div>
      </>}
    </ModalDialog>
  )
}
