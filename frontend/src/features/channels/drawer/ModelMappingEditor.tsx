import { ArrowRight, Plus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input, Label } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { KeyValuePair, useKeyValueRows } from './request-editors'

/// 客户端实时预览解析（与后端 `okapi_store::model_mapping::resolve` 同一优先级：精确 > 通配 `*` > 正则 `re:`）。
function previewResolve(mapping: Record<string, string>, model: string): string {
  const input = model.trim()
  if (input === '') return ''
  if (mapping[input] && mapping[input].trim() !== '') return mapping[input].trim()

  const wildcards = Object.entries(mapping)
    .filter(([k, v]) => !k.startsWith('re:') && k.includes('*') && v.trim() !== '')
    .sort(([a], [b]) => {
      const litA = a.replace(/\*/g, '').length
      const litB = b.replace(/\*/g, '').length
      return litB - litA || a.localeCompare(b)
    })
  for (const [pattern, rawTarget] of wildcards) {
    const target = rawTarget.trim()
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '(.*)')
    try {
      const match = new RegExp(`^${escaped}$`).exec(input)
      if (!match) continue
      if (target.includes('*')) {
        let idx = 1
        return target.replace(/\*/g, () => match[idx++] ?? '')
      }
      if (target.includes('$')) {
        return target.replace(/\$(\d+)/g, (_, n: string) => match[Number(n)] ?? '')
      }
      return target
    } catch {
      continue
    }
  }

  const regexes = Object.entries(mapping)
    .filter(([k, v]) => k.startsWith('re:') && k.length > 3 && v.trim() !== '')
    .sort(([a], [b]) => b.length - a.length || a.localeCompare(b))
  for (const [key, rawTarget] of regexes) {
    try {
      const re = new RegExp(key.slice(3))
      if (re.test(input)) return input.replace(re, rawTarget.trim())
    } catch {
      continue
    }
  }
  return input
}

/// 渠道模型映射编辑器：支持精确映射、通配符 `*`（如 `claude-* → us.anthropic.claude-*-v1:0`）与正则 `re:`，附带试算预览。
export function ModelMappingEditor({
  value,
  onChange,
  onValidChange,
}: {
  value: Record<string, string>
  onChange: (next: Record<string, string>) => void
  onValidChange?: (valid: boolean) => void
}) {
  const { t } = useTranslation()
  const { rows, valid, updateRow, removeRow, addRow } = useKeyValueRows({
    value, onChange, onValidChange, parse: (raw) => raw.trim(),
  })
  const [sample, setSample] = useState('')
  const preview = valid && sample.trim() !== '' ? previewResolve(value, sample) : ''

  return (
    <OptionalSection
      id="channel-model-mapping"
      title={t('admin:modelMappingTitle')}
      hint={t('admin:modelMappingHint')}
      defaultOpen={rows.length > 0}
      summary={!valid ? t('admin:channelMappingReview') : rows.length > 0
        ? t('admin:modelMappingCount', { n: rows.length })
        : t('admin:channelOptionsDefault')}
    >
      <div data-slot="model-mapping-editor" className="@container/pair flex min-w-0 flex-col gap-3">
        {rows.map((row, index) => (
          <KeyValuePair
            key={row.id}
            row={row}
            first={index === 0}
            mapping
            name={{
              id: `channel-model-${row.id}-source`,
              label: t('admin:modelMappingSource'),
              placeholder: 'claude-* / re:^gpt-(.+)$',
              error: t(row.duplicate ? 'admin:channelModelDuplicate' : 'admin:channelModelRequired'),
            }}
            value={{
              id: `channel-model-${row.id}-target`,
              label: t('admin:modelMappingTarget'),
              placeholder: 'us.anthropic.claude-*-v1:0',
              error: t('admin:channelTargetRequired'),
            }}
            removeLabel={t('common:delete')}
            updateRow={updateRow}
            removeRow={removeRow}
          />
        ))}

        <div className="flex flex-wrap items-center gap-2 max-md:[&>button]:min-h-11">
          <Button type="button" size="sm" variant="outline" onClick={() => addRow()}>
            <Plus className="h-3.5 w-3.5" />
            {t('admin:modelMappingAdd')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-xs text-muted-foreground"
            onClick={() => addRow('claude-*', 'us.anthropic.claude-*-v1:0')}
          >
            + {t('admin:modelMappingPresetWildcard')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-xs text-muted-foreground"
            onClick={() => addRow('anthropic/*', '*')}
          >
            + {t('admin:modelMappingPresetStripPrefix')}
          </Button>
        </div>

        {rows.length > 0 && (
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="model-mapping-preview">{t('admin:modelMappingPreviewLabel')}</Label>
            <div className="grid grid-cols-1 items-center gap-x-3 gap-y-1.5 @min-[28rem]/pair:grid-cols-2">
              <Input
                id="model-mapping-preview"
                className="min-w-0 max-md:h-11"
                value={sample}
                disabled={!valid}
                placeholder="claude-sonnet-4"
                onChange={(e) => setSample(e.target.value)}
              />
              {preview !== '' && (
                <code
                  data-slot="model-mapping-preview-result"
                  className="flex min-w-0 items-start gap-1.5 font-mono text-[13px] leading-5 text-foreground"
                >
                  <ArrowRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground @max-[28rem]/pair:rotate-90" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{preview}</span>
                </code>
              )}
            </div>
          </div>
        )}
      </div>
    </OptionalSection>
  )
}
