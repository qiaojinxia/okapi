import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/segmented'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { OAuthCookieAuthCard, OAuthLoginCard } from './OAuthLoginCard'
import { useAccountCapabilities } from './account-controls/api'
import type { ChannelKeyRow } from './types'

interface Props {
  channelId: number
  provider: string
  row: ChannelKeyRow
  refreshEnabled: boolean
  /** Hide the inline reauthorization when the surrounding form already offers it. */
  reauthorize?: boolean
  onDone: () => void
}

export function OAuthKeyHealth({ channelId, provider, row, refreshEnabled, reauthorize = true, onDone }: Props) {
  const { t, i18n } = useTranslation()
  const { capabilities } = useAccountCapabilities(provider)
  const [reauthorizing, setReauthorizing] = useState(false)
  const [reauthMethod, setReauthMethod] = useState<'login' | 'cookie'>('login')
  const refresh = useMutation({
    mutationFn: () => apiFetch(`/admin/channels/${channelId}/keys/${row.id}/oauth/refresh`, { method: 'POST' }),
    onSuccess: () => { toast.success(t('admin:oauthRefreshed')); onDone() },
    onError: (error) => { toast.error(describeError(error)); onDone() },
  })
  const date = (seconds: number) => new Intl.DateTimeFormat(i18n.language, {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(seconds * 1000))
  const health = row.oauth_refresh
  const supportsLogin = Boolean(capabilities?.authorization)
  const supportsCookie = Boolean(capabilities?.session_auth)
  const activeMethod = supportsLogin && supportsCookie ? reauthMethod : supportsCookie ? 'cookie' : 'login'
  return (
    <div className="flex w-full flex-col gap-2 border-t border-border pt-2 text-xs">
      {row.credential_expires_at !== undefined && (
        <span className="text-muted-foreground">{t('admin:oauthExpires', { at: date(row.credential_expires_at) })}</span>
      )}
      {row.oauth_refreshable === false && <span className="text-muted-foreground">{t('admin:oauthTokenOnly')}</span>}
      {row.status === 6 && <span className="text-destructive-ink">{t('admin:oauthReauthRequired')}</span>}
      {health?.last_success_at && <span className="text-muted-foreground">{t('admin:oauthRefreshSuccess', { at: date(health.last_success_at) })}</span>}
      {health?.error_code && <span className="text-destructive-ink">{t('admin:oauthRefreshFailed', { code: health.error_code })}</span>}
      {row.status !== 6 && health?.next_retry_at && <span className="text-muted-foreground">{t('admin:oauthRefreshRetry', { at: date(health.next_retry_at) })}</span>}
      <div className="flex gap-2">
        {capabilities?.refresh && refreshEnabled && row.status <= 3 && row.oauth_refreshable !== false && <Button size="sm" variant="outline" disabled={refresh.isPending} onClick={() => refresh.mutate()}>{t('admin:oauthRefreshNow')}</Button>}
        {reauthorize && (supportsLogin || supportsCookie) && <Button size="sm" variant="outline" onClick={() => setReauthorizing(!reauthorizing)}>{reauthorizing ? t('common:cancel') : t('admin:oauthReauthorize')}</Button>}
      </div>
      {reauthorizing && (
        <div className="flex flex-col gap-3 pt-1">
          {supportsLogin && supportsCookie && (
            <Segmented<'login' | 'cookie'>
              size="sm"
              ariaLabel={t('admin:oauthInputMethod')}
              value={reauthMethod}
              onChange={setReauthMethod}
              options={[
                { value: 'login', label: t('admin:oauthBrowserLogin') },
                { value: 'cookie', label: t('admin:oauthCookieAuth') },
              ]}
            />
          )}
          {activeMethod === 'cookie' ? (
            <OAuthCookieAuthCard
              provider={provider}
              channelId={channelId}
              channelKeyId={row.id}
              onDone={() => { setReauthorizing(false); onDone() }}
            />
          ) : (
            <OAuthLoginCard
              provider={provider}
              name=""
              models={[]}
              channelId={channelId}
              channelKeyId={row.id}
              onDone={() => { setReauthorizing(false); onDone() }}
            />
          )}
        </div>
      )}
    </div>
  )
}
