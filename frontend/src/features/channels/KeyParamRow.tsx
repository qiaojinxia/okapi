import { useMutation } from '@tanstack/react-query'
import { Clock3, RotateCcw, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelKeyRow } from '@/features/channels/types'
import { parseLimit } from './account-controls/policy'
import { OAuthKeyHealth } from './oauth-key-health'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input, Label } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { dateTimeFormat } from '@/lib/intl-cache'
import { cn } from '@/lib/utils'

interface KeyRecoveryProps {
  row: ChannelKeyRow
  channelId: number
  showIdentity?: boolean
  onDone: () => void
}

export function KeyRecovery({ row, channelId, showIdentity, onDone }: KeyRecoveryProps) {
  const { t, i18n } = useTranslation()
  const enable = useMutation({
    mutationFn: () => apiFetch(`/admin/channels/${channelId}/keys/${row.id}`, {
      method: 'PATCH', body: { status: 1 },
    }),
    onSuccess: () => {
      toast.success(t('admin:keyReEnabled'))
      onDone()
    },
  })
  const invalidOAuth = row.status === 6 && row.credential_kind === 1
  const deadline = [2, 3, 4].includes(row.status) ? row.cooldown_until : null
  const until = deadline && new Date(deadline)
  const status = {
    2: until ? t('admin:keyCooling') : t('admin:keyPaused'),
    3: t('admin:keyLimited'),
    4: t('admin:diagReasonKeyQuotaExhausted'),
    5: t('admin:diagReasonKeyBanned'),
    6: t('admin:keyInvalid'),
  }[row.status]
  const Icon = until ? Clock3 : TriangleAlert
  return (
    <div data-slot="key-recovery" className="flex min-w-0 items-center justify-between gap-2 ps-1.5">
      <div id={`key-state-${row.id}`} className="flex min-w-0 items-start gap-2 text-sm leading-5">
        <Icon aria-hidden className={cn('mt-0.5 size-4 shrink-0', row.status >= 5 ? 'text-destructive-ink' : 'text-warning-ink')} />
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere] md:text-[13px]">
          <span className="text-sm font-medium text-foreground">{showIdentity && `#${row.id} · `}{status}</span>
          {row.failed_count > 0 && <span>{t('admin:keyFails', { n: row.failed_count })}</span>}
          {deadline && until && <time dateTime={deadline} title={dateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'long' }).format(until)}>
            {t('admin:keyCooldownEnd', { until: dateTimeFormat(i18n.language, {
              year: until.getFullYear() === new Date().getFullYear() ? undefined : 'numeric', month: 'short', day: 'numeric',
              hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
            }).format(until) })}
          </time>}
          {row.status === 6 && <span>{t(invalidOAuth ? 'admin:keyRenewAccess' : 'admin:keyRecheck')}</span>}
        </div>
      </div>
      {!invalidOAuth && <Button variant="ghost" size="sm" loading={enable.isPending} onClick={() => enable.mutate()}
        aria-describedby={`key-state-${row.id}`} className="shrink-0 gap-1.5 px-2 text-primary-ink hover:bg-primary-subtle max-md:min-h-11">
        <RotateCcw aria-hidden className="size-3.5" />{t('admin:keyReEnable')}
      </Button>}
    </div>
  )
}

