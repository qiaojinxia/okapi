import { ArrowRight, Plus, Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input, Label } from '@/components/ui/input'

interface StatusRow {
  id: number
  from: string
  to: string
}

export function validErrorStatus(raw: string) {
  return /^[45]\d{2}$/.test(raw.trim())
}

function checkRows(rows: StatusRow[]) {
  const sources = new Set<string>()
  const checked = rows.map((row) => {
    const from = row.from.trim()
    const fromBad = !validErrorStatus(from)
    const duplicate = sources.has(from)
    if (!fromBad) sources.add(from)
    return { ...row, fromBad, duplicate, toBad: !validErrorStatus(row.to) }
  })
  return { rows: checked, valid: checked.every((r) => !r.fromBad && !r.duplicate && !r.toBad) }
}

/// 渠道级上游错误状态码归一化映射（`settings.status_code_mapping`）。
/// 仅重写返回给客户端的 HTTP 状态码，不改动内部重试/冷却状态机与请求日志记录的真实上游状态码。
export function StatusCodeMappingEditor({
  value,
  onChange,
  onValidChange,
}: {
  value: Record<string, number>
  onChange: (next: Record<string, number>) => void
  onValidChange: (valid: boolean) => void
}) {
  const { t } = useTranslation()
  const seq = useRef(0)
  const [rows, setRows] = useState(() => checkRows(
    Object.entries(value).map(([from, to]) => ({ id: seq.current++, from, to: String(to) })),
  ).rows)

  const commit = (next: StatusRow[]) => {
    const checked = checkRows(next)
    setRows(checked.rows)
    onValidChange(checked.valid)
    if (checked.valid) onChange(Object.fromEntries(next.map((r) => [r.from.trim(), Number(r.to)])))
  }

  const updateRow = (id: number, patch: Partial<StatusRow>) =>
    commit(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)))

  const removeRow = (id: number) => commit(rows.filter((r) => r.id !== id))

  const addRow = (from = '', to = '') => commit([...rows, { id: seq.current++, from, to }])

  return (
    <div data-slot="status-code-mapping-editor" className="flex flex-col gap-3 border-t border-border/60 pt-4">
      <div className="flex flex-col gap-1">
        <Label className="text-[13px] text-foreground">{t('admin:statusCodeMapping')}</Label>
        <p className="text-xs leading-5 text-muted-foreground">{t('admin:statusCodeMappingHint')}</p>
      </div>

      {rows.map((row) => {
        const { fromBad, toBad, duplicate } = row
        const errorId = `channel-status-${row.id}-error`
        const duplicateId = `channel-status-${row.id}-duplicate`
        return (
          <div
            key={row.id}
            data-slot="status-code-mapping-row"
            className="grid grid-cols-[minmax(0,7rem)_auto_minmax(0,7rem)_1fr] items-center gap-2 rounded-lg border border-border/65 bg-card/75 p-2"
          >
            <Input
              className="h-8 min-w-0 font-mono text-base md:text-xs"
              inputMode="numeric"
              value={row.from}
              aria-invalid={fromBad || duplicate}
              aria-describedby={duplicate ? duplicateId : fromBad ? errorId : undefined}
              placeholder="503"
              aria-label={t('admin:statusCodeMappingFrom')}
              onChange={(e) => updateRow(row.id, { from: e.target.value })}
            />
            <ArrowRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <Input
              className="h-8 min-w-0 font-mono text-base md:text-xs"
              inputMode="numeric"
              value={row.to}
              aria-invalid={toBad}
              aria-describedby={toBad ? errorId : undefined}
              placeholder="429"
              aria-label={t('admin:statusCodeMappingTo')}
              onChange={(e) => updateRow(row.id, { to: e.target.value })}
            />
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="ml-auto h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive-ink"
              aria-label={t('common:delete')}
              onClick={() => removeRow(row.id)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
            {(fromBad || toBad || duplicate) && (
              <p role="alert" className="col-span-full flex flex-col text-xs leading-5 text-destructive-ink">
                {duplicate && <span id={duplicateId}>{t('admin:channelMappingDuplicate')}</span>}
                {(fromBad || toBad) && <span id={errorId}>{t('admin:channelHttpStatusInvalid')}</span>}
              </p>
            )}
          </div>
        )
      })}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => addRow()}>
          <Plus className="h-3.5 w-3.5" />
          {t('admin:statusCodeMappingAdd')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="text-xs text-muted-foreground"
          onClick={() => addRow('503', '429')}
        >
          + 503 → 429
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="text-xs text-muted-foreground"
          onClick={() => addRow('500', '502')}
        >
          + 500 → 502
        </Button>
      </div>
    </div>
  )
}
