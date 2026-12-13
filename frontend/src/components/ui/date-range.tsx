import { CalendarDays, ChevronDown } from 'lucide-react'
import { useState } from 'react'
import type { ButtonHTMLAttributes, KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from './button'
import { Calendar, dayCount, isDay } from './calendar'
import { Field } from './field'
import { Input, inputClass } from './input'
import { Popover } from './popover'
import { cn } from '@/lib/utils'

export interface DateRange { start: string; end: string }
export interface DateTimeRange { from: string; to: string }

const EARLIEST = '1970-01-01'
const MAX_DAYS = 366

/// 范围合法：两端是真实日期、不晚于 today、不早于 1970、终点不早于起点、不超过 366 天。
export function validRange(range: DateRange, today: string): boolean {
  const { start, end } = range
  if (!isDay(start) || !isDay(end)) return false
  return end <= today && start >= EARLIEST && end >= start && dayCount(start, end) <= MAX_DAYS
}

/// 精确时间范围合法：起点为有效日期时间；终点可留空（表示至今），填写时不得早于起点。
export function validDateTimeRange(range: DateTimeRange): boolean {
  if (!range.from) return false
  const from = Date.parse(range.from)
  if (!Number.isFinite(from)) return false
  if (!range.to) return true
  const to = Date.parse(range.to)
  return Number.isFinite(to) && to >= from
}

/// 压缩展示 `datetime-local` 值：`2026-09-10T08:00:00.000` → `2026-09-10 08:00`；非零秒才保留 `:ss`。
function formatDateTimeLabel(value: string): string {
  const plain = value.replace('T', ' ')
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})(?::(\d{2}))?(?:\.(\d+))?$/.exec(plain)
  if (!match) return plain
  const [, hm, sec, ms] = match
  const hasSec = Boolean(sec && sec !== '00')
  const hasMs = Boolean(ms && /[1-9]/.test(ms))
  if (hasSec || hasMs) return `${hm}:${sec ?? '00'}`
  return hm
}

const TRIGGER =
  'inline-flex h-11 md:h-9 min-w-0 max-w-full items-center gap-2 rounded-lg border border-control-border bg-card px-3 text-sm font-medium text-foreground shadow-control transition-[color,background-color,border-color] duration-150 hover:border-muted-foreground/50 hover:bg-accent/55 focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring aria-expanded:border-primary aria-expanded:text-primary-ink'

const POPOVER_FOOTER =
  'sticky bottom-0 z-10 flex items-center justify-end gap-2 border-t border-border bg-popover px-3 py-2.5'

/// 日期弹出框的触发按钮：日历图标 + 一句文字（没选时是「自定义日期 / 自定义时间」，选了是起止）。
/// `active` = 已经按自定义区间在过滤，按钮轻染一层低饱和主色提示。
export function DateTrigger({ active = false, className, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        TRIGGER,
        active && 'border-primary-subtle-border bg-primary-subtle text-primary-ink hover:border-primary-soft-border hover:bg-primary-soft',
        className,
      )}
    >
      <CalendarDays aria-hidden className={cn('size-4 shrink-0', active ? 'text-primary' : 'text-muted-foreground')} />
      <span className={cn('truncate', active && 'tabular-nums')}>{children}</span>
    </button>
  )
}

/// 弹出框里的内容：起止两个日期输入 + 月历范围点选，应用 / 取消。
/// 点选的顺序：第一下落起点（并清掉终点），第二下落终点；点在起点之前就重新当起点。
/// 输入框与月历是同一份草稿的两种写法——敲输入框月历翻到那一天，点月历输入框跟着变。
function RangePanel({ today, draft, onDraft, onSubmit, onCancel, submitLabel, onClear }: {
  today: string
  draft: DateRange
  onDraft: (range: DateRange) => void
  onSubmit: () => void
  onCancel: () => void
  submitLabel: string
  /// 给了才显示「清除」：把范围清空。
  onClear?: () => void
}) {
  const { t } = useTranslation()
  const [phase, setPhase] = useState<'start' | 'end'>('start')
  const valid = validRange(draft, today)
  const pick = (day: string) => {
    if (phase === 'end' && isDay(draft.start) && day >= draft.start) {
      onDraft({ start: draft.start, end: day })
      setPhase('start')
    } else {
      onDraft({ start: day, end: '' })
      setPhase('end')
    }
  }
  const type = (field: keyof DateRange, value: string) => {
    onDraft({ ...draft, [field]: value })
    setPhase('start')
  }
  return (
    <form
      className="flex w-[min(19rem,calc(100dvw-1.25rem))] flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        if (valid) onSubmit()
      }}
    >
      <div className="grid gap-3 p-3">
        <div className="grid grid-cols-2 gap-2">
          {(['start', 'end'] as const).map((field) => (
            <label key={field} className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
              {t(`charts:range_${field}`)}
              <input
                type="date"
                value={draft[field]}
                min={EARLIEST}
                max={today}
                onChange={(event) => type(field, event.target.value)}
                // 日历图标藏掉：弹出框里已经有月历，不要再从输入框里弹出第二层原生日历
                className={cn(
                  inputClass,
                  'h-9 w-full min-w-0 px-2 text-base tabular-nums text-foreground md:text-sm dark:[color-scheme:dark] [&::-webkit-calendar-picker-indicator]:hidden',
                )}
              />
            </label>
          ))}
        </div>
        <Calendar today={today} mode="range" start={draft.start} end={draft.end} onPick={pick} className="w-full" />
        <p className="text-xs leading-5 text-muted-foreground">{t('charts:rangeHint')}</p>
      </div>
      {/* 窗口放不下整块浮层时浮层自己滚动；操作按钮钉在底部，不用先滚到底才找得到「应用」 */}
      <div className={POPOVER_FOOTER}>
        {onClear !== undefined && (
          <Button type="button" variant="ghost" size="sm" className="mr-auto text-muted-foreground" onClick={onClear}>
            {t('common:clear')}
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>{t('common:cancel')}</Button>
        <Button type="submit" size="sm" disabled={!valid}>{submitLabel}</Button>
      </div>
    </form>
  )
}

