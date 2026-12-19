import { ArrowRight, Plus, Trash2 } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Input, Label } from '@/components/ui/input'
import { cn } from '@/lib/utils'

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

type RowDraft = ReturnType<typeof useKeyValueRows>

interface PairField {
  id: string
  label: string
  placeholder: string
  error: string
}

export function KeyValuePair({ row, first, name, value, mapping, removeLabel, updateRow, removeRow }: Pick<RowDraft, 'updateRow' | 'removeRow'> & {
  row: RowDraft['rows'][number]
  first: boolean
  name: PairField
  value: PairField
  mapping?: boolean
  removeLabel: string
}) {
  return (
    <div
      data-slot={mapping ? 'model-mapping-row' : 'request-field-row'}
      className={cn(
        'grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 @min-[28rem]/pair:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]',
        !first && '@min-[28rem]/pair:[&>label]:hidden',
      )}
    >
      <Label htmlFor={`${name.id}-input`} className="col-start-1 row-start-1 @min-[28rem]/pair:mb-1.5">{name.label}</Label>
      <Input
        id={`${name.id}-input`}
        className="min-w-0 max-md:h-11 @max-[28rem]/pair:col-span-full @min-[28rem]/pair:col-start-1 @min-[28rem]/pair:row-start-2"
        value={row.name}
        placeholder={name.placeholder}
        aria-label={name.label}
        aria-invalid={row.nameBad}
        aria-describedby={row.nameBad ? name.id : undefined}
        onChange={(e) => updateRow(row.id, { name: e.target.value })}
      />
      {row.nameBad && (
        <span id={name.id} role="alert" className="mt-1.5 self-start text-xs leading-5 text-destructive-ink @max-[28rem]/pair:col-span-full @min-[28rem]/pair:col-start-1 @min-[28rem]/pair:row-start-3">
          {name.error}
        </span>
      )}
      <Label htmlFor={`${value.id}-input`} className="mb-1.5 flex items-center gap-1.5 @max-[28rem]/pair:col-span-full @max-[28rem]/pair:mt-3 @min-[28rem]/pair:col-start-2 @min-[28rem]/pair:row-start-1">
        {mapping && <ArrowRight aria-hidden className="size-3.5 shrink-0 @max-[28rem]/pair:rotate-90" />}
        {value.label}
      </Label>
      <Input
        id={`${value.id}-input`}
        className="min-w-0 max-md:h-11 @max-[28rem]/pair:col-span-full @min-[28rem]/pair:col-start-2 @min-[28rem]/pair:row-start-2"
        value={row.val}
        placeholder={value.placeholder}
        aria-label={value.label}
        aria-invalid={row.valueBad}
        aria-describedby={row.valueBad ? value.id : undefined}
        onChange={(e) => updateRow(row.id, { val: e.target.value })}
      />
      {row.valueBad && (
        <span id={value.id} role="alert" className="mt-1.5 self-start text-xs leading-5 text-destructive-ink @max-[28rem]/pair:col-span-full @min-[28rem]/pair:col-start-2 @min-[28rem]/pair:row-start-3">
          {value.error}
        </span>
      )}
      <div className="col-start-2 row-start-1 flex @min-[28rem]/pair:col-start-3 @min-[28rem]/pair:row-start-2">
        <IconButton icon={Trash2} variant="destructive" className="md:size-9" label={removeLabel} onClick={() => removeRow(row.id)} />
      </div>
    </div>
  )
}

function RequestFields({ headers, rows, updateRow, removeRow, addRow }: RowDraft & { headers: boolean }) {
  const { t } = useTranslation()
  const title = t(headers ? 'admin:extraHeaders' : 'admin:injectFields')
  const valueLabel = t(headers ? 'admin:channelHeaderValue' : 'admin:channelFieldValue')
  return (
    <div className="@container/pair flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Label className="text-[13px] text-foreground">{title}</Label>
        <p className="text-xs leading-5 text-muted-foreground">{t(headers ? 'admin:extraHeadersHint' : 'admin:injectFieldsHint')}</p>
      </div>
      {rows.map((row, index) => {
        const id = `channel-${headers ? 'header' : 'inject'}-${row.id}`
        return (
          <KeyValuePair
            key={row.id}
            row={row}
            first={index === 0}
            name={{
              id: `${id}-name`,
              label: t(headers ? 'admin:channelHeaderName' : 'admin:channelFieldName'),
              placeholder: headers ? 'OpenAI-Organization' : 'temperature',
              error: row.duplicate
                ? t(headers ? 'admin:channelHeaderDuplicate' : 'admin:channelInjectDuplicate')
                : t(headers ? 'admin:channelHeaderRequired' : 'admin:channelInjectRequired'),
            }}
            value={{
              id: `${id}-value`,
              label: valueLabel,
              placeholder: headers ? 'org-…' : '0.2 or "forced"',
              error: headers ? t('admin:channelHeaderValueRequired') : t('admin:settingRequired', { field: valueLabel }),
            }}
            removeLabel={t('common:removeTag', { tag: row.name.trim() || title })}
            updateRow={updateRow}
            removeRow={removeRow}
          />
        )
      })}
      <Button type="button" size="sm" variant="outline" className="self-start max-md:min-h-11" onClick={() => addRow()}>
        <Plus className="h-3.5 w-3.5" />
        {t(headers ? 'admin:extraHeadersAdd' : 'admin:injectFieldsAdd')}
      </Button>
    </div>
  )
}
