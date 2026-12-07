import type { ReactNode } from 'react'
import { Segmented } from '@/components/ui/segmented'
import type { SegmentedOption } from '@/components/ui/segmented'
import { cn } from '@/lib/utils'

/// 统一时间窗筛选条：预设分段选择器（统一 `size="field"`，桌面 36px / 移动端 44px）+ 可选自定义日期 / 时间弹出框。
/// 让总览、用量分析、服务质量、经营报表、全站日志、审计日志保持一致的高度、视觉层级与交互节奏。
export function DateFilterBar<T extends string | number>({
  options,
  value,
  onChange,
  ariaLabel,
  regionLabel,
  between,
  custom,
  className,
}: {
  options: SegmentedOption<T>[]
  value: T
  onChange: (value: T) => void
  /// 分段控件的 group 名称。
  ariaLabel: string
  /// 给了则渲染 `<section aria-label={regionLabel}>`；不给则渲染普通 `<div>`，避免改变页面 landmark 顺序。
  regionLabel?: string
  /// 预设分段与自定义触发器之间的辅助控件（如管理总览的统计口径问号提示）。
  between?: ReactNode
  /// 自定义日期或精确时间范围弹出框（`DateRangePicker` 或 `DateTimeRangePicker`）。
  custom?: ReactNode
  className?: string
}) {
  const cls = cn('flex min-w-0 max-w-full flex-wrap items-center gap-2', className)
  const content = (
    <>
      <Segmented size="field" ariaLabel={ariaLabel} value={value} onChange={onChange} options={options} />
      {between}
      {custom}
    </>
  )
  if (regionLabel) {
    return (
      <section data-slot="date-filter-bar" aria-label={regionLabel} className={cls}>
        {content}
      </section>
    )
  }
  return (
    <div data-slot="date-filter-bar" className={cls}>
      {content}
    </div>
  )
}
