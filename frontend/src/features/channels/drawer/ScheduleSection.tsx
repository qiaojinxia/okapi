import { hashKey } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { costMilliToRatio, parseChannelCost, type AccountControl, type ChannelRow, type ChannelSettings } from '@/features/channels/types'
import { defaults } from '@/features/channels/account-controls/policy'
import { numberFormat } from '@/lib/intl-cache'
import { Input, Label } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { ChannelControlEditor } from '@/features/channels/ChannelControlEditor'
import type { ChannelForm } from './use-channel-form'
import { KeyRecovery, parameterRowClass } from '@/features/channels/KeyParamRow'
import { KeySchedule, type KeyDraft } from './key-panels'

function controlKey(value?: AccountControl) {
  return hashKey([{ ...defaults, local_cost: null, local_tokens: null, quota_limits: {}, ...value }])
}

/// 「调度」：优先级、相对成本、每把 key 的并发与权重、账号级控制（额度上限、暂停、授权续期）。
export function ScheduleSection({ f, channel, original, limitsOpen, scheduleOpen, onDone, only, onKeyDirtyChange }: {
  original?: { priority: number; cost_milli?: number; settings: ChannelSettings }
  onKeyDirtyChange?: (drafts: KeyDraft[]) => void
  only?: 'schedule' | 'keys' | 'limits'
  f: ChannelForm
  channel: ChannelRow | undefined
  /** 「额度上限」一开始就展开（从列表卡片或菜单直接进来时）。 */
  limitsOpen?: boolean
  /** 「调度与成本设置」一开始就展开（从列表点击优先级 / 成本系数进来时）。 */
  scheduleOpen?: boolean
  onDone: () => void
}) {
  const { t, i18n } = useTranslation()
  const [expanded, setExpanded] = useState(Boolean(scheduleOpen))
  const isEdit = channel !== undefined
  const { form, setForm, costMilli, settings, setSettings, setControlValid, newConcurrency, setNewConcurrency, concurrencyValid, priority, importToken } = f
  const costErrorKey = costMilli === null ? parseChannelCost(form.cost).error : undefined
  const costError = costErrorKey && t(costErrorKey)
  const priorityError = priority === null ? t('admin:channelQuickPriorityInvalid') : undefined
  const percent = costMilli === null ? null : numberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 1 }).format(costMilli / 1000)
  const compact = only === 'schedule' && original
  const fields = (
    <div className="grid w-full min-w-0 grid-cols-2 items-start gap-x-3 gap-y-1.5">
      <div className="flex flex-wrap items-baseline gap-x-1.5">
        <Label htmlFor="d-priority" className={compact ? 'text-[13px] text-foreground' : undefined}>{t('admin:priority')}</Label>
        {compact && <span className="text-xs text-muted-foreground" id="d-priority-before">{t('admin:channelScheduleOriginal', { value: compact.priority })}</span>}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-1.5">
        <Label htmlFor="d-cost" className={compact ? 'text-[13px] text-foreground' : undefined}>{t('admin:channelCostMilli')}</Label>
        {compact && <span className="text-xs text-muted-foreground" id="d-cost-before">{t('admin:channelScheduleOriginal', { value: `×${costMilliToRatio(compact.cost_milli ?? 1000)}` })}</span>}
      </div>
      <Input id="d-priority" inputMode="numeric" value={form.priority} placeholder="0" className="h-11 min-w-0 px-1.5 tabular-nums sm:px-2 md:h-9"
        aria-invalid={priority === null} aria-describedby={compact ? 'd-priority-before d-priority-hint' : priorityError ? 'd-priority-hint' : undefined}
        onChange={e => setForm(previous => ({ ...previous, priority: e.target.value }))} />
      <div className="relative min-w-0">
        <span aria-hidden className="pointer-events-none absolute inset-y-0 start-2 flex items-center text-sm text-muted-foreground">×</span>
        <Input id="d-cost" inputMode="decimal" value={form.cost} className="h-11 ps-6 pe-2 tabular-nums md:h-9"
          aria-invalid={costMilli === null} aria-describedby={compact ? 'd-cost-before d-cost-hint' : 'd-cost-hint'}
          onChange={e => setForm(previous => ({ ...previous, cost: e.target.value }))} />
      </div>
      {!compact && priorityError && <p id="d-priority-hint" role="alert" hidden={!expanded} className="text-xs leading-5 text-destructive-ink">{priorityError}</p>}
      {!compact && costError && <p id="d-cost-hint" role="alert" hidden={!expanded} className="col-start-2 text-xs leading-5 text-destructive-ink">{costError}</p>}
    </div>
  )
  if (compact) {
    return (
      <section id="channel-schedule-options" className="space-y-3">
        {fields}
        <p id="d-priority-hint" className="text-[13px] leading-5 text-muted-foreground">
          {priorityError ? <span role="alert" className="text-destructive-ink">{priorityError}</span> : t('admin:channelQuickPriority')}
        </p>
        <div className="text-[13px] leading-5">
          <p id="d-cost-hint" aria-live="polite" className="tabular-nums">
            {percent === null ? <span className="text-destructive-ink">{costError}</span> : t('admin:channelQuickCost', { percent })}
          </p>
          <details className="config-disclosure mt-2">
            <summary tabIndex={0}>{t('admin:channelQuickRules')}</summary>
            <p className="text-xs leading-5 text-muted-foreground">{t('admin:channelQuickCostRule')}</p>
          </details>
        </div>
      </section>
    )
  }
  const scheduleSummary = priority === null || costMilli === null ? ''
    : (priority ?? 0) === 0 && costMilli === 1000 ? t('admin:channelOptionsDefault')
    : t('admin:channelScheduleSummary', { priority: priority ?? 0, cost: costMilliToRatio(costMilli) })
  const keyChannel = !only || only === 'keys' ? channel : undefined
  return (
    <>
      {keyChannel?.keys.length === 1 && keyChannel.keys[0].status !== 1 && (
        <KeyRecovery row={keyChannel.keys[0]} channelId={keyChannel.id} onDone={onDone} />
      )}
      {(!only || only === 'schedule') && <OptionalSection id="channel-schedule-options" title={t('admin:channelScheduleOptions')} hint={t('admin:groupScheduleHint')}
        defaultOpen={expanded}
        onOpenChange={setExpanded}
        summary={scheduleSummary}
        hideSummaryWhenOpen
        error={expanded ? undefined : [priorityError, costError].filter(Boolean).join(' ')}>
        <div className="@container/params">
          <div className={parameterRowClass}>
            {fields}
            {percent !== null && <p id="d-cost-hint" className="self-end text-xs leading-5 text-pretty text-muted-foreground tabular-nums" aria-live="polite">
              {t('admin:channelCostPreview', { percent })}
            </p>}
          </div>
        </div>
      </OptionalSection>}

      {keyChannel && <KeySchedule channel={keyChannel} onDone={onDone} onDirtyChange={onKeyDirtyChange} defaultOpen={only === 'keys' && keyChannel.keys.length === 1} />}
      {(!only || only === 'limits') && <ChannelControlEditor limitsOnly={only === 'limits'} value={settings.account_control}
        onChange={(next) => {
          const saved = original?.settings.account_control
          const account_control = original && controlKey(next) === controlKey(saved) ? saved : next
          setSettings(s => ({ ...s, account_control }))
        }}
        onValidChange={setControlValid} provider={form.provider} channelId={channel?.id} limitsOpen={limitsOpen}
        concurrencyValid={concurrencyValid}
        summaryPrefix={!isEdit && newConcurrency ? t('admin:channelConcurrencySummary', { count: newConcurrency }) : undefined}
        refreshable={isEdit ? channel.keys.some((key) => key.credential_kind === 1 && key.oauth_refreshable !== false) : !importToken}>
        {!isEdit && <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor="d-concurrency">{t('admin:channelInitialConcurrency')}</Label>
          <Input id="d-concurrency" inputMode="numeric" value={newConcurrency} placeholder={t('admin:channelLimitUnlimited')}
            aria-invalid={!concurrencyValid} onChange={(e) => setNewConcurrency(e.target.value)} />
        </div>}
      </ChannelControlEditor>}
    </>
  )
}
