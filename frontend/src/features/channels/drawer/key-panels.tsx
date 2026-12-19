import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/channels/types'
import { FieldGroup } from '@/components/ui/drawer'
import { KeyParamRow } from '@/features/channels/KeyParamRow'
import { OAuthKeyHealth } from '@/features/channels/oauth-key-health'

/// 每把 key 的并发与权重属于调度；凭证状态（到期、刷新、重新授权）由 `CredentialStatus` 放在接入信息。
export interface KeyDraft {
  id: number
  issue?: 'weight' | 'concurrency'
}

export function KeySchedule({ channel, onDone, onDirtyChange, defaultOpen }: {
  channel: ChannelRow
  defaultOpen: boolean
  onDone: () => void
  onDirtyChange?: (drafts: KeyDraft[]) => void
}) {
  const { t } = useTranslation()
  const keys = channel.keys ?? []
  const [changed, setChanged] = useState<KeyDraft[]>([])
  const change = useCallback((id: number, dirty: boolean, issue?: KeyDraft['issue']) => {
    setChanged(previous => {
      const current = previous.find(item => item.id === id)
      if (Boolean(current) === dirty && (!dirty || current?.issue === issue)) return previous
      const next = previous.filter(item => item.id !== id)
      if (dirty) next.push({ id, issue })
      return next
    })
  }, [])
  useEffect(() => {
    onDirtyChange?.(changed.filter(item => channel.keys.some(k => k.id === item.id)))
  }, [changed, channel.keys, onDirtyChange])
  const refreshEnabled = channel.settings?.account_control?.refresh_mode !== 'external'
  const rows = keys.map((k) => (
    <KeyParamRow key={k.id} channelId={channel.id} provider={channel.provider} row={k} defaultOpen={defaultOpen}
      showIdentity={keys.length > 1} showCredential={false} refreshEnabled={refreshEnabled} onDone={onDone} onDirtyChange={change} />
  ))
  if (keys.length <= 1) return <>{rows}</>
  return (
    <FieldGroup title={t('admin:channelKeys')} hint={t('admin:channelKeysHint')}>
      <div>{rows}</div>
    </FieldGroup>
  )
}

/// 订阅凭证的当前状态与它的操作，和上方的凭证输入同属「接入」。
export function CredentialStatus({ channel, onDone }: { channel: ChannelRow; onDone: () => void }) {
  const keys = (channel.keys ?? []).filter((k) => k.credential_kind === 1)
  const refreshEnabled = channel.settings?.account_control?.refresh_mode !== 'external'
  if (keys.length === 0) return null
  return (
    <div data-slot="channel-credential-status" className="flex flex-col gap-3">
      {keys.map((k) => (
        <div key={k.id} className="flex flex-col gap-1">
          {keys.length > 1 && <span className="text-xs font-medium">#{k.id}</span>}
          <OAuthKeyHealth channelId={channel.id} provider={channel.provider} row={k}
            refreshEnabled={refreshEnabled} onDone={onDone} />
        </div>
      ))}
    </div>
  )
}