/// 自定义日期：页面上只有一个触发按钮（没选时写「自定义日期」，选了写起止日期），
/// 点开是弹出框，应用才生效——不再把日期输入展开在页面里挤开版面。
export function DateRangePicker({ today, value, onApply, onClear, align, className }: {
  today: string
  value: DateRange | null
  onApply: (range: DateRange) => void
  /// 给了且当前处于自定义区间时，浮层左下角显示「清空」按钮。
  onClear?: () => void
  align?: 'start' | 'end'
  className?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const start = value?.start ?? today
  const end = value?.end ?? today
  const [draft, setDraft] = useState<DateRange>({ start, end })
  // 每次打开都从当前已应用的范围开始：上次没应用的草稿、以及地址前进 / 后退带来的变化都不残留
  const change = (next: boolean) => {
    if (next) setDraft({ start, end })
    setOpen(next)
  }
  return (
    <Popover
      open={open}
      onOpenChange={change}
      align={align}
      className="p-0"
      label={t('charts:customRange')}
      trigger={<DateTrigger active={value !== null} className={className}>{value ? `${value.start} — ${value.end}` : t('charts:customRange')}</DateTrigger>}
    >
      {({ close }) => (
        <RangePanel
          today={today}
          draft={draft}
          onDraft={setDraft}
          submitLabel={t('charts:applyRange')}
          onCancel={close}
          onClear={value !== null && onClear !== undefined ? () => {
            onClear()
            close()
          } : undefined}
          onSubmit={() => {
            onApply(draft)
            close()
          }}
        />
      )}
    </Popover>
  )
}

/// 提取 `YYYY-MM-DD` 日期部分（供精确时间选择器与月历联动）。
function extractDay(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim())
  return match ? match[1] : ''
}

