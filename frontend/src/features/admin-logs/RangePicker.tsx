import { useTranslation } from 'react-i18next'
import { DateFilterBar } from '@/components/date-filter-bar'
import { DateTimeRangePicker } from '@/components/ui/date-range'
import { validRange } from './search'
import type { Draft } from './search'

/// 时间窗：四档相对预设（1h 排障、24h 日常、7d 周报、30d 月度）+ 绝对起止
/// （对账"某一天的账"）。两者互斥：填了起止预设全部熄灭；点预设清空起止。
/// 起止不做输入即查——两个时间要一起填完才有意义，回车或点"应用区间"才提交。
export function RangePicker({
  draft,
  onPreset,
  onApplyRange,
}: {
  draft: Draft
  onPreset: (h: number) => void
  onApplyRange: (from: string, to: string) => void
}) {
  const { t } = useTranslation()
  const options = [
    { value: 1, label: t('admin:logsHours1') },
    { value: 24, label: t('admin:logsHours24') },
    { value: 168, label: t('admin:logsHours168') },
    { value: 720, label: t('admin:logsHours720') },
  ]
  const absolute = draft.from !== ''
  return (
    <DateFilterBar
      regionLabel={t('admin:logsRange')}
      ariaLabel={t('admin:logsRange')}
      // 绝对区间生效时没有预设被选中：传一个不存在的值让全部熄灭
      value={absolute ? -1 : draft.hours}
      onChange={onPreset}
      options={options}
      custom={
        <DateTimeRangePicker
          value={{ from: draft.from, to: draft.to }}
          onApply={(next) => onApplyRange(next.from, next.to)}
          onClear={() => onApplyRange('', '')}
          fromId="logs-from"
          toId="logs-to"
          fromLabel={t('admin:logsFrom')}
          toLabel={t('admin:logsTo')}
          label={t('admin:logsCustomRange')}
          applyLabel={t('admin:logsApplyRange')}
          untilNowLabel={t('admin:logsUntilNow')}
          hint={t('admin:logsLocalTime')}
          invalidMessage={t('admin:logsInvalidRange')}
          step="0.001"
          isValid={range => validRange({ ...draft, ...range })}
        />
      }
    />
  )
}
