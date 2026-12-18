import { Link } from '@tanstack/react-router'
import { ArrowUpRight, CircleHelp, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { DateFilterBar } from '@/components/date-filter-bar'
import { Button, buttonVariants } from '@/components/ui/button'
import { DateRangePicker, DateTrigger } from '@/components/ui/date-range'
import type { DateRange } from '@/components/ui/date-range'
import { Tooltip } from '@/components/ui/tooltip'
import { HealthSummary } from './AttentionCard'
import { LiveStatus } from './LiveStatus'
import { dashboardSearch } from './period'

/// 页头：标题与周期操作同一行，状态副行（统计日历、实时流量、服务健康）独占下一行。
/// 日历日期来自服务端（不是浏览器的日期），实时和健康是当前状态，不随历史日期切换。
/// 副行独占整行而不和工具栏挤同一列：数据到达后三段文字变长，挤在一列时会折成两行把下面整页推下去；
/// 自定义日期按钮在 `today` 到达前先放一个禁用的占位，工具栏宽度从第一帧起就不变。
/// 各段状态以固定间距分隔而不再插独立圆点，避免窄宽折行时行首出现孤立标点。
export function DashboardHeader({ title, presetDays, range, calendar, today, updating, refreshing, onRefresh, onPeriod, onRange }: {
  title: string
  presetDays: number
  range: DateRange | null
  calendar?: { start: string; end: string; timezone: string }
  today?: string
  updating?: string
  refreshing: boolean
  onRefresh: () => void
  onPeriod: (days: number) => void
  onRange: (range: DateRange) => void
}) {
  const { t } = useTranslation()
  return <header data-slot="dashboard-header" className="flex flex-wrap items-center gap-x-4 gap-y-2 max-sm:gap-x-2 max-sm:gap-y-1">
    <h1 className="flex-1 text-xl leading-7 font-semibold tracking-tight text-balance sm:min-w-[16rem]">{title}</h1>
    <div className="contents sm:flex sm:min-w-0 sm:max-w-full sm:flex-wrap sm:items-center sm:gap-2">
      <div className="flex shrink-0 items-center gap-2">
        <Button variant="outline" size="icon" loading={refreshing} aria-label={t('common:refresh')} title={t('common:refresh')} onClick={onRefresh} className="size-11 rounded-lg md:size-9">
          {!refreshing && <RefreshCw className="h-[15px] w-[15px]" />}
        </Button>
        <Link to="/admin/stats" search={dashboardSearch(presetDays, range)} disabled={!!updating} className={buttonVariants({ variant: 'outline', className: 'h-11 gap-1.5 max-sm:px-2 max-sm:text-[13px] md:h-9 aria-disabled:pointer-events-none aria-disabled:opacity-50' })}>
          {t('admin:dashboardAnalyze')}<ArrowUpRight className="h-[13px] w-[13px] text-muted-foreground" />
        </Link>
      </div>
      <DateFilterBar
        className="max-sm:w-full max-sm:gap-1 max-sm:[&_[role=group]_button]:px-2 max-sm:[&_[aria-haspopup=dialog]]:px-2"
        ariaLabel={t('charts:period')}
        value={range ? 'custom' : String(presetDays)}
        onChange={(value) => onPeriod(Number(value))}
        options={[1, 7, 30].map((value) => ({ value: String(value), label: value === 1 ? t('admin:kpiToday') : t('admin:lastDays', { days: value }) }))}
        between={
          <Tooltip openOnClick side="bottom" content={t('admin:dashboardPeriodHint')}>
            <button type="button" aria-label={t('admin:dashboardScope')} className="flex size-11 items-center justify-center rounded-lg text-muted-foreground hover:bg-primary-subtle hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:size-9"><CircleHelp aria-hidden className="h-4 w-4" /></button>
          </Tooltip>
        }
        custom={today
          ? <DateRangePicker today={today} value={range} onApply={onRange} onClear={() => onPeriod(presetDays)} align="end" />
          : <DateTrigger disabled aria-busy>{t('charts:customRange')}</DateTrigger>}
      />
    </div>
    <div className="-mt-0.5 flex min-h-5 basis-full flex-wrap items-center gap-x-4 gap-y-1 text-[13px] leading-5 text-muted-foreground">
      <span role="status" className="empty:sr-only">{updating}</span>
      {!updating && calendar && (
        <span data-slot="dashboard-calendar" className="tabular-nums">{t('admin:dashboardCalendar', { start: calendar.start, end: calendar.end, timezone: calendar.timezone })}</span>
      )}
      <LiveStatus />
      <HealthSummary />
    </div>
  </header>
}