function localToday(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/// 自定义精确时间区间（如全站日志、审计日志）：同款 `DateTrigger` + `Popover` + 月历联动 + 底部固定操作栏，
/// 每次打开以当前已生效起止为草稿，Esc / 点外面 / 取消自动丢弃未提交输入。
export function DateTimeRangePicker({
  value,
  onApply,
  onClear,
  fromId,
  toId,
  fromLabel,
  toLabel,
  label,
  applyLabel,
  untilNowLabel,
  hint,
  invalidMessage,
  step,
  isValid = validDateTimeRange,
  align,
  className,
}: {
  value: DateTimeRange
  onApply: (range: DateTimeRange) => void
  onClear?: () => void
  fromId: string
  toId: string
  fromLabel: string
  toLabel: string
  label: string
  applyLabel: string
  untilNowLabel: string
  hint: string
  invalidMessage: string
  step?: string | number
  isValid?: (range: DateTimeRange) => boolean
  align?: 'start' | 'end'
  className?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<DateTimeRange>(value)
  const [phase, setPhase] = useState<'start' | 'end'>('start')
  const active = value.from !== ''
  const change = (next: boolean) => {
    if (next) {
      setDraft({ from: value.from, to: value.to })
      setPhase('start')
    }
    setOpen(next)
  }
  const valid = isValid(draft)
  const today = localToday()
  const fromDay = extractDay(draft.from)
  const toDay = extractDay(draft.to)
  const pickDay = (day: string) => {
    if (phase === 'end' && isDay(fromDay) && day >= fromDay) {
      setDraft((prev) => ({ ...prev, to: `${day}T23:59` }))
      setPhase('start')
    } else {
      setDraft({ from: `${day}T00:00`, to: '' })
      setPhase('end')
    }
  }
  const triggerText = active
    ? `${formatDateTimeLabel(value.from)} — ${value.to ? formatDateTimeLabel(value.to) : untilNowLabel}`
    : label
  return (
    <Popover
      open={open}
      onOpenChange={change}
      align={align}
      className="p-0"
      label={label}
      trigger={<DateTrigger active={active} className={className}>{triggerText}</DateTrigger>}
    >
      {({ close }) => {
        const submit = () => {
          if (!valid) return
          onApply(draft)
          close()
        }
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          }
        }
        return (
          <form
            className="flex w-[min(34rem,calc(100dvw-1rem))] flex-col"
            onSubmit={(event) => {
              event.preventDefault()
              submit()
            }}
          >
            <div className="grid gap-3 p-3">
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <Field label={fromLabel} htmlFor={fromId}>
                  <Input
                    id={fromId}
                    type="datetime-local"
                    step={step}
                    className="h-11 min-w-0 w-full px-2.5 text-base tabular-nums md:h-9 md:text-xs dark:[color-scheme:dark] [&::-webkit-calendar-picker-indicator]:hidden"
                    aria-label={fromLabel}
                    value={draft.from}
                    onChange={(event) => {
                      setDraft((prev) => ({ ...prev, from: event.target.value }))
                      setPhase('start')
                    }}
                    onKeyDown={onKeyDown}
                  />
                </Field>
                <Field label={toLabel} htmlFor={toId}>
                  <Input
                    id={toId}
                    type="datetime-local"
                    step={step}
                    className="h-11 min-w-0 w-full px-2.5 text-base tabular-nums md:h-9 md:text-xs dark:[color-scheme:dark] [&::-webkit-calendar-picker-indicator]:hidden"
                    aria-label={toLabel}
                    value={draft.to}
                    onChange={(event) => {
                      setDraft((prev) => ({ ...prev, to: event.target.value }))
                      setPhase('start')
                    }}
                    onKeyDown={onKeyDown}
                  />
                </Field>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-2.5">
                <Calendar today={today} mode="range" start={fromDay} end={toDay} onPick={pickDay} className="mx-auto w-full max-w-[19rem]" />
              </div>
              <p className="text-xs leading-5 text-muted-foreground">{hint}</p>
              {(draft.from || draft.to) && !valid && (
                <p role="alert" className="text-xs text-destructive-ink">{invalidMessage}</p>
              )}
            </div>
            <div className={POPOVER_FOOTER}>
              {active && onClear !== undefined && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="mr-auto text-muted-foreground"
                  onClick={() => {
                    onClear()
                    close()
                  }}
                >
                  {t('common:clear')}
                </Button>
              )}
              <Button type="button" variant="outline" size="sm" onClick={close}>{t('common:cancel')}</Button>
              <Button type="submit" size="sm" disabled={!valid}>{applyLabel}</Button>
            </div>
          </form>
        )
      }}
    </Popover>
  )
}

/// 表单里的日期范围字段：像输入框一样占满一格，点开弹出框选好点「确定」写回表单草稿
/// （表单自己再统一应用）。两端都空 = 不指定日期，由表单的其他条件决定窗口。
export function DateRangeField({ today, value, onChange, placeholder, label, id, className }: {
  today: string
  value: { start: string; end: string }
  onChange: (range: DateRange) => void
  /// 没选日期时按钮上写什么。
  placeholder: string
  /// 弹出框的可访问名称。
  label: string
  id?: string
  className?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<DateRange>(value)
  const text = value.start !== '' && value.end !== '' ? `${value.start} — ${value.end}` : value.start !== '' ? `${value.start} —` : value.end !== '' ? `— ${value.end}` : ''
  const change = (next: boolean) => {
    if (next) setDraft(value)
    setOpen(next)
  }
  return (
    <Popover
      open={open}
      onOpenChange={change}
      className="p-0"
      label={label}
      trigger={
        <button id={id} type="button" aria-label={`${label} ${text === '' ? placeholder : text}`} className={cn(TRIGGER, 'w-full justify-between font-normal', className)}>
          <span className="flex min-w-0 items-center gap-2">
            <CalendarDays aria-hidden className={cn('size-4 shrink-0', text !== '' ? 'text-primary' : 'text-muted-foreground')} />
            <span className={cn('truncate', text === '' ? 'text-muted-foreground' : 'font-medium tabular-nums')}>{text === '' ? placeholder : text}</span>
          </span>
          <ChevronDown
            aria-hidden
            className={cn(
              'size-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.2,0,0,1)]',
              open && 'rotate-180',
            )}
          />
        </button>
      }
    >
      {({ close }) => (
        <RangePanel
          today={today}
          draft={draft}
          onDraft={setDraft}
          submitLabel={t('charts:rangeConfirm')}
          onCancel={close}
          onClear={text === '' ? undefined : () => {
            onChange({ start: '', end: '' })
            close()
          }}
          onSubmit={() => {
            onChange(draft)
            close()
          }}
        />
      )}
    </Popover>
  )
}
