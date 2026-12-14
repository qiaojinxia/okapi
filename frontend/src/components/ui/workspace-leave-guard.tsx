import { useBlocker } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { ConfirmDialog } from '@/components/ui/confirm'

export function WorkspaceLeaveGuard({ dirty }: { dirty: boolean }) {
  const { t } = useTranslation()
  const block = useBlocker({
    disabled: !dirty,
    withResolver: true,
    shouldBlockFn: ({ current, next }) => current.routeId !== next.routeId,
  })
  return <ConfirmDialog
    req={block.status === 'blocked' ? {
      title: t('common:unsavedLeaveTitle'),
      description: t('common:unsavedLeaveDesc'),
      confirmLabel: t('common:discardChanges'),
      onConfirm: block.proceed,
    } : null}
    onClose={() => block.reset?.()}
  />
}
