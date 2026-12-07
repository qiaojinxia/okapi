import { useTranslation } from 'react-i18next'
import { FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { TagInput } from '@/components/ui/tag-input'
import type { PoolPolicy } from '@/features/pools/types'
import { parseOptInt } from './policy-helpers'

export function PoolGuardrailsSection({
  policy,
  onChange,
}: {
  policy: PoolPolicy
  onChange: (next: PoolPolicy) => void
}) {
  const { t } = useTranslation()

  return (
    <FieldGroup title={t('admin:poolGuardrailsGroup')} hint={t('admin:poolGuardrailsHint')}>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="policy-max-cost">{t('admin:poolMaxCostMilli')}</Label>
        <Input
          id="policy-max-cost"
          type="number"
          min={0}
          max={100000}
          className="w-40 font-mono text-base md:text-sm"
          placeholder={t('admin:groupRateUnlimited')}
          value={policy.guardrails?.max_cost_milli ?? ''}
          onChange={(e) =>
            onChange({
              ...policy,
              guardrails: {
                ...policy.guardrails,
                max_cost_milli: parseOptInt(e.target.value),
              },
            })
          }
        />
        <p className="text-xs text-muted-foreground">{t('admin:poolMaxCostMilliHint')}</p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-allowed-prov">{t('admin:poolAllowedProviders')}</Label>
          <TagInput
            id="policy-allowed-prov"
            value={policy.guardrails?.allowed_providers ?? []}
            onChange={(v) =>
              onChange({ ...policy, guardrails: { ...policy.guardrails, allowed_providers: v } })
            }
            placeholder={t('admin:poolProvidersPlaceholder')}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-denied-prov">{t('admin:poolDeniedProviders')}</Label>
          <TagInput
            id="policy-denied-prov"
            value={policy.guardrails?.denied_providers ?? []}
            onChange={(v) =>
              onChange({ ...policy, guardrails: { ...policy.guardrails, denied_providers: v } })
            }
            placeholder={t('admin:poolProvidersPlaceholder')}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-req-tags">{t('admin:poolRequiredTags')}</Label>
          <TagInput
            id="policy-req-tags"
            value={policy.guardrails?.required_tags ?? []}
            onChange={(v) =>
              onChange({ ...policy, guardrails: { ...policy.guardrails, required_tags: v } })
            }
            placeholder={t('admin:poolTagsPlaceholder')}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-ex-tags">{t('admin:poolExcludedTags')}</Label>
          <TagInput
            id="policy-ex-tags"
            value={policy.guardrails?.excluded_tags ?? []}
            onChange={(v) =>
              onChange({ ...policy, guardrails: { ...policy.guardrails, excluded_tags: v } })
            }
            placeholder={t('admin:poolTagsPlaceholder')}
          />
        </div>
      </div>
    </FieldGroup>
  )
}

export function PoolQualitySection({
  policy,
  onChange,
}: {
  policy: PoolPolicy
  onChange: (next: PoolPolicy) => void
}) {
  const { t } = useTranslation()

  return (
    <FieldGroup title={t('admin:poolQualityGroup')} hint={t('admin:poolQualityHint')}>
      <Switch
        checked={policy.quality?.enabled === true}
        onChange={(enabled) =>
          onChange({ ...policy, quality: { ...policy.quality, enabled } })
        }
        label={t('admin:poolQualityEnabled')}
        description={t('admin:poolQualityEnabledDesc')}
      />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-qual-min">{t('admin:poolQualityMinSamples')}</Label>
          <Input
            id="policy-qual-min"
            type="number"
            min={1}
            max={1000}
            placeholder="10"
            value={policy.quality?.min_samples ?? ''}
            onChange={(e) =>
              onChange({
                ...policy,
                quality: { ...policy.quality, min_samples: parseOptInt(e.target.value) },
              })
            }
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-qual-demote">{t('admin:poolQualityDemoteErr')}</Label>
          <Input
            id="policy-qual-demote"
            type="number"
            min={1}
            max={1000}
            placeholder="150"
            value={policy.quality?.demote_error_rate_milli ?? ''}
            onChange={(e) =>
              onChange({
                ...policy,
                quality: {
                  ...policy.quality,
                  demote_error_rate_milli: parseOptInt(e.target.value),
                },
              })
            }
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-qual-eject">{t('admin:poolQualityEjectErr')}</Label>
          <Input
            id="policy-qual-eject"
            type="number"
            min={1}
            max={1000}
            placeholder={t('admin:groupRateUnlimited')}
            value={policy.quality?.eject_error_rate_milli ?? ''}
            onChange={(e) =>
              onChange({
                ...policy,
                quality: {
                  ...policy.quality,
                  eject_error_rate_milli: parseOptInt(e.target.value),
                },
              })
            }
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="policy-qual-lat">{t('admin:poolQualityDemoteLatency')}</Label>
          <Input
            id="policy-qual-lat"
            type="number"
            min={100}
            max={300000}
            placeholder={t('admin:groupRateUnlimited')}
            value={policy.quality?.demote_latency_ms ?? ''}
            onChange={(e) =>
              onChange({
                ...policy,
                quality: {
                  ...policy.quality,
                  demote_latency_ms: parseOptInt(e.target.value),
                },
              })
            }
          />
        </div>
      </div>
    </FieldGroup>
  )
}
