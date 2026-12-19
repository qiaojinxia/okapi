import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Clock3, RotateCcw, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelKeyRow } from '@/features/channels/types'
import { parseLimit } from './account-controls/policy'
import { OAuthKeyHealth } from './oauth-key-health'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { dateTimeFormat } from '@/lib/intl-cache'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

export const parameterRowClass = 'grid min-w-0 grid-cols-1 items-start gap-3 md:@min-[29rem]/params:grid-cols-[minmax(0,1fr)_12.5rem]'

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

  const [expanded, setExpanded] = useState(Boolean(defaultOpen))
  const [saved, setSaved] = useState({ weight: row.weight, max_concurrency: row.max_concurrency })
  const limit = parseLimit(conc)
  const parsedWeight = parseLimit(weight)
  const validConcurrency = limit !== null && (limit === undefined || limit <= 2_147_483_647)
  const validWeight = parsedWeight != null && parsedWeight <= 2_147_483_647
  const weightError = validWeight ? undefined : t(parsedWeight == null ? 'admin:channelKeyWeightPositive' : 'admin:channelKeyWeightInvalid')
  const concurrencyError = validConcurrency ? undefined : t(limit === null ? 'admin:channelKeyConcurrencyPositive' : 'admin:channelConcurrencyInvalid')
  const issue = !validWeight ? 'weight' : !validConcurrency ? 'concurrency' : undefined
  const patch: Partial<typeof saved> = {}
  if (validWeight && parsedWeight !== saved.weight) patch.weight = parsedWeight
  if (validConcurrency && (limit ?? null) !== saved.max_concurrency) patch.max_concurrency = limit ?? null
  const dirty = Boolean(issue) || Object.keys(patch).length > 0
  useEffect(() => onDirtyChange?.(row.id, dirty, issue), [row.id, dirty, issue, onDirtyChange])

  const group = `channel:${channelId}`
  const action = `${group}:key:${row.id}`
  const label = (submitted: typeof patch) => {
    if (!showIdentity) return t('admin:channelKeyOptions')
    const field = submitted.weight === undefined ? t('admin:keyConcurrency')
      : submitted.max_concurrency === undefined ? t('admin:keyWeight') : t('admin:channelKeyOptions')
    return t('admin:channelKeyLabel', { id: row.id, field })
  }
  const client = useQueryClient()
  const mutationKey = [...qk.adminChannels, channelId, 'keys', row.id] as const
  const save = useMutation({
    mutationKey,
    mutationFn: (submitted: typeof patch) => apiFetch(`/admin/channels/${channelId}/keys/${row.id}`, {
      method: 'PATCH', body: submitted,
    }),
    onSuccess: (_, submitted) => {
      const section = label(submitted)
      setSaved(previous => ({ ...previous, ...submitted }))
      toast(t('admin:channelKeySaved', { section }), { tone: 'success', action, save: { group, label: section } })
      onDone()
    },
    onError: (error, submitted) => {
      toast(t('admin:channelKeyFailed', { section: label(submitted) }), { tone: 'error', action, description: describeError(error) })
    },
  })

  const failed = showIdentity && save.isError && !issue
    && save.variables.weight === patch.weight && save.variables.max_concurrency === patch.max_concurrency
  const summary = !expanded && validWeight && validConcurrency
    ? t('admin:channelKeySummary', { concurrency: limit ?? t('admin:channelLimitUnlimited'), weight: parsedWeight })
    : ''
  const failures = row.status === 1 && row.failed_count > 0 ? t('admin:keyFails', { n: row.failed_count }) : ''
  return (
    <div data-slot="channel-key-row" data-dirty={dirty || undefined} className="min-w-0 border-t border-border first:border-t-0">
      {showIdentity && row.status !== 1 && <KeyRecovery row={row} channelId={channelId} onDone={onDone} showIdentity />}
      <div className="min-w-0">
        <OptionalSection id={`channel-key-options-${row.id}`} defaultOpen={defaultOpen}
          title={showIdentity && row.status === 1 ? <span className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="inline-flex items-center gap-1.5 font-mono text-xs tabular-nums">
              <span aria-hidden className="size-1.5 rounded-full bg-success" />#{row.id}
            </span>
            {t('admin:channelKeyOptions')}
          </span> : t('admin:channelKeyOptions')}
          onOpenChange={setExpanded}
          error={expanded ? undefined : [weightError, concurrencyError].filter(Boolean).join(' ')}
          dirtyLabel={dirty && !issue ? t('admin:channelKeyUnsaved') : undefined}
          summary={[summary, failures].filter(Boolean).join(' · ')}>
          <div className="@container/params">
            <div className={parameterRowClass}>
              <div className="grid min-w-0 grid-cols-2 items-start gap-3">
                <Field htmlFor={`kc-${row.id}`} label={t('admin:keyConcurrency')} error={expanded ? concurrencyError : undefined}>
                  <Input id={`kc-${row.id}`} className="h-11 min-w-0 px-2 tabular-nums md:h-9" value={conc}
                    aria-invalid={!validConcurrency} placeholder={t('team:noLimit')} inputMode="numeric" onChange={e => setConc(e.target.value)} />
                </Field>
                <Field htmlFor={`kw-${row.id}`} label={t('admin:keyWeight')} error={expanded ? weightError : undefined}>
                  <Input id={`kw-${row.id}`} className="h-11 min-w-0 px-2 tabular-nums md:h-9" value={weight}
                    aria-invalid={!validWeight} inputMode="numeric" onChange={e => setWeight(e.target.value)} />
                </Field>
              </div>
              <Button data-channel-save="keys" size="sm" variant={defaultOpen && dirty ? 'default' : 'outline'}
                className="h-11 w-full md:h-9 md:@min-[29rem]/params:mt-5.5"
                aria-describedby={failed ? `key-save-error-${row.id}` : undefined}
                loading={save.isPending} disabled={Boolean(issue) || !dirty}
                onClick={() => {
                  if (!client.isMutating({ mutationKey })) save.mutate(patch)
                }}>
                {t('admin:saveKeyOptions')}
              </Button>
            </div>
          </div>
          {failed && <p id={`key-save-error-${row.id}`} className="text-xs text-destructive-ink">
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
