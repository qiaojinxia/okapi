import { useTranslation } from 'react-i18next'
import { Area, Bar, CartesianGrid, Cell, ComposedChart, LabelList, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { chartNumber, percentCeiling } from '@/lib/chart'
import type { ChartPoint, ChartSeries } from './time-chart'

/// 柱子数不超过它时在柱顶标数值。
const MAX_BAR_LABELS = 16

/// `TimeChart` 的绘图区：唯一用到 recharts 的部分，单独成块按需加载（见 time-chart.tsx）。
export function TimeChartPlot({ id, syncId, data, series, visible, type, line, stacked, percent, percentAxis, unit, format, secondaryAxis, partialBucket, plotWidth, fill }: {
  id: string
  syncId?: string
  data: ChartPoint[]
  series: ChartSeries[]
  visible: ChartSeries[]
  type: 'area' | 'bar'
  line: boolean
  stacked: boolean
  percent: boolean
  percentAxis: 'auto' | 'full'
  unit: string
  format: (value: number) => string
  secondaryAxis?: { unit: string; format: (value: number) => string }
  partialBucket?: string
  plotWidth: number
  fill: boolean
}) {
  const { t, i18n } = useTranslation()
  const axisMinimum = (right = false) => {
    const onAxis = visible.filter((s) => !!(secondaryAxis && s.axis === 'right') === right)
    return data.reduce((minimum, point) => {
      const negative = onAxis.map((s) => point[s.key]).filter((value): value is number => typeof value === 'number' && value < 0)
      return Math.min(minimum, stacked && !right ? negative.reduce((sum, value) => sum + value, 0) : Math.min(0, ...negative))
    }, 0)
  }
  const seriesFormat = (s: ChartSeries | undefined) => s?.axis === 'right' && secondaryAxis ? secondaryAxis.format : format
  // 柱子不多、每根柱子的位置放得下最长的数值时，直接把数值写在柱顶；堆叠时只在最上面一段标整根柱子的合计。
  // 放不下（手机、并排窄卡片、近 30 天、按小时）留给悬停提示，避免相邻标签互相覆盖；叠着右轴折线时同样不标，数值会被折线盖住。
  const leftBars = type === 'bar' && !line ? visible.filter((s) => !(secondaryAxis && s.axis === 'right')) : []
  const barTotal = (index: number) => leftBars.reduce((sum, s) => sum + (Number(data[index]?.[s.key]) || 0), 0)
  const widestLabel = leftBars.length === 0 || data.length > MAX_BAR_LABELS ? 0 : Math.max(0, ...data.flatMap((_, i) => stacked ? [format(barTotal(i)).length] : leftBars.map((s) => format(Number(data[i]?.[s.key]) || 0).length)))
  // 纵轴 64 + 右边距 10；每个位置按序列数均分，一个字符约 6.4px（11px 数字），两边各留 3px
  const slot = (plotWidth - 74) / Math.max(data.length, 1) / (stacked ? 1 : Math.max(leftBars.length, 1))
  const barLabels = !secondaryAxis && leftBars.length > 0 && data.length <= MAX_BAR_LABELS && plotWidth > 0 && slot >= widestLabel * 6.4 + 6
  // 堆叠时合计写在这根柱子实际最上面的非零段上：最上层序列当天为 0 时它没有柱形，挂在它上面就显示不出来
  const topBar = (index: number) => leftBars.findLast((s) => (Number(data[index]?.[s.key]) || 0) !== 0)
  // recharts 的 index 只数画出来的柱子：某天为 0 没有柱形，后面的标签会整体错一位。
  // 所以标签取值器返回桶键，再按桶键找回这根柱子在数据里的位置。
  const barLabel = (s: ChartSeries) => (props: { x?: number | string; y?: number | string; width?: number | string; value?: unknown }) => {
    const index = data.findIndex((point) => point.bucket === props.value)
    if (index < 0) return null
    if (stacked && topBar(index) !== s) return null
    const value = stacked ? barTotal(index) : Number(data[index]?.[s.key]) || 0
    if (!value) return null
    return <text x={Number(props.x) + Number(props.width) / 2} y={Number(props.y) - 5} textAnchor="middle" fontSize={11} fill="var(--color-muted-foreground)" pointerEvents="none" className="tabular-nums">{format(value)}</text>
  }
  return (
    <ResponsiveContainer width="100%" height="100%" minWidth={0} className={fill ? 'lg:absolute lg:inset-0' : undefined}>
      <ComposedChart syncId={syncId} data={data} margin={{ top: barLabels ? 20 : 10, right: 10, bottom: 4, left: 0 }} accessibilityLayer>
        <defs>{series.map((s, i) => <linearGradient key={s.key} id={`${id}-${i}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={s.color} stopOpacity={0.28} /><stop offset="100%" stopColor={s.color} stopOpacity={0.025} /></linearGradient>)}</defs>
        <CartesianGrid vertical={false} stroke="var(--color-border)" strokeOpacity={0.4} />
        <XAxis dataKey="bucket" tickFormatter={(value: string) => value.length > 10 ? `${value.slice(5, 10)} ${value.slice(11, 16)}` : value.slice(5)} tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }} axisLine={false} tickLine={false} minTickGap={32} tickMargin={10} />
        <YAxis width={64} domain={percent ? [0, percentAxis === 'full' ? 100 : percentCeiling] : [axisMinimum(), 'auto']} tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }} tickFormatter={(n) => unit === 'USD' ? `$${chartNumber(Number(n), i18n.language)}` : `${chartNumber(Number(n), i18n.language)}${percent ? '%' : ''}`} axisLine={false} tickLine={false} tickMargin={8} />
        {secondaryAxis && <YAxis yAxisId="right" orientation="right" width={56} domain={[axisMinimum(true), 'auto']} tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }} tickFormatter={(n) => secondaryAxis.unit === 'USD' ? `$${chartNumber(Number(n), i18n.language)}` : `${chartNumber(Number(n), i18n.language)}${secondaryAxis.unit === '%' ? '%' : ''}`} axisLine={false} tickLine={false} tickMargin={8} />}
        <Tooltip cursor={{ stroke: 'var(--color-muted-foreground)', strokeDasharray: '4 4', fill: 'var(--color-muted)', fillOpacity: 0.25 }} content={({ active, payload, label: date }) => {
          if (!active || !payload?.length) return null
          const points = payload.filter((p) => typeof p.value === 'number')
          return <div className="note-body max-w-[min(22rem,80vw)] px-3 py-2.5 text-xs"><p className="mb-1.5 border-b border-border/60 pb-1.5 text-[11px] font-medium text-muted-foreground tabular-nums">{String(date)}{date === partialBucket && <span className="ml-1.5 font-normal text-muted-foreground">{t('charts:soFar')}</span>}</p><div className="max-h-56 space-y-1.5 overflow-auto">{points.map((p) => <div key={String(p.dataKey)} className="flex items-center justify-between gap-4"><span className="flex min-w-0 items-center gap-2"><span className="h-2 w-2 shrink-0 rounded-full" style={{ background: p.color }} /><span className="min-w-0 break-all text-muted-foreground">{p.name}</span></span><span className="shrink-0 font-medium text-foreground tabular-nums">{seriesFormat(series.find((s) => s.key === p.dataKey))(Number(p.value))}</span></div>)}</div>{stacked && !secondaryAxis && points.length > 1 && <div className="mt-2 flex justify-between gap-4 border-t border-border/60 pt-1.5 font-semibold text-foreground tabular-nums"><span>{t('charts:visibleTotal')}</span><span>{format(points.reduce((sum, p) => sum + Number(p.value), 0))}</span></div>}</div>
        }} />
        {visible.map((s) => {
          const shared = { dataKey: s.key, name: s.label, stroke: s.color, isAnimationActive: false, yAxisId: s.axis === 'right' && secondaryAxis ? 'right' : 0 }
          return line || (s.axis === 'right' && secondaryAxis) ? <Line key={s.key} {...shared} type="monotone" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" dot={data.length <= 31 ? { r: 3, strokeWidth: 2, stroke: 'var(--color-card)', fill: s.color } : false} activeDot={{ r: 5, strokeWidth: 2, stroke: 'var(--color-card)', fill: s.color }} connectNulls={false} />
            : type === 'bar' ? <Bar key={s.key} {...shared} stroke="none" fill={s.color} stackId={stacked ? 'usage' : undefined} maxBarSize={data.length <= 10 ? 44 : 32} radius={stacked ? undefined : [2, 2, 0, 0]}>
              {partialBucket && data.map((point) => <Cell key={point.bucket} fillOpacity={point.bucket === partialBucket ? 0.4 : 1} />)}
              {barLabels && leftBars.includes(s) && <LabelList valueAccessor={(entry: { payload?: ChartPoint }) => entry.payload?.bucket} content={barLabel(s)} />}
            </Bar>
              : <Area key={s.key} {...shared} type="linear" strokeWidth={2} fill={`url(#${id}-${series.indexOf(s)})`} stackId={stacked ? 'usage' : undefined} connectNulls={false} dot={data.length === 1 ? { r: 4 } : false} activeDot={{ r: 3 }} />
        })}
      </ComposedChart>
    </ResponsiveContainer>
  )
}
