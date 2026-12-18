import { Download, RotateCcw, Save, Trash2 } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { KeyBlock, KeyChoice } from './keys'
import { ModelInfo } from './ModelInfo'
import type { ParameterProfile } from './parameters'
import {
  fromSitePreset,
  removePreset,
  upsertPreset,
  useSitePresets,
  useUserPresets,
  type Preset,
} from './presets'
import { EXAMPLE_TOOLS, type ToolsParse } from './tools'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import type { PricingModel } from '@/features/public-pricing/types'
import { formatMoney } from '@/lib/money'

interface PlaygroundSettingsDrawerProps {
  open: boolean
  onClose: () => void
  userId: number | undefined
  locale: string
  keyReady: boolean
  keyPending: boolean
  keyBlocked: boolean
  keyIssue: string | null
  keyChoices: KeyChoice[]
  selectedKey: KeyChoice | null
  onChangeKey: (value: string) => void
  effectiveGroup: string
  pricingReady: boolean
  available: string[]
  modelValue: string
  modelEntry: PricingModel | undefined
  modelDenied: boolean
  factor: number | null
  onChangeModel: (next: string) => void
  system: string
  onSystemChange: (value: string) => void
  tools: string
  toolsParsed: ToolsParse
  onToolsChange: (value: string) => void
  profile: ParameterProfile
  parametersFetching: boolean
  parametersError: boolean
  temperature: string
  onTemperatureChange: (value: string) => void
  topP: string
  onTopPChange: (value: string) => void
  maxTokens: string
  onMaxTokensChange: (value: string) => void
  reasoningEffort: string
  effortValue: string
  onReasoningEffortChange: (value: string) => void
  thinkingBudget: string
  onThinkingBudgetChange: (value: string) => void
  tempEnabled: boolean
  topPEnabled: boolean
  tempOk: boolean
  topPOk: boolean
  maxOk: boolean
  budgetOk: boolean
  paramsOk: boolean
  tempNum: number | null
  topPNum: number | null
  maxNum: number | null
  budgetNum: number | null
  onResetParameters: () => void
  onApplyPreset: (preset: Preset) => void
}

