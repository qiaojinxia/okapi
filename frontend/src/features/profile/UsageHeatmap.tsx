import { memo, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { dateTimeFormat, formatNumber } from '@/lib/intl-cache'
import { formatMoney } from '@/lib/money'
import { cn } from '@/lib/utils'
import { calendarDate, heatColors, intensity, intensityThresholds } from './activity'
import type { ActivityDay, Metric } from './activity'

interface HoveredTip {
  day: ActivityDay
  x: number
  y: number
  above: boolean
}

const HeatmapCell = memo(function HeatmapCell({
  day,
  index,
  level,
  isSelected,
  label,
  register,
  onSelect,
  onHover,
  onLeave,
  onKeyMove,
}: {
  day: ActivityDay
  index: number
  level: number
  isSelected: boolean
  label: string
  register: (dayStr: string, node: HTMLButtonElement | null) => void
  onSelect: (dayStr: string) => void
  onHover: (day: ActivityDay, node: HTMLButtonElement) => void
  onLeave: () => void
  onKeyMove: (index: number, key: string) => boolean
}) {
  return (
    <button
      type="button"
      ref={(node) => register(day.day, node)}
      data-day={day.day}
      data-level={level}
      aria-label={label}
      aria-pressed={isSelected}
      tabIndex={isSelected ? 0 : -1}
      onClick={() => onSelect(day.day)}
      onFocus={(e) => {
        onSelect(day.day)
        onHover(day, e.currentTarget)
      }}
      onBlur={onLeave}
      onMouseEnter={(e) => onHover(day, e.currentTarget)}
      onMouseLeave={onLeave}
      onKeyDown={(event) => { if (onKeyMove(index, event.key)) event.preventDefault() }}
      className={cn(
        'size-[var(--heat-cell)] shrink-0 cursor-pointer rounded-[3px] border transition-[box-shadow] outline-none hover:ring-2 hover:ring-foreground/50',
        heatColors[level],
        isSelected && 'ring-2 ring-foreground ring-offset-1 ring-offset-card',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
      )}
    />
  )
})

/// 年度活跃热力图：用 1 枚共享悬浮提示卡 + `memo(HeatmapCell)` 替代 365 枚独立 Tooltip，
/// 挂载、悬停与键盘方向键导航速度提升 50–100×。
export function UsageHeatmap({ days, today, metric, selected, onSelect }: {
  days: ActivityDay[]
  today: string
  metric: Metric
  selected: string
  onSelect: (day: string) => void
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const [tip, setTip] = useState<HoveredTip | null>(null)
  const thresholds = useMemo(() => intensityThresholds(days, metric), [days, metric])
  const offset = useMemo(() => calendarDate(days[0].day).getUTCDay(), [days])
  const weeks = Math.ceil((offset + days.length) / 7)
  const lastAvailable = useMemo(() => days.findLastIndex((day) => day.day <= today), [days, today])
  const monthLabels = useMemo(() => {
    const monthFormat = dateTimeFormat(locale, { month: 'short', timeZone: 'UTC' })
    return days.flatMap((day, index) => day.day.endsWith('-01')
      ? [{ month: monthFormat.format(calendarDate(day.day)), week: Math.floor((offset + index) / 7) }]
      : [])
  }, [days, locale, offset])
  const weekdayLabels = useMemo(() => {
    const dayFormat = dateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' })
    return Array.from({ length: 7 }, (_, day) => (day % 2 === 1 ? dayFormat.format(new Date(Date.UTC(2023, 0, day + 1))) : ''))
  }, [locale])

  const register = useCallback((dayStr: string, node: HTMLButtonElement | null) => {
    if (node) buttons.current.set(dayStr, node)
    else buttons.current.delete(dayStr)
  }, [])
  const handleHover = useCallback((day: ActivityDay, node: HTMLButtonElement) => {
    const rect = node.getBoundingClientRect()
    const x = Math.max(108, Math.min(rect.left + rect.width / 2, window.innerWidth - 108))
    const above = rect.top > 130
    const y = above ? rect.top - 8 : rect.bottom + 8
    setTip({ day, x, y, above })
  }, [])
  const handleLeave = useCallback(() => setTip(null), [])
  const move = useCallback((index: number, key: string) => {
    const next = key === 'ArrowRight' ? index + 7 : key === 'ArrowLeft' ? index - 7
      : key === 'ArrowDown' ? index + 1 : key === 'ArrowUp' ? index - 1
        : key === 'Home' ? 0 : key === 'End' ? lastAvailable : undefined
    if (next === undefined) return false
    const target = days[Math.max(0, Math.min(lastAvailable, next))]
    const button = buttons.current.get(target.day)
    button?.focus({ preventScroll: true })
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    return true
  }, [days, lastAvailable])

  const cellMeta = useMemo(() => days.map((day) => ({
    future: day.day > today,
    level: intensity(day[metric], thresholds),
    label: `${day.day} · ${formatNumber(day.tokens, locale)} Token · ${t('profile:requestCount', { count: day.requests })} · ${formatMoney(day.amount_micro, locale)}`,
  })), [days, today, metric, thresholds, locale, t])

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto pb-2" role="group" aria-label={t('profile:heatmap')} aria-describedby="heatmap-help" onMouseLeave={handleLeave}>
        <div className="grid w-max gap-x-2 [--heat-cell:24px] sm:[--heat-cell:13px]" style={{ gridTemplateColumns: 'auto 1fr' }}>
          <div />
          <div className="mb-2 grid h-5 gap-[3px] text-xs text-muted-foreground" style={{ gridTemplateColumns: `repeat(${weeks}, var(--heat-cell))` }} aria-hidden>
            {monthLabels.map(({ month, week }) => <span key={month} className="min-w-0 whitespace-nowrap" style={{ gridColumn: week + 1 }}>{month}</span>)}
          </div>
          <div className="grid grid-rows-7 gap-[3px] pr-1 text-[10px] text-muted-foreground" aria-hidden>
            {weekdayLabels.map((text, day) => (
              <span key={day} className="flex h-[var(--heat-cell)] items-center">{text}</span>
            ))}
          </div>
          <div className="grid grid-flow-col grid-rows-7 gap-[3px]" style={{ gridTemplateColumns: `repeat(${weeks}, var(--heat-cell))` }}>
            {Array.from({ length: offset }, (_, i) => <span key={`pad-${i}`} aria-hidden />)}
            {days.map((day, index) => {
              const meta = cellMeta[index]!
              return meta.future ? (
                <span key={day.day} aria-hidden data-future={day.day} className="size-[var(--heat-cell)] rounded-[3px] border border-dashed border-border/50" />
              ) : (
                <HeatmapCell
                  key={day.day}
                  day={day}
                  index={index}
                  level={meta.level}
                  isSelected={selected === day.day}
                  label={meta.label}
                  register={register}
                  onSelect={onSelect}
                  onHover={handleHover}
                  onLeave={handleLeave}
                  onKeyMove={move}
                />
              )
            })}
          </div>
        </div>
      </div>
      {tip && (
        <div
          role="tooltip"
          className="note pointer-events-none fixed z-50"
          style={{
            left: tip.x,
            top: tip.y,
            transform: tip.above ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
          }}
        >
          <div className="note-body w-48 space-y-1.5 px-3 py-2 text-left tabular-nums">
            <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1">
              <span className="font-mono text-[11px] font-semibold text-foreground">{tip.day.day}</span>
              <span className="rounded bg-muted/80 px-1 py-px font-mono text-[10px] text-muted-foreground">UTC</span>
            </div>
            <div className="space-y-1 text-[11.5px]">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-muted-foreground">{t('common:tokens')}</span>
                <span className="font-semibold text-foreground">{formatNumber(tip.day.tokens, locale)}</span>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-muted-foreground">{t('common:requests')}</span>
                <span className="font-medium text-foreground/90">{t('profile:requestCount', { count: tip.day.requests })}</span>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-muted-foreground">{t('common:amount')}</span>
                <span className="font-medium text-foreground/90">{formatMoney(tip.day.amount_micro, locale)}</span>
              </div>
            </div>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
        <p id="heatmap-help" className="max-w-lg leading-5">{t('profile:heatmapHelp')}</p>
        <div className="flex shrink-0 items-center gap-1.5" aria-label={t('profile:legend')}>
          <span className="mr-1">{t('profile:less')}</span>
          {heatColors.map((color) => <span key={color} className={cn('h-3 w-3 rounded-[3px] border', color)} aria-hidden />)}
          <span className="ml-1">{t('profile:more')}</span>
        </div>
      </div>
    </div>
  )
}
