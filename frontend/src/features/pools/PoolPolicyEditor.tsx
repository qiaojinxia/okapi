import { useTranslation } from 'react-i18next'
import { FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { AFFINITY_LABEL, AFFINITY_MODES } from '@/features/pools/types'
import type { AffinityMode, PoolPolicy } from '@/features/pools/types'
import { PoolGuardrailsSection, PoolQualitySection } from './PolicyGuardrailsSections'
import { PoolRulesSection } from './PolicyRulesSection'
import { parseOptInt } from './policy-helpers'

/// 调度池策略编辑器：选路与灰度 / 粘性与容灾 / 硬护栏 / 条件覆写规则。
export function PoolPolicyEditor({
  policy,
  onChange,
  poolCodes,
}: {
  policy: PoolPolicy
  onChange: (next: PoolPolicy) => void
  poolCodes: string[]
}) {
  const { t } = useTranslation()
  const rules = policy.rules ?? []

  return (
    <div className="form-sections">
      <FieldGroup title={t('admin:poolSelectionGroup')} hint={t('admin:poolSelectionGroupHint')}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-canary">{t('admin:poolCanaryPercent')}</Label>
          <Input
            id="policy-canary"
            type="number"
            min={0}
            max={100}
            className="w-32 font-mono text-base md:text-sm"
            value={String(policy.canary_percent ?? 0)}
            onChange={(e) => {
              const v = parseOptInt(e.target.value)
              onChange({ ...policy, canary_percent: v === null ? 0 : Math.max(0, Math.min(100, v)) })
            }}
          />
          <p className="text-xs text-muted-foreground">{t('admin:poolCanaryHint')}</p>
        </div>

        <Switch
          checked={policy.selection?.respect_priority_layers !== false}
          onChange={(checked) =>
            onChange({
              ...policy,
              selection: { ...policy.selection, respect_priority_layers: checked },
            })
          }
          label={t('admin:poolRespectPriority')}
          description={t('admin:poolRespectPriorityDesc')}
        />

        <Switch
          checked={policy.selection?.ignore_cost_in_weight === true}
          onChange={(checked) =>
            onChange({
              ...policy,
              selection: { ...policy.selection, ignore_cost_in_weight: checked },
            })
          }
          label={t('admin:poolIgnoreCost')}
          description={t('admin:poolIgnoreCostDesc')}
        />
      </FieldGroup>

      <FieldGroup title={t('admin:poolUrgencyGroup')} hint={t('admin:poolUrgencyHint')}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-urg-short">{t('admin:poolUrgencyShortWeight')}</Label>
            <Input
              id="policy-urg-short"
              type="number"
              min={0}
              max={10000}
              placeholder="1000"
              value={policy.selection?.urgency?.short_window_weight ?? ''}
              onChange={(e) =>
                onChange({
                  ...policy,
                  selection: {
                    ...policy.selection,
                    urgency: {
                      ...policy.selection?.urgency,
                      short_window_weight: parseOptInt(e.target.value),
                    },
                  },
                })
              }
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-urg-long">{t('admin:poolUrgencyLongWeight')}</Label>
            <Input
              id="policy-urg-long"
              type="number"
              min={0}
              max={20000}
              placeholder="3500"
              value={policy.selection?.urgency?.long_window_weight ?? ''}
              onChange={(e) =>
                onChange({
                  ...policy,
                  selection: {
                    ...policy.selection,
                    urgency: {
                      ...policy.selection?.urgency,
                      long_window_weight: parseOptInt(e.target.value),
                    },
                  },
                })
              }
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-urg-heavy-tokens">{t('admin:poolUrgencyHeavyTokens')}</Label>
            <Input
              id="policy-urg-heavy-tokens"
              type="number"
              min={0}
              placeholder="32000"
              value={policy.selection?.urgency?.heavy_prompt_tokens ?? ''}
              onChange={(e) =>
                onChange({
                  ...policy,
                  selection: {
                    ...policy.selection,
                    urgency: {
                      ...policy.selection?.urgency,
                      heavy_prompt_tokens: parseOptInt(e.target.value),
                    },
                  },
                })
              }
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-urg-heavy-min">{t('admin:poolUrgencyHeavyMinHeadroom')}</Label>
            <Input
              id="policy-urg-heavy-min"
              type="number"
              min={0}
              max={90}
              placeholder="20"
              value={policy.selection?.urgency?.heavy_min_headroom_pct ?? ''}
              onChange={(e) =>
                onChange({
                  ...policy,
                  selection: {
                    ...policy.selection,
                    urgency: {
                      ...policy.selection?.urgency,
                      heavy_min_headroom_pct: parseOptInt(e.target.value),
                    },
                  },
                })
              }
            />
          </div>
        </div>
      </FieldGroup>

      <FieldGroup title={t('admin:poolAffinityFailoverGroup')} hint={t('admin:poolAffinityFailoverHint')}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-affinity-mode">{t('admin:poolAffinityMode')}</Label>
            <Select
              id="policy-affinity-mode"
              value={policy.affinity?.mode ?? 'prefer_warm'}
              onChange={(v) =>
                onChange({
                  ...policy,
                  affinity: { ...policy.affinity, mode: v as AffinityMode },
                })
              }
              options={AFFINITY_MODES.map((m) => ({ value: m, label: t(AFFINITY_LABEL[m]) }))}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-affinity-ttl">{t('admin:poolAffinityTtl')}</Label>
            <Input
              id="policy-affinity-ttl"
              type="number"
              min={60}
              max={86400}
              placeholder={t('admin:poolInheritGlobal')}
              value={policy.affinity?.ttl_secs ?? ''}
              onChange={(e) =>
                onChange({
                  ...policy,
                  affinity: { ...policy.affinity, ttl_secs: parseOptInt(e.target.value) },
                })
              }
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-max-attempts">{t('admin:poolMaxAttempts')}</Label>
            <Input
              id="policy-max-attempts"
              type="number"
              min={1}
              max={16}
              placeholder={t('admin:poolInheritGlobal')}
              value={policy.failover?.max_attempts ?? ''}
              onChange={(e) =>
                onChange({
                  ...policy,
                  failover: { ...policy.failover, max_attempts: parseOptInt(e.target.value) },
                })
              }
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-same-retries">{t('admin:poolMaxSameRetries')}</Label>
            <Input
              id="policy-same-retries"
              type="number"
              min={0}
              max={5}
              placeholder={t('admin:poolInheritGlobal')}
              value={policy.failover?.max_same_channel_retries ?? ''}
              onChange={(e) =>
                onChange({
                  ...policy,
                  failover: {
                    ...policy.failover,
                    max_same_channel_retries: parseOptInt(e.target.value),
                  },
                })
              }
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="policy-first-timeout">{t('admin:poolFirstOutputTimeout')}</Label>
            <Input
              id="policy-first-timeout"
              type="number"
              min={1}
              max={600}
              placeholder={t('admin:poolInheritGlobal')}
              value={policy.failover?.first_output_timeout_secs ?? ''}
              onChange={(e) =>
                onChange({
                  ...policy,
                  failover: {
                    ...policy.failover,
                    first_output_timeout_secs: parseOptInt(e.target.value),
                  },
                })
              }
            />
          </div>
        </div>
      </FieldGroup>

      <PoolGuardrailsSection policy={policy} onChange={onChange} />
      <PoolQualitySection policy={policy} onChange={onChange} />
      <PoolRulesSection
        rules={rules}
        poolCodes={poolCodes}
        onChange={(next) => onChange({ ...policy, rules: next })}
      />
    </div>
  )
}
