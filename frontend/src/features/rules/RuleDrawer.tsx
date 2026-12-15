import { useMutation } from '@tanstack/react-query'
import { useLayoutEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { RuleRow, RuleType, StackingMode } from '@/features/rules/types'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { FieldGroup } from '@/components/ui/drawer'
import { Badge } from '@/components/ui/badge'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { WorkspacePanel } from '@/components/ui/workspace-panel'
import { dateTimeFormat, numberFormat } from '@/lib/intl-cache'
import { formatMoney, usdToMicro } from '@/lib/money'
import { isMachineCode } from '@/lib/codes'
import { Input, Label } from '@/components/ui/input'
import {
  RULE_TYPES,
  STACKING_LABEL,
  STACKING_MODES,
  TYPE_HINT,
  TYPE_LABEL,
  WEEKDAY_LABEL,
} from '@/features/rules/types'
import { Select } from '@/components/ui/select'
import { TagInput } from '@/components/ui/tag-input'
import { ModelTagsInput } from '@/features/models/model-input'
import { apiFetch } from '@/lib/api'
import { parseInt32, parseNonNegativeInt } from '@/lib/int32'

const str = (v: unknown, fallback = ''): string =>
  v === undefined || v === null ? fallback : String(v)

interface RuleWorkspaceProps {
  initial: RuleRow | undefined
  active: boolean
  writable: boolean
  onDirtyChange: (dirty: boolean) => void
  onCodeChange: (code: string) => void
  onBusyChange: (busy: boolean) => void
  onCancel: () => void
  onDone: () => void
}

export function RuleWorkspace({
  initial, active, writable, onDirtyChange, onCodeChange, onBusyChange, onCancel, onDone,
}: RuleWorkspaceProps) {
  const { t, i18n } = useTranslation()
  const editing = initial !== undefined
  const p = initial?.params ?? {}
  const [ruleType, setRuleType] = useState<RuleType>(
    (initial?.rule_type as RuleType | undefined) ?? 'discount',
  )
  const [form, setForm] = useState({
    rule_code: initial?.rule_code ?? '',
    multiplier: str(p.multiplier, '0.9'),
    min_monthly_tokens: Number(p.min_monthly_tokens ?? 0) > 0 ? str(p.min_monthly_tokens) : '',
    min_monthly_spend_usd:
      Number(p.min_monthly_spend_micro ?? 0) > 0
        ? String(Number(p.min_monthly_spend_micro) / 1_000_000)
        : '',
    start_minute: p.start_minute === undefined ? '' : str(p.start_minute),
    end_minute: p.end_minute === undefined ? '' : str(p.end_minute),
    priority: str(initial?.priority, '0'),
  })
  const [stacking, setStacking] = useState<StackingMode>(
    (typeof p.stacking_mode === 'string' ? (p.stacking_mode as StackingMode) : undefined) ??
      'stackable',
  )
  // 全不勾 = 每天生效（不发字段）；勾了才收窄
  const [weekdays, setWeekdays] = useState<Set<number>>(
    new Set(Array.isArray(p.weekdays) ? (p.weekdays as number[]) : []),
  )
  const [groups, setGroups] = useState<string[]>(initial?.scope.groups ?? [])
  const [models, setModels] = useState<string[]>(initial?.scope.models ?? [])
  const [users, setUsers] = useState<string[]>((initial?.scope.users ?? []).map(String))
  const [pendingTag, setPendingTag] = useState(false)
  const days = [...weekdays].sort((a, b) => a - b)
  const code = form.rule_code.trim()
  const snapshot = JSON.stringify({ ruleType, form, stacking, days, groups, models, users })
  const [original] = useState(snapshot)
  const dirty = pendingTag || snapshot !== original
  useLayoutEffect(() => {
    onDirtyChange(dirty)
    onCodeChange(code)
  }, [dirty, code, onDirtyChange, onCodeChange])

  // 写错的数字拦下提交（null），不再悄悄按 0 / 不限发出去：优先级归零会改命中裁决，
  // 阈值消失会把用量规则降成纯消费额规则，时间窗归零会变成另一个窗口
  const priority = parseInt32(form.priority)
  const minTokens = parseNonNegativeInt(form.min_monthly_tokens)
  const startMinute = parseNonNegativeInt(form.start_minute, 1439)
  const endMinute = parseNonNegativeInt(form.end_minute, 1439)
  // 消费阈值以 USD 输入、以 micro 整数落库（配置值一次换算，非计费热路径）
  const spendText = form.min_monthly_spend_usd.trim()
  const spendUsd = Number(spendText)
  const spendMicro =
    spendText === ''
      ? undefined
      : Number.isFinite(spendUsd) && spendUsd >= 0
        ? Math.round(spendUsd * 1_000_000) || undefined
        : null
  const userIds = users.map(u => parseNonNegativeInt(u))
  const validUsers = userIds.every(id => typeof id === 'number' && id > 0)
  const validVolume = minTokens !== null && spendMicro !== null && ((minTokens ?? 0) > 0 || (spendMicro ?? 0) > 0)
  const validTime = typeof startMinute === 'number' && typeof endMinute === 'number' && startMinute !== endMinute
  const validCode = isMachineCode(code, 64)
  const ratio = form.multiplier.trim().replace(/^\+?\.(?=\d)/, '0.').replace(/^(\+?\d+)\.$/, '$1')
  const example = usdToMicro(ratio)
  const paramsValid = validCode && priority !== null && validUsers && example !== null &&
    (ruleType !== 'volume' || validVolume) && (ruleType !== 'time_based' || validTime)
  const enabled = initial?.enabled ?? true
  const numbers = numberFormat(i18n.language)
  const clock = dateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })
  const minuteLabel = (minute: number | null | undefined) => typeof minute === 'number' ? clock.format(minute * 60_000) : '—'
  const boundary = (iso: string | null) => iso ? dateTimeFormat(i18n.language, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  }).format(new Date(iso)) : '…'
  const scope = [
    groups.length ? t('admin:scopeGroups', { list: groups.join(', ') }) : '',
    models.length ? t('admin:scopeModels', { list: models.join(', ') }) : '',
    users.length ? `${t('admin:scopeUsersLabel')}: ${users.join(', ')}` : '',
  ].filter(Boolean).join(' · ') || t('admin:scopeAll')

  const upsert = useMutation({
    mutationFn: () => {
      return apiFetch('/admin/pricing/rules', {
        method: 'POST',
        body: {
          enabled,
          valid_from: initial?.valid_from ?? null,
          valid_to: initial?.valid_to ?? null,
          rule_code: code,
          rule_type: ruleType,
          multiplier: form.multiplier,
          priority: priority ?? 0,
          stacking_mode: stacking,
          // 后端按 rule_type 校验必填项，这里只负责不发送无关字段
          min_monthly_tokens: ruleType === 'volume' ? (minTokens ?? 0) : undefined,
          min_monthly_spend_micro: ruleType === 'volume' ? (spendMicro ?? undefined) : undefined,
          start_minute: ruleType === 'time_based' ? (startMinute ?? 0) : undefined,
          end_minute: ruleType === 'time_based' ? (endMinute ?? 0) : undefined,
          weekdays: ruleType === 'time_based' && days.length > 0 ? days : undefined,
          // 空数组要发成 undefined：{} 与 {"groups":[]} 语义不同，后者会命中零个分组
          scope: {
            groups: groups.length > 0 ? groups : undefined,
            models: models.length > 0 ? models : undefined,
            users: users.length > 0 ? (userIds as number[]) : undefined,
          },
        },
      })
    },
    onMutate: () => onBusyChange(true),
    onSuccess: onDone,
    onSettled: () => onBusyChange(false),
  })

  return (
    <WorkspacePanel
      id="rules-edit" labelledBy={editing ? 'rules-tabs-edit' : 'rules-tabs-create'} dataSlot="rule-workspace"
      active={active} onEscape={upsert.isPending ? undefined : onCancel}
      title={editing ? t('admin:ruleEdit', { code: initial.rule_code }) : t('admin:ruleCreate')}
      description={t(dirty ? 'admin:workspaceDraft' : 'admin:ruleDrawerDesc')}
      hint={ruleType === 'time_based' && !validTime ? t('admin:workspaceRuleTimeInvalid')
        : ruleType === 'volume' && !validVolume ? t('admin:workspaceRuleVolumeInvalid')
        : dirty ? t('admin:regUnsaved') : t('admin:publishHint')}
      aside={
        <GuidedSummaryCard title={t('admin:workspaceRulePreview')} subtitle={t('admin:workspacePublishCheck')}
          className="gap-3 tabular-nums [overflow-wrap:anywhere] [&>div]:flex-wrap [&>div]:gap-y-1 [&>div>span:first-child]:max-w-full">
          <GuidedSummaryRow label={t(TYPE_LABEL[ruleType])} value={
            <span className="text-lg font-semibold text-primary-ink">
              {example !== null ? t('admin:paramsMult', { mult: form.multiplier.trim() }) : '—'}
            </span>
          } />
          {example !== null && <p className="rounded-lg bg-primary-subtle p-2.5 text-xs leading-5 text-primary-ink">
            {t('admin:workspaceRuleExample', { base: formatMoney(1_000_000, i18n.language, 6), result: formatMoney(example, i18n.language, 6) })}
          </p>}
          <GuidedSummaryRow label={t('admin:ruleCode')} value={code || '—'} mono />
          <GuidedSummaryRow label={t('common:status')} value={
            <Badge dot variant={enabled ? 'success' : 'muted'}>{enabled ? t('common:enabled') : t('common:disabled')}</Badge>
          } />
          {initial && (initial.valid_from || initial.valid_to) && (
            <GuidedSummaryRow label={t('admin:userSubValidity')} value={`${boundary(initial.valid_from)} – ${boundary(initial.valid_to)}`} />
          )}
          {ruleType === 'volume' && <>
            <GuidedSummaryRow label={t('admin:ruleThreshold')} value={minTokens ? numbers.format(minTokens) : '—'} />
            <GuidedSummaryRow label={t('admin:ruleSpendThreshold')} value={spendMicro ? formatMoney(spendMicro, i18n.language, 6) : '—'} />
          </>}
          {ruleType === 'time_based' && <>
            <GuidedSummaryRow label={t('admin:logsRange')} value={`${minuteLabel(startMinute)}–${minuteLabel(endMinute)}`} mono />
            <GuidedSummaryRow label={t('admin:ruleWeekdays')} value={days.length ? days.map(day => t(WEEKDAY_LABEL[day])).join(' · ') : t('common:all')} />
          </>}
          {ruleType === 'surge' && <p className="text-xs leading-5 text-warning-ink">{t('admin:ruleSurgeHint')}</p>}
          <GuidedSummaryRow label={t('admin:priority')} value={priority === null ? '—' : numbers.format(priority ?? 0)} />
          <GuidedSummaryRow label={t('admin:stackingMode')} value={t(STACKING_LABEL[stacking])} />
          <div className="space-y-1.5 border-t border-border pt-3 text-xs leading-5">
            <h4 className="font-medium text-muted-foreground">{t('admin:ruleScope')}</h4>
            <p>{scope}</p>
          </div>
        </GuidedSummaryCard>
      }
      footer={
        <>
          <Button variant="ghost" disabled={upsert.isPending} onClick={onCancel}>{t('admin:workspaceClose')}</Button>
          <Button disabled={!writable || !code || !paramsValid} loading={upsert.isPending} onClick={() => upsert.mutate()}>
            {t('common:save')}
          </Button>
        </>
      }
    >
      <div className="form-sections [overflow-wrap:anywhere]" inert={upsert.isPending || !writable}
        onInput={event => {
          const target = event.target
          if (target instanceof HTMLInputElement && target.id.startsWith('s-')) setPendingTag(target.value.trim() !== '')
        }}
        onBlur={() => setPendingTag(false)}>
      <FieldGroup title={t('common:basicInfo')} hint={t('admin:ruleTypeHint')}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="r-type">{t('admin:ruleType')}</Label>
          <Select
            id="r-type"
            className="w-44"
            value={ruleType}
            onChange={(v) => setRuleType(v as RuleType)}
            options={RULE_TYPES.map((rt) => ({ value: rt, label: t(TYPE_LABEL[rt]) }))}
          />
          <p className="text-xs text-muted-foreground">{t(TYPE_HINT[ruleType])}</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="r-code">{t('admin:ruleCode')}</Label>
          <Input
            id="r-code"
            maxLength={64}
            aria-invalid={code !== '' && !validCode}
            className="font-mono text-base md:text-sm"
            value={form.rule_code}
            placeholder="night-discount"
            disabled={editing}
            onChange={(e) => setForm((f) => ({ ...f, rule_code: e.target.value }))}
          />
          {code !== '' && !validCode && <p className="text-xs text-destructive-ink">{t('admin:codeFormatInvalid', { max: 64 })}</p>}
        </div>
      </FieldGroup>

      <FieldGroup title={t('admin:ruleParams')} hint={t('admin:ruleParamsHint')}>
        <div className="grid min-w-0 grid-cols-1 gap-3 @min-[28rem]/workspace:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="r-mult">{t('admin:ruleMultiplier')}</Label>
            <Input
              id="r-mult"
              inputMode="decimal"
              aria-invalid={example === null}
              value={form.multiplier}
              onChange={(e) => setForm((f) => ({ ...f, multiplier: e.target.value }))}
            />
            {example === null && <p className="text-xs text-destructive-ink">{t('admin:regAmountInvalid')}</p>}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="r-prio">{t('admin:priority')}</Label>
            <Input
              id="r-prio"
              aria-invalid={priority === null}
              inputMode="numeric"
              value={form.priority}
              onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))}
            />
          </div>
          {ruleType === 'volume' && (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="r-thr">{t('admin:ruleThreshold')}</Label>
                <Input
                  id="r-thr"
                  aria-invalid={minTokens === null}
                  inputMode="numeric"
                  value={form.min_monthly_tokens}
                  onChange={(e) => setForm((f) => ({ ...f, min_monthly_tokens: e.target.value }))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="r-spend">{t('admin:ruleSpendThreshold')}</Label>
                <Input
                  id="r-spend"
                  aria-invalid={spendMicro === null}
                  inputMode="decimal"
                  placeholder="50"
                  value={form.min_monthly_spend_usd}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, min_monthly_spend_usd: e.target.value }))
                  }
                />
              </div>
            </>
          )}
          {ruleType === 'time_based' && (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="r-start">{t('admin:ruleStart')}</Label>
                <Input
                  id="r-start"
                  aria-invalid={startMinute === null}
                  inputMode="numeric"
                  placeholder="0"
                  value={form.start_minute}
                  onChange={(e) => setForm((f) => ({ ...f, start_minute: e.target.value }))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="r-end">{t('admin:ruleEnd')}</Label>
                <Input
                  id="r-end"
                  aria-invalid={endMinute === null}
                  inputMode="numeric"
                  placeholder="1439"
                  value={form.end_minute}
                  onChange={(e) => setForm((f) => ({ ...f, end_minute: e.target.value }))}
                />
              </div>
            </>
          )}
        </div>
        {ruleType === 'time_based' && (
          <p className="text-xs text-muted-foreground">{t('admin:ruleMinuteHint')}</p>
        )}
        {ruleType === 'volume' && (
          <p className="text-xs text-muted-foreground">{t('admin:ruleVolumeAxesHint')}</p>
        )}
        {ruleType === 'surge' && (
          <p className="text-xs text-muted-foreground">{t('admin:ruleSurgeHint')}</p>
        )}
        {ruleType === 'time_based' && (
          <div className="flex flex-col gap-1.5">
            <Label>{t('admin:ruleWeekdays')}</Label>
            <div className="flex flex-wrap gap-3">
              {WEEKDAY_LABEL.map((key, day) => (
                <Checkbox
                  key={key}
                  label={t(key)}
                  checked={weekdays.has(day)}
                  onChange={() =>
                    setWeekdays((prev) => {
                      const next = new Set(prev)
                      if (next.has(day)) next.delete(day)
                      else next.add(day)
                      return next
                    })
                  }
                />
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{t('admin:ruleWeekdaysHint')}</p>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="r-stacking">{t('admin:stackingMode')}</Label>
          <Select
            id="r-stacking"
            className="w-56"
            value={stacking}
            onChange={(v) => setStacking(v as StackingMode)}
            options={STACKING_MODES.map((m) => ({ value: m, label: t(STACKING_LABEL[m]) }))}
          />
          <p className="text-xs text-muted-foreground">{t('admin:stackingModeHint')}</p>
        </div>
      </FieldGroup>

      <FieldGroup title={t('admin:ruleScope')} hint={t('admin:ruleScopeHint')}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="s-groups">{t('admin:scopeGroupsLabel')}</Label>
          <TagInput
            id="s-groups"
            value={groups}
            onChange={setGroups}
            placeholder={t('admin:tagInputHint')}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="s-models">{t('admin:scopeModelsLabel')}</Label>
          <ModelTagsInput
            id="s-models"
            value={models}
            onChange={setModels}
            placeholder={t('admin:tagInputHint')}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="s-users">{t('admin:scopeUsersLabel')}</Label>
          <TagInput
            id="s-users"
            value={users}
            onChange={setUsers}
            placeholder={t('admin:scopeUsersHint')}
          />
          {!validUsers && (
            <p className="text-xs text-destructive-ink">{t('errors:bad_request', { param: 'users' })}</p>
          )}
        </div>
      </FieldGroup>
      </div>
    </WorkspacePanel>
  )
}
