import { Plus, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { IconButton } from '@/components/ui/icon-button'
import { Input, Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { TagInput } from '@/components/ui/tag-input'
import {
  AFFINITY_LABEL,
  AFFINITY_MODES,
  ROUTING_STRATEGIES,
  STRATEGY_LABEL,
} from '@/features/pools/types'
import type { AffinityMode, RoutingRule } from '@/features/pools/types'
import { parseOptInt } from './policy-helpers'

export function PoolRulesSection({
  rules,
  poolCodes,
  onChange,
}: {
  rules: RoutingRule[]
  poolCodes: string[]
  onChange: (next: RoutingRule[]) => void
}) {
  const { t } = useTranslation()

  const updateRule = (index: number, patch: RoutingRule) => {
    const next = [...rules]
    next[index] = patch
    onChange(next)
  }

  const removeRule = (index: number) => {
    onChange(rules.filter((_, i) => i !== index))
  }

  const addRule = () => {
    onChange([
      ...rules,
      {
        name: `rule-${rules.length + 1}`,
        when: {},
        apply: {},
      },
    ])
  }

  return (
    <FieldGroup title={t('admin:poolRulesGroup')} hint={t('admin:poolRulesHint')}>
      {rules.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('admin:poolRuleEmpty')}</p>
      ) : (
        <div className="flex flex-col gap-3">
          {rules.map((rule, idx) => (
            <div
              key={idx}
              className="flex flex-col gap-3 rounded-lg border border-border/85 bg-muted/20 p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <Input
                  className="h-8 max-w-56 font-mono text-base md:text-xs"
                  aria-label={t('admin:poolRuleName')}
                  placeholder={t('admin:poolRuleName')}
                  value={rule.name}
                  onChange={(e) => updateRule(idx, { ...rule, name: e.target.value })}
                />
                <IconButton
                  icon={Trash2}
                  variant="destructive"
                  label={t('common:delete')}
                  onClick={() => removeRule(idx)}
                />
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1 sm:col-span-2">
                  <Label className="text-xs">{t('admin:poolRuleModels')}</Label>
                  <TagInput
                    value={rule.when.models ?? []}
                    onChange={(models) => updateRule(idx, { ...rule, when: { ...rule.when, models } })}
                    placeholder={t('admin:poolRuleModelsPlaceholder')}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">{t('admin:poolRuleMinTokens')}</Label>
                  <Input
                    type="number"
                    min={0}
                    className="h-8 text-base md:text-xs"
                    value={rule.when.min_prompt_tokens ?? ''}
                    onChange={(e) =>
                      updateRule(idx, {
                        ...rule,
                        when: { ...rule.when, min_prompt_tokens: parseOptInt(e.target.value) },
                      })
                    }
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">{t('admin:poolRuleMaxTokens')}</Label>
                  <Input
                    type="number"
                    min={0}
                    className="h-8 text-base md:text-xs"
                    value={rule.when.max_prompt_tokens ?? ''}
                    onChange={(e) =>
                      updateRule(idx, {
                        ...rule,
                        when: { ...rule.when, max_prompt_tokens: parseOptInt(e.target.value) },
                      })
                    }
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">{t('admin:poolRuleHasTools')}</Label>
                  <Select
                    value={
                      rule.when.has_tools === true
                        ? 'yes'
                        : rule.when.has_tools === false
                          ? 'no'
                          : ''
                    }
                    onChange={(v) =>
                      updateRule(idx, {
                        ...rule,
                        when: { ...rule.when, has_tools: v === 'yes' ? true : v === 'no' ? false : null },
                      })
                    }
                    options={[
                      { value: '', label: t('admin:poolRuleToolsAny') },
                      { value: 'yes', label: t('admin:poolRuleToolsYes') },
                      { value: 'no', label: t('admin:poolRuleToolsNo') },
                    ]}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">{t('admin:poolRuleOverrideStrategy')}</Label>
                  <Select
                    value={rule.apply.selection?.mode ?? ''}
                    onChange={(v) =>
                      updateRule(idx, {
                        ...rule,
                        apply: { ...rule.apply, selection: v === '' ? null : { mode: v } },
                      })
                    }
                    placeholder={t('admin:poolInheritGlobal')}
                    options={ROUTING_STRATEGIES.map((s) => ({ value: s, label: t(STRATEGY_LABEL[s]) }))}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">{t('admin:poolRuleOverrideAffinity')}</Label>
                  <Select
                    value={rule.apply.affinity?.mode ?? ''}
                    onChange={(v) =>
                      updateRule(idx, {
                        ...rule,
                        apply: {
                          ...rule.apply,
                          affinity: v === '' ? null : { mode: v as AffinityMode },
                        },
                      })
                    }
                    placeholder={t('admin:poolInheritGlobal')}
                    options={AFFINITY_MODES.map((m) => ({ value: m, label: t(AFFINITY_LABEL[m]) }))}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">{t('admin:poolRuleOverrideCanary')}</Label>
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    className="h-8 text-base md:text-xs"
                    placeholder={t('admin:poolInheritGlobal')}
                    value={rule.apply.canary_percent ?? ''}
                    onChange={(e) =>
                      updateRule(idx, {
                        ...rule,
                        apply: { ...rule.apply, canary_percent: parseOptInt(e.target.value) },
                      })
                    }
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">{t('admin:poolRuleOverrideMaxAttempts')}</Label>
                  <Input
                    type="number"
                    min={1}
                    max={16}
                    className="h-8 text-base md:text-xs"
                    placeholder={t('admin:poolInheritGlobal')}
                    value={rule.apply.failover?.max_attempts ?? ''}
                    onChange={(e) => {
                      const v = parseOptInt(e.target.value)
                      updateRule(idx, {
                        ...rule,
                        apply: {
                          ...rule.apply,
                          failover: v === null ? null : { max_attempts: v },
                        },
                      })
                    }}
                  />
                </div>
                <div className="flex flex-col gap-1 sm:col-span-2">
                  <Label className="text-xs">{t('admin:poolRuleOverrideRequiredTags')}</Label>
                  <TagInput
                    value={rule.apply.guardrails?.required_tags ?? []}
                    onChange={(required_tags) =>
                      updateRule(idx, {
                        ...rule,
                        apply: {
                          ...rule.apply,
                          guardrails: required_tags.length > 0 ? { required_tags } : null,
                        },
                      })
                    }
                    placeholder={t('admin:poolTagsPlaceholder')}
                  />
                </div>
                <div className="flex flex-col gap-1 sm:col-span-2">
                  <Label className="text-xs">{t('admin:poolRuleOverridePools')}</Label>
                  <TagInput
                    value={rule.apply.override_pools ?? []}
                    onChange={(override_pools) =>
                      updateRule(idx, {
                        ...rule,
                        apply: {
                          ...rule.apply,
                          override_pools: override_pools.length > 0 ? override_pools : null,
                        },
                      })
                    }
                    suggestions={poolCodes}
                    placeholder={t('admin:poolRuleOverridePoolsPlaceholder')}
                  />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      <Button size="sm" variant="outline" className="self-start" onClick={addRule}>
        <Plus className="h-3.5 w-3.5" />
        {t('admin:poolRuleAdd')}
      </Button>
    </FieldGroup>
  )
}
