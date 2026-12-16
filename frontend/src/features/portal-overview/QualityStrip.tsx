import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { STRIP } from './KpiStrip'

export interface QualityItem {
  label: string
  value: string
  /// 一行短说明；完整解释放在 `subTitle`（悬停可见）。
  sub?: string
  subTitle?: string
  /// 数值着色（成功率）：warn 转黄、bad 转红，与运营概览的质量指标同口径；不画进度条。
  tone?: 'good' | 'warn' | 'bad'
}

const VALUE_TONE = {
  good: '',
  warn: 'text-warning-ink',
  bad: 'text-destructive-ink',
} as const

const UNIT_PATTERN = /^(.+?)\s+(ms|s|Token\/s)$/

/// 将「690 ms」「2,100 Token/s」拆成大号粗数字 + 小号弱化单位，与管理端运营概览保持一致排版。
function MetricValue({ value }: { value: string }) {
  const m = UNIT_PATTERN.exec(value)
  if (!m) return <>{value}</>
  return (
    <>
      {m[1]}{' '}
      <span className="text-xs font-normal text-muted-foreground">{m[2]}</span>
    </>
  )
}

/// 质量指标低于余额和用量一级，保留样本口径与完整说明。
export function QualityStrip({ label, items, loading }: { label: string; items: QualityItem[]; loading: boolean }) {
  return (
    <div className="@container min-w-0"><section aria-label={label} aria-busy={loading} className={STRIP}>
      {items.map((item) => (
        <div key={item.label} className="flex min-w-0 flex-col gap-0.5 bg-card px-3 py-2.5 @min-[42rem]:px-4 @max-[39rem]:flex-row @max-[39rem]:flex-wrap @max-[39rem]:items-baseline @max-[39rem]:content-start @max-[39rem]:justify-between @max-[39rem]:gap-x-1 @max-[39rem]:py-2">
          <span className="text-xs text-muted-foreground">{item.label}</span>
          {loading ? (
            <Skeleton className="h-6 w-20" />
          ) : (
            <span title={item.value} className={cn('text-base leading-6 font-semibold break-words tabular-nums sm:text-lg sm:leading-7', item.tone && VALUE_TONE[item.tone])}>
              <MetricValue value={item.value} />
            </span>
          )}
          {!loading && item.sub && (
            <span title={item.subTitle ?? item.sub} className="text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere] @max-[39rem]:w-full">
              {item.sub}
            </span>
          )}
        </div>
      ))}
    </section></div>
  )
}
