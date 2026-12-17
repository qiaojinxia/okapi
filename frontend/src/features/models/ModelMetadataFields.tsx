import { useTranslation } from 'react-i18next'
import type { Dispatch, SetStateAction } from 'react'
import { MODEL_KINDS } from './types'
import { validLimit, type MetadataDraft } from './model-config'
import { Checkbox } from '@/components/ui/checkbox'
import { Input, Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'

interface ModelMetadataProps {
  value: MetadataDraft
  onChange: Dispatch<SetStateAction<MetadataDraft>>
}

export function ModelMetadataFields({ value, onChange }: ModelMetadataProps) {
  const { t } = useTranslation()
  const field = (key: 'display_name' | 'vendor' | 'description' | 'context_window' | 'max_output') => {
    const limit = key === 'context_window' || key === 'max_output'
    return <div className="flex min-w-0 flex-col gap-1.5" key={key}>
      <Label htmlFor={`meta-${key}`}>{t(`catalog:modelMeta.${key}`)}</Label>
      <Input id={`meta-${key}`} value={value[key]} maxLength={key === 'vendor' ? 64 : key === 'description' ? 2000 : 128}
        inputMode={limit ? 'numeric' : undefined} placeholder={limit ? t('catalog:modelMeta.unknown') : undefined}
        aria-invalid={limit && !validLimit(value[key]) || undefined} aria-describedby={limit ? 'model-limits-hint' : undefined}
        onChange={e => { const next = e.target.value; onChange(previous => ({ ...previous, [key]: next })) }} />
    </div>
  }
  return <>
    <div className="grid grid-cols-2 items-end gap-3 @min-[42rem]/model-options:grid-cols-4">
      {field('vendor')}
      <div className="flex min-w-0 flex-col gap-1.5"><Label htmlFor="meta-kind">{t('catalog:modelMeta.kind')}</Label>
        <Select id="meta-kind" value={value.kind} onChange={kind => onChange(previous => ({ ...previous, kind }))}
          className="w-full" placeholder={t('catalog:modelMeta.unknown')}
          options={MODEL_KINDS.map(kind => ({ value: kind, label: t(`catalog:modelKinds.${kind}`) }))} />
      </div>
      {field('display_name')}{field('description')}
    </div>
    <div id="model-limits-section" className="grid grid-cols-2 items-end gap-3 @min-[42rem]/model-options:grid-cols-4">
      {field('context_window')}{field('max_output')}
      <p id="model-limits-hint" className="col-span-2 text-xs leading-5 text-muted-foreground">{t('catalog:modelMeta.limitsHint')}</p>
    </div>
    <div className="grid gap-3 border-t border-border pt-3 @min-[42rem]/model-options:grid-cols-2">
      {(['input_modalities', 'output_modalities'] as const).map(axis => <fieldset key={axis} className="min-w-0">
        <legend className="text-[13px] font-medium">{t(`catalog:modelMeta.${axis}`)}</legend>
        <div className="flex flex-wrap gap-x-3 gap-y-1">{['text', 'image', 'audio', 'video'].map(modality => <Checkbox key={modality}
          label={t(`catalog:modelModalities.${modality}`)} srLabel={`${t(`catalog:modelMeta.${axis}`)} · ${t(`catalog:modelModalities.${modality}`)}`}
          className="min-h-9 max-md:min-h-11 [&_span.text-sm]:text-[13px]" checked={value[axis].includes(modality)}
          onChange={checked => onChange(previous => ({ ...previous,
            [axis]: checked ? [...previous[axis], modality] : previous[axis].filter(m => m !== modality) }))} />)}</div>
      </fieldset>)}
    </div>
    <p className="text-xs leading-5 text-muted-foreground">{t('catalog:modelMeta.modalitiesHint')}</p>
  </>
}