export function PlaygroundSettingsDrawer({
  open,
  onClose,
  userId,
  locale,
  keyReady,
  keyPending,
  keyBlocked,
  keyIssue,
  keyChoices,
  selectedKey,
  onChangeKey,
  effectiveGroup,
  pricingReady,
  available,
  modelValue,
  modelEntry,
  modelDenied,
  factor,
  onChangeModel,
  system,
  onSystemChange,
  tools,
  toolsParsed,
  onToolsChange,
  profile,
  parametersFetching,
  parametersError,
  temperature,
  onTemperatureChange,
  topP,
  onTopPChange,
  maxTokens,
  onMaxTokensChange,
  reasoningEffort,
  effortValue,
  onReasoningEffortChange,
  thinkingBudget,
  onThinkingBudgetChange,
  tempEnabled,
  topPEnabled,
  tempOk,
  topPOk,
  maxOk,
  budgetOk,
  paramsOk,
  tempNum,
  topPNum,
  maxNum,
  budgetNum,
  onResetParameters,
  onApplyPreset,
}: PlaygroundSettingsDrawerProps) {
  const { t } = useTranslation()
  const ids = {
    key: useId(),
    model: useId(),
    list: useId(),
    system: useId(),
    temp: useId(),
    topP: useId(),
    max: useId(),
    effort: useId(),
    budget: useId(),
    tools: useId(),
    preset: useId(),
  }
  const [toolsOpen, setToolsOpen] = useState(() => tools.trim() !== '')
  const [presetName, setPresetName] = useState('')
  const sitePresets = useSitePresets()
  const userPresets = useUserPresets(userId)

  const keyLabel = (k: KeyChoice) => k.name || t('flow:unnamed_api_key')
  const blockedLabel: Record<KeyBlock, string> = {
    disabled: t('portal:playgroundKeyDisabled'),
    expired: t('portal:playgroundKeyExpired'),
    not_saved: t('portal:playgroundKeyNotSaved'),
    unavailable: t('portal:playgroundKeyUnavailable'),
  }
  const keyOptions = [
    ...(keyBlocked || keyPending
      ? [{ value: 'pending', label: t(keyPending ? 'common:loading' : 'portal:playgroundChooseKey'), disabled: true }]
      : []),
    { value: '', label: t('portal:playgroundKeyLogin') },
    ...keyChoices.map((k) => ({
      value: String(k.id),
      label: `${keyLabel(k)} · ${k.prefix}…${k.blocked ? ` — ${blockedLabel[k.blocked]}` : ''}`,
      disabled: k.blocked !== null,
    })),
  ]

  const currentPreset = (): Preset | null =>
    paramsOk && presetName.trim() !== ''
      ? {
          name: presetName.trim(),
          model: modelValue.trim(),
          system,
          temperature: tempNum,
          top_p: topPNum,
          max_tokens: maxNum,
          reasoning_effort: effortValue || null,
          thinking_budget: budgetNum,
        }
      : null

  const apply = (preset: Preset) => {
    onApplyPreset(preset)
    setPresetName(preset.name)
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t('portal:playgroundSettings')}
      description={t('portal:playgroundDesc')}
      size="md"
    >
      <div className="form-sections">
        <FieldGroup title={t('portal:playgroundSectionModel')}>
          <Field label={t('portal:playgroundKey')} htmlFor={ids.key} hint={t('portal:playgroundKeyHint')}>
            <Select id={ids.key} className="w-full" value={keyReady ? String(selectedKey?.id ?? '') : 'pending'} options={keyOptions} onChange={onChangeKey} />
          </Field>
          {selectedKey && (
            <div className="-mt-1 flex flex-wrap gap-1" data-slot="playground-key-info">
              <Badge variant="muted">{t('portal:playgroundKeyGroup', { group: effectiveGroup || '—' })}</Badge>
              <Badge variant="muted">
                {selectedKey.allowlist === null
                  ? t('portal:playgroundKeyNoAllowlist')
                  : t('portal:playgroundKeyAllowlist', { n: selectedKey.allowlist.length })}
              </Badge>
              {selectedKey.quotaLeftMicro !== null && (
                <Badge variant="muted">
                  {t('portal:playgroundKeyQuotaLeft', { amount: formatMoney(selectedKey.quotaLeftMicro, locale) })}
                </Badge>
              )}
            </div>
          )}
          {keyIssue && <p className="-mt-1 text-xs text-warning-ink">{keyIssue}</p>}
          {keyChoices.some((k) => k.blocked === 'not_saved') && (
            <p className="-mt-1 text-xs text-muted-foreground">{t('portal:playgroundKeyNotSavedHint')}</p>
          )}

          <Field
            label={t('portal:guideModel')}
            htmlFor={ids.model}
            hint={pricingReady && available.length === 0 ? t('portal:playgroundNoModels') : t('portal:playgroundModelHint')}
          >
            <Input
              id={ids.model}
              list={ids.list}
              value={modelValue}
              spellCheck={false}
              placeholder={t('portal:guideModelPlaceholder')}
              onChange={(e) => onChangeModel(e.target.value)}
            />
            <datalist id={ids.list}>
              {available.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </Field>
          {modelEntry ? (
            <ModelInfo model={modelEntry} factor={factor} />
          ) : (
            pricingReady &&
            modelValue.trim() !== '' && (
              <p className="-mt-1 text-xs text-warning-ink">{t('portal:playgroundModelUnlisted')}</p>
            )
          )}
          {modelDenied && (
            <p className="-mt-1 text-xs text-warning-ink" role="status">
              {t('portal:playgroundModelDenied')}
            </p>
          )}
        </FieldGroup>

        <FieldGroup title={t('portal:playgroundSectionPrompt')}>
          <Field label={t('portal:playgroundSystem')} htmlFor={ids.system}>
            <Textarea
              id={ids.system}
              rows={4}
              className="font-sans"
              value={system}
              placeholder={t('portal:playgroundSystemPlaceholder')}
              onChange={(e) => onSystemChange(e.target.value)}
            />
          </Field>
          <details open={toolsOpen} data-slot="playground-tools" className="config-disclosure border-b border-border">
            <summary
              className="flex-wrap gap-y-1"
              onClick={event => {
                event.preventDefault()
                setToolsOpen(v => !v)
              }}
            >
              <span>{t('portal:playgroundTools')}</span>
              {toolsParsed.tools !== null && (
                <span className="text-xs font-normal text-muted-foreground tabular-nums">{t('portal:playgroundToolsCount', { n: toolsParsed.tools.length })}</span>
              )}
              {!toolsOpen && toolsParsed.error && <span className="text-xs font-normal text-destructive-ink">
                {t(toolsParsed.error === 'syntax' ? 'portal:playgroundToolsSyntax' : 'portal:playgroundToolsShape')}
              </span>}
            </summary>
            <div className="flex min-w-0 flex-col gap-2">
              <Field
                label={t('portal:playgroundToolsJson')}
                htmlFor={ids.tools}
                hint={t('portal:playgroundToolsHint')}
                error={
                  toolsParsed.error === null
                    ? null
                    : t(toolsParsed.error === 'syntax' ? 'portal:playgroundToolsSyntax' : 'portal:playgroundToolsShape')
                }
              >
                <Textarea
                  id={ids.tools}
                  rows={7}
                  spellCheck={false}
                  value={tools}
                  aria-invalid={toolsParsed.error !== null}
                  placeholder='[{"type":"function","function":{"name":"get_weather","parameters":{}}}]'
                  onChange={(e) => onToolsChange(e.target.value)}
                />
              </Field>
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => onToolsChange(EXAMPLE_TOOLS)}>
                  {t('portal:playgroundToolsExample')}
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={tools === ''} onClick={() => onToolsChange('')}>
                  {t('portal:playgroundToolsClear')}
                </Button>
              </div>
            </div>
          </details>
        </FieldGroup>

        <FieldGroup title={t('portal:playgroundSectionParams')}>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-2.5 text-xs text-muted-foreground" role="status">
            <span>
              {parametersFetching
                ? t('portal:playgroundParametersLoading')
                : parametersError
                  ? t('portal:playgroundParametersUnavailable')
                  : profile.known
                    ? t('portal:playgroundParametersAuto')
                    : t('portal:playgroundParametersUnknown')}
            </span>
            {(temperature !== '' || topP !== '' || maxTokens !== '' || reasoningEffort !== '' || thinkingBudget !== '') && (
              <Button type="button" variant="ghost" size="xs" className="shrink-0" onClick={onResetParameters}>
                <RotateCcw className="h-3 w-3" />
                {t('portal:playgroundResetParams')}
              </Button>
            )}
          </div>
          {profile.efforts.length > 0 && (
            <Field label={t('portal:playgroundEffort')} htmlFor={ids.effort} hint={t('portal:playgroundEffortHint')}>
              <Select
                id={ids.effort}
                className="w-full"
                value={effortValue}
                onChange={onReasoningEffortChange}
                options={[
                  { value: '', label: t('portal:playgroundFollowModel', { level: profile.default_effort ?? '—' }) },
                  ...profile.efforts.map((e) => ({
                    value: e,
                    label: t(`portal:playgroundEffort_${e}`, { defaultValue: e }),
                  })),
                ]}
              />
            </Field>
          )}
          {profile.budget_min !== null && (
            <Field
              label={t('portal:playgroundThinkingBudget')}
              htmlFor={ids.budget}
              hint={t('portal:playgroundBudgetHint')}
              error={budgetOk ? null : t('portal:playgroundBudgetRange', { min: profile.budget_min, max: profile.budget_max })}
            >
              <Input
                id={ids.budget}
                inputMode="numeric"
                value={thinkingBudget}
                placeholder={t('portal:playgroundAuto')}
                aria-invalid={!budgetOk}
                onChange={(e) => onThinkingBudgetChange(e.target.value)}
              />
            </Field>
          )}
          <div className="grid grid-cols-2 gap-2">
            <Field label="temperature" htmlFor={ids.temp} error={tempOk ? null : t('portal:playgroundRange', { min: 0, max: profile.temperature_max })}>
              <Input
                id={ids.temp}
                inputMode="decimal"
                disabled={!tempEnabled}
                value={tempEnabled ? temperature : ''}
                placeholder={tempEnabled ? t('portal:playgroundAuto') : t('portal:playgroundParameterManaged')}
                aria-invalid={!tempOk}
                onChange={(e) => onTemperatureChange(e.target.value)}
              />
            </Field>
            <Field label="top_p" htmlFor={ids.topP} error={topPOk ? null : t('portal:playgroundRange', { min: 0, max: 1 })}>
              <Input
                id={ids.topP}
                inputMode="decimal"
                disabled={!topPEnabled}
                value={topPEnabled ? topP : ''}
                placeholder={topPEnabled ? t('portal:playgroundAuto') : t('portal:playgroundParameterManaged')}
                aria-invalid={!topPOk}
                onChange={(e) => onTopPChange(e.target.value)}
              />
            </Field>
            <Field className="col-span-2" label={t('portal:playgroundOutputCap')} htmlFor={ids.max} error={maxOk ? null : t('portal:playgroundPositiveInt')}>
              <Input
                id={ids.max}
                inputMode="numeric"
                value={maxTokens}
                placeholder={t('portal:playgroundAuto')}
                aria-invalid={!maxOk}
                onChange={(e) => onMaxTokensChange(e.target.value)}
              />
            </Field>
          </div>
        </FieldGroup>

        <FieldGroup title={t('portal:playgroundPresets')}>
          <div className="flex items-end gap-2">
            <Field label={t('portal:playgroundPresetName')} htmlFor={ids.preset} className="flex-1">
              <Input
                id={ids.preset}
                value={presetName}
                placeholder={t('portal:playgroundPresetPlaceholder')}
                onChange={(e) => setPresetName(e.target.value)}
              />
            </Field>
            <Button
              variant="outline"
              size="sm"
              disabled={userId === undefined || currentPreset() === null}
              onClick={() => {
                const p = currentPreset()
                if (userId !== undefined && p) {
                  upsertPreset(userId, p)
                  toast.success(t('portal:playgroundPresetSaved', { name: p.name }))
                }
              }}
            >
              <Save className="h-3.5 w-3.5" />
              {t('common:save')}
            </Button>
          </div>
          {userPresets.length > 0 && (
            <ul className="flex flex-col gap-1">
              {userPresets.map((p) => (
                <li key={p.name} className="flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1">
                  <button
                    type="button"
                    title={`${p.name} · ${p.model}`}
                    className="min-w-0 flex-1 truncate rounded-sm text-left text-sm outline-none hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                    onClick={() => {
                      apply(p)
                      toast.success(t('portal:playgroundPresetApplied', { name: p.name }))
                    }}
                  >
                    {p.name}
                    <span className="ml-2 font-mono text-xs text-muted-foreground">{p.model}</span>
                  </button>
                  <IconButton
                    icon={Trash2}
                    label={t('common:delete')}
                    variant="destructive"
                    onClick={() => userId !== undefined && removePreset(userId, p.name)}
                  />
                </li>
              ))}
            </ul>
          )}
          {(sitePresets.data?.data.length ?? 0) > 0 && (
            <>
              <span className="mt-1 text-xs font-medium text-muted-foreground">{t('portal:playgroundSitePresets')}</span>
              <ul className="flex flex-col gap-1">
                {sitePresets.data?.data.map((p) => (
                  <li key={p.name} className="flex items-center gap-1 rounded-md border border-dashed border-border bg-card px-2 py-1">
                    <span className="min-w-0 flex-1 truncate text-sm" title={`${p.name} · ${p.model}`}>
                      {p.name}
                      <span className="ml-2 font-mono text-xs text-muted-foreground">{p.model}</span>
                    </span>
                    <IconButton
                      icon={Download}
                      label={t('portal:playgroundImport')}
                      onClick={() => {
                        const local = fromSitePreset(p)
                        apply(local)
                        if (userId !== undefined) upsertPreset(userId, local)
                        toast.success(t('portal:playgroundImported', { name: p.name }))
                      }}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
        </FieldGroup>
      </div>
    </Drawer>
  )
}
