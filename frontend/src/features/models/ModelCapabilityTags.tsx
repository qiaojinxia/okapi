import { useTranslation } from 'react-i18next'
import type { Dispatch, SetStateAction } from 'react'
import type { MetadataDraft } from './model-config'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'

// The manual editor exposes useful catalog labels, not channel or billing switches.
// Other preset/legacy declarations stay in the draft and round-trip unchanged.
export const EDITABLE_CAPABILITIES = ['vision', 'tools', 'reasoning', 'json', 'structured_output'] as const

export function ModelCapabilityTags({ value, onChange }: {
  value: MetadataDraft; onChange: Dispatch<SetStateAction<MetadataDraft>>
}) {
  const { t } = useTranslation()
  const declared = EDITABLE_CAPABILITIES.filter((key) => typeof value.capabilities[key] === 'boolean')
  const retained = Object.keys(value.capabilities).some((key) => !EDITABLE_CAPABILITIES.some((editable) => editable === key))
  return <div className="space-y-3">
    <p className="text-xs leading-5 text-muted-foreground">{t('catalog:modelMeta.capabilitiesHint')}</p>
    <div data-testid="model-capability-summary" className="flex flex-wrap items-center gap-2">
      {declared.map((key) => <Badge key={key} variant={value.capabilities[key] ? 'info' : 'muted'}>
        {t(`admin:modelCaps.${key}`)}{!value.capabilities[key] && ` · ${t('catalog:modelMeta.unsupported')}`}
      </Badge>)}
      {declared.length === 0 && <p className="text-xs leading-5 text-muted-foreground">{t('catalog:modelMeta.capabilitiesEmpty')}</p>}
    </div>
    <div className="grid gap-x-5 gap-y-2 @min-[36rem]/model-options:grid-cols-2">
        {EDITABLE_CAPABILITIES.map((key) => <div key={key} className="flex min-w-0 items-center justify-between gap-3 py-1">
          <Label htmlFor={`cap-${key}`} className="min-w-0 text-xs">{t(`admin:modelCaps.${key}`)}</Label>
          <Select id={`cap-${key}`} className="w-28 shrink-0" value={value.capabilities[key] === undefined ? '' : String(value.capabilities[key])}
            placeholder={t('catalog:modelMeta.unknown')}
            options={[{ value: 'true', label: t('catalog:modelMeta.supported') }, { value: 'false', label: t('catalog:modelMeta.unsupported') }]}
            onChange={(next) => onChange((previous) => {
              const caps = { ...previous.capabilities }
              if (next === '') delete caps[key]; else caps[key] = next === 'true'
              return { ...previous, capabilities: caps }
            })} />
        </div>)}
    </div>
    {retained && <p className="text-xs leading-5 text-muted-foreground">{t('catalog:modelMeta.retainedCapabilities')}</p>}
  </div>
}
