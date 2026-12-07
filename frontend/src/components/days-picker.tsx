import { useTranslation } from 'react-i18next'
import { DateFilterBar } from '@/components/date-filter-bar'
import { DateRangePicker } from '@/components/ui/date-range'
import type { DateRange } from '@/components/ui/date-range'

/// 统一时间窗选择（1 / 7 / 30 天 + 可选自定义日期范围），与总览页及日志页共用同一套视觉与 36px 基线。
export function DaysPicker({
  days,
  onPick,
  range,
  today,
  onRange,
  onClearRange,
  align = 'end',
}: {
  days: number
  onPick: (d: number) => void
  range?: DateRange | null
  today?: string
  onRange?: (range: DateRange) => void
  onClearRange?: () => void
  align?: 'start' | 'end'
}) {
  const { t } = useTranslation()
  return (
    <DateFilterBar
      ariaLabel={t('charts:period')}
      value={range ? 0 : days}
      onChange={onPick}
      options={[1, 7, 30].map((d) => ({ value: d, label: t('admin:lastDays', { days: d }) }))}
      custom={
        onRange && today ? (
          <DateRangePicker
            today={today}
            value={range ?? null}
            onApply={onRange}
            onClear={onClearRange}
            align={align}
          />
        ) : undefined
      }
    />
  )
}