/// 单把 key 的权重、并发上限与状态。
///
/// 并发上限走三态语义：留空提交 null = 解除上限，与"不改"区分。
///
/// 静态 key 可重新启用；订阅 OAuth key 失效后必须更新授权，恢复 worker 不自动捞它。
export function KeyParamRow({
  channelId,
  provider,
  row,
  refreshEnabled,
  showIdentity = false,
  showCredential = true,
  defaultOpen,
  onDone,
  onDirtyChange,
}: {
  defaultOpen?: boolean
  onDirtyChange?: (id: number, dirty: boolean, issue?: 'weight' | 'concurrency') => void
  channelId: number
  provider: string
  row: ChannelKeyRow
  refreshEnabled: boolean
  showIdentity?: boolean
  /** OAuth credential status; the channel drawer shows it with the credential instead. */
  showCredential?: boolean
  onDone: () => void
}) {
  const { t } = useTranslation()
  const [weight, setWeight] = useState(String(row.weight))
  const [conc, setConc] = useState(row.max_concurrency === null ? '' : String(row.max_concurrency))

  const limit = parseLimit(conc)
  const parsedWeight = parseLimit(weight)
  const validConcurrency = limit !== null && (limit === undefined || limit <= 2_147_483_647)
  const validWeight = parsedWeight != null && parsedWeight <= 2_147_483_647
  const valid = validConcurrency && validWeight

  const [saved, setSaved] = useState({ weight, conc })
  const dirty = saved.weight !== weight || saved.conc !== conc
  const issue = !validWeight ? 'weight' : !validConcurrency ? 'concurrency' : undefined
  useEffect(() => onDirtyChange?.(row.id, dirty, issue), [row.id, dirty, issue, onDirtyChange])
  const group = `channel:${channelId}`
  const action = `${group}:key:${row.id}`
  const label = (values: typeof saved) => {
    const both = values.weight !== saved.weight && values.conc !== saved.conc
    const field = both ? t('admin:channelKeyOptions') : t(values.weight !== saved.weight ? 'admin:keyWeight' : 'admin:keyConcurrency')
    return showIdentity ? t('admin:channelKeyLabel', { id: row.id, field }) : t('admin:channelKeyOptions')
  }
  const save = useMutation({
    mutationFn: (values: typeof saved) =>
      apiFetch(`/admin/channels/${channelId}/keys/${row.id}`, {
        method: 'PATCH',
        body: {
          weight: values.weight !== saved.weight ? parseLimit(values.weight) : undefined,
          max_concurrency: values.conc !== saved.conc ? parseLimit(values.conc) ?? null : undefined,
        },
      }),
    onSuccess: (_, values) => {
      const section = label(values)
      setSaved(values)
      toast(t('admin:channelKeySaved', { section }), { tone: 'success', action, save: { group, label: section } })
      onDone()
    },
    onError: (error, values) => {
      toast(t('admin:channelKeyFailed', { section: label(values) }), { tone: 'error', action, description: describeError(error) })
    },
  })

  const summary = t('admin:channelKeySummary', { concurrency: conc || t('admin:channelLimitUnlimited'), weight })
  const failures = row.status === 1 && row.failed_count > 0 ? t('admin:keyFails', { n: row.failed_count }) : ''
  return (
    <div data-slot="channel-key-row" data-dirty={dirty || undefined} className={cn('min-w-0 border-t border-border', showIdentity ? 'py-1' : 'first:border-t-0')}>
      {showIdentity && (row.status === 1
        ? <Badge variant="success" dot className="font-mono">#{row.id}</Badge>
        : <KeyRecovery row={row} channelId={channelId} onDone={onDone} showIdentity />)}
      <div className="min-w-0">
        <OptionalSection id={`channel-key-options-${row.id}`} title={t('admin:channelKeyOptions')} defaultOpen={defaultOpen}
          error={!validWeight ? t('admin:channelKeyWeightInvalid') : !validConcurrency ? t('admin:channelConcurrencyInvalid') : undefined}
          dirtyLabel={dirty ? t('admin:regUnsaved') : undefined}
          summary={valid ? [summary, failures].filter(Boolean).join(' · ') : failures}>
          <div className="flex flex-wrap items-end gap-2 max-md:[&_input]:h-11">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`kc-${row.id}`}>{t('admin:keyConcurrency')}</Label>
              <Input aria-invalid={!validConcurrency} id={`kc-${row.id}`} className="w-24" value={conc}
                placeholder={t('team:noLimit')} inputMode="numeric" onChange={e => setConc(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`kw-${row.id}`}>{t('admin:keyWeight')}</Label>
              <Input aria-invalid={!validWeight} id={`kw-${row.id}`} className="w-20" value={weight}
                inputMode="numeric" onChange={e => setWeight(e.target.value)} />
            </div>
            <div className="flex h-9 items-center max-md:h-11">
              <Button data-channel-save="keys" size="sm" variant={dirty ? 'default' : 'outline'} className="max-md:min-h-11"
                aria-describedby={showIdentity && save.isError ? `key-save-error-${row.id}` : undefined}
                disabled={save.isPending || !valid || !dirty} onClick={() => save.mutate({ weight, conc })}>
                {t('admin:saveKeyOptions')}
              </Button>
            </div>
          </div>
          {showIdentity && save.isError && <p id={`key-save-error-${row.id}`} className="text-xs text-destructive-ink">
            {t('admin:channelKeyFailed', { section: label(save.variables) })} · {describeError(save.error)}
          </p>}
        </OptionalSection>
      </div>
      {showCredential && row.credential_kind === 1 && (
        <OAuthKeyHealth channelId={channelId} provider={provider} row={row} refreshEnabled={refreshEnabled} onDone={onDone} />
      )}
    </div>
  )
}
