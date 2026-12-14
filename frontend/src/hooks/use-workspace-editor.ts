import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useConfirm } from '@/components/ui/confirm'

export function useWorkspaceEditor<T>() {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const [editor, setEditor] = useState<{ item: T; quick: boolean; key: number } | null>(null)
  const [visible, setVisible] = useState(false)
  const [dirty, setDirty] = useState(false)
  const opener = useRef<HTMLElement | null>(null)
  const next = useRef(0)
  const discard = (action: () => void) => {
    if (!dirty) return action()
    confirm({
      title: t('common:unsavedLeaveTitle'),
      description: t('common:unsavedLeaveDesc'),
      confirmLabel: t('common:discardChanges'),
      onConfirm: action,
    })
  }
  const start = (item: T, quick: boolean) => {
    const source = document.activeElement
    discard(() => {
      opener.current = source instanceof HTMLElement ? source : null
      setDirty(false)
      setVisible(!quick)
      setEditor({ item, quick, key: ++next.current })
    })
  }
  const expand = () => {
    setEditor(current => current && { ...current, quick: false })
    setVisible(true)
  }
  const finish = useCallback(() => {
    if (editor?.key !== next.current) return
    setEditor(null)
    setDirty(false)
    setVisible(false)
    const source = opener.current
    requestAnimationFrame(() => {
      if (editor.key === next.current && source?.isConnected) source.focus({ preventScroll: true })
    })
  }, [editor])
  return { editor, visible, setVisible, dirty, setDirty, start, expand, finish, discard, dialog }
}
