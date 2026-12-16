import { Skeleton } from '@/components/ui/skeleton'
import { Sparkline } from '@/components/ui/sparkline'
import { useMediaQuery } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'

/// 数字条与质量条等分，保证窄屏也能同时比较两项。
export const STRIP = 'grid min-w-0 grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border shadow-card @min-[53rem]:grid-cols-4'

export interface KpiCell {
  label: string
  value: string
  /// 右上角的小胶囊（较前一周期的涨跌、余额还能用几天）；完整说明放 `pillTitle`。
  pill?: string
  pillTitle?: string
  pillTone?: 'default' | 'warn' | 'bad'
  sub?: string
  action?: React.ReactNode
  /// 数值的颜色（余额临近耗尽转黄 / 转红）。
  tone?: 'default' | 'warn' | 'bad'
  /// 逐日数值的迷你趋势（线条，不填充）；没有就不画。
  spark?: number[]
  /// 悬停和测试用的稳定标识。
  slot?: string
}

const PILL = { default: 'bg-muted text-foreground/80', warn: 'bg-warning-soft text-warning-ink', bad: 'bg-destructive-soft text-destructive-ink' } as const
const VALUE = { default: '', warn: 'text-warning-ink', bad: 'text-destructive-ink' } as const

/// 总览的数字条：桌面从 Tokens 读到余额，手机优先余额与消费。
/// 数据没回来时每格给同尺寸骨架，数据回来页面不跳。
export function KpiStrip({ label, cells, loading }: { label: string; cells: (KpiCell & { loading?: boolean })[]; loading: boolean }) {
  const narrow = useMediaQuery('(width < 40rem)')
  const ordered = narrow ? [...cells].reverse() : cells
  return <div className="@container min-w-0"><section aria-label={label} aria-busy={loading} className={STRIP}>
    {ordered.map((cell) => <div key={cell.label} data-slot={cell.slot} className={cn('row-span-3 grid min-w-0 grid-cols-1 grid-rows-subgrid gap-y-1 bg-card px-3 py-2.5 md:gap-y-2 md:px-4 md:py-4', !cell.loading && 'kpi-enter')}>
      <div className="flex min-w-0 flex-wrap content-start items-center justify-between gap-x-1 gap-y-0.5 text-[13px] text-muted-foreground">
        <span className="min-w-0">{cell.label}</span>
        {!cell.loading && cell.pill && <span title={cell.pillTitle} className={cn('max-w-full shrink-0 truncate rounded-full px-1.5 py-0.5 text-xs tabular-nums', PILL[cell.pillTone ?? 'default'])}>{cell.pill}</span>}
      </div>
      {cell.loading ? <>
        <Skeleton className="h-8 w-32 max-w-full" />
        <Skeleton className="h-3.5 w-36 max-w-full" />
      </> : <>
        <div className="@container flex min-w-0 items-center justify-between gap-2">
          <span title={cell.value} className={cn('min-w-0 text-lg leading-6 font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere] @min-[12rem]:text-2xl @min-[16rem]:text-[26px]', VALUE[cell.tone ?? 'default'])}>{cell.value}</span>
          {cell.spark && <Sparkline values={cell.spark} area={false} className="h-8 w-[72px] shrink-0 @max-[13rem]:hidden" />}
        </div>
        {(cell.sub || cell.action) && <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
          {cell.sub}{cell.action}
        </div>}
      </>}
    </div>)}
  </section></div>
}
