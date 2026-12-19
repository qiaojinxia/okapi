import { Plus, Trash2 } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Input, Label } from '@/components/ui/input'

/// 可增删的键值行带一个稳定 id 作 React key、增删改都按 id 定位。用下标作 key 时删掉中间一行，
/// React 会把后一行的 DOM 让给前一行的数据：焦点（刚点的 ×、正在输入的框）跟着落到另一行，
/// 继续打字或回车就改错 / 删错行。
interface KeyValueRow {
  id: number
  name: string
  val: string
}

interface RowProps<T> {
  value: Record<string, T>
  onChange: (next: Record<string, T>) => void
  onValidChange?: (valid: boolean) => void
}

function checkRows(rows: KeyValueRow[], ignoreCase: boolean) {
  const seen = new Set<string>()
  const checked = rows.map(({ id, name, val }) => {
    const key = ignoreCase ? name.trim().toLowerCase() : name.trim()
    const duplicate = seen.has(key)
    if (key) seen.add(key)
    return { id, name, val, duplicate, nameBad: !key || duplicate, valueBad: !val.trim() }
  })
  return { rows: checked, valid: checked.every((r) => !r.nameBad && !r.valueBad) }
}

export function useKeyValueRows<T>({ value, onChange, onValidChange, parse, format = String, ignoreCase = false }: RowProps<T> & {
  parse: (raw: string) => T
  format?: (value: T) => string
  ignoreCase?: boolean
}) {
  const nextId = useRef(0)
  const [{ rows, valid }, setDraft] = useState(() => checkRows(
    Object.entries(value).map(([name, v]) => ({ id: nextId.current++, name, val: format(v) })), ignoreCase,
  ))
  useLayoutEffect(() => { onValidChange?.(valid) }, [onValidChange, valid])

  const commit = (next: KeyValueRow[]) => {
    const checked = checkRows(next, ignoreCase)
    setDraft(checked)
    if (!checked.valid) return
    const result = Object.fromEntries(next.map(({ name, val }) => {
      const key = name.trim()
      const unchanged = Object.hasOwn(value, key) && format(value[key]) === val
      return [key, unchanged ? value[key] : parse(val)] as const
    }))
    if (JSON.stringify(result) !== JSON.stringify(value)) onChange(result)
  }
  const updateRow = (id: number, patch: Partial<KeyValueRow>) =>
    commit(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  const removeRow = (id: number) => commit(rows.filter((row) => row.id !== id))
  const addRow = (name = '', val = '') => commit([...rows, { id: nextId.current++, name, val }])
  return { rows, valid, updateRow, removeRow, addRow }
}

function parseInjectValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

export function ExtraHeadersEditor(props: RowProps<string>) {
  const draft = useKeyValueRows({ ...props, parse: String, ignoreCase: true })
  return <RequestFields {...draft} headers />
}

export function InjectFieldsEditor(props: RowProps<unknown>) {
  const draft = useKeyValueRows({ ...props, parse: parseInjectValue, format: JSON.stringify })
  return <RequestFields {...draft} headers={false} />
}

function RequestFields({ headers, rows, updateRow, removeRow, addRow }: ReturnType<typeof useKeyValueRows> & { headers: boolean }) {
  const { t } = useTranslation()
  const title = t(headers ? 'admin:extraHeaders' : 'admin:injectFields')
  const valueLabel = t(headers ? 'admin:channelHeaderValue' : 'admin:channelFieldValue')
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Label className="text-[13px] text-foreground">{title}</Label>
        <p className="text-xs leading-5 text-muted-foreground">{t(headers ? 'admin:extraHeadersHint' : 'admin:injectFieldsHint')}</p>
      </div>
      {rows.map((row) => {
        const id = `channel-${headers ? 'header' : 'inject'}-${row.id}`
        const nameError = row.duplicate
          ? t(headers ? 'admin:channelHeaderDuplicate' : 'admin:channelInjectDuplicate')
          : t(headers ? 'admin:channelHeaderRequired' : 'admin:channelInjectRequired')
        return (
          <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 rounded-lg border border-border/60 bg-card/70 p-1.5">
            <Input
              size={headers ? 'sm' : 'default'}
              className="h-8 min-w-0 border-transparent bg-transparent shadow-none"
              value={row.name}
              placeholder={headers ? 'OpenAI-Organization' : 'temperature'}
              aria-label={t(headers ? 'admin:channelHeaderName' : 'admin:channelFieldName')}
              aria-invalid={row.nameBad}
              aria-describedby={row.nameBad ? `${id}-name` : undefined}
              onChange={(e) => updateRow(row.id, { name: e.target.value })}
            />
            <Input
              size={headers ? 'sm' : 'default'}
              className="h-8 min-w-0 border-transparent bg-transparent shadow-none"
              value={row.val}
              placeholder={headers ? 'org-…' : '0.2 or "forced"'}
              aria-label={valueLabel}
              aria-invalid={row.valueBad}
              aria-describedby={row.valueBad ? `${id}-value` : undefined}
              onChange={(e) => updateRow(row.id, { val: e.target.value })}
            />
            <IconButton icon={Trash2} variant="destructive" label={t('common:removeTag', { tag: row.name.trim() || title })} onClick={() => removeRow(row.id)} />
            {(row.nameBad || row.valueBad) && (
              <p role="alert" className="col-span-full flex flex-col text-xs leading-5 text-destructive-ink">
                {row.nameBad && <span id={`${id}-name`}>{nameError}</span>}
                {row.valueBad && <span id={`${id}-value`}>{headers ? t('admin:channelHeaderValueRequired') : t('admin:settingRequired', { field: valueLabel })}</span>}
              </p>
            )}
          </div>
        )
      })}
      <Button type="button" size="sm" variant="outline" className="self-start" onClick={() => addRow()}>
        <Plus className="h-3.5 w-3.5" />
        {t(headers ? 'admin:extraHeadersAdd' : 'admin:injectFieldsAdd')}
      </Button>
    </div>
  )
}
