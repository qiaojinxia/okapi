import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Area, CartesianGrid, Cell, ComposedChart, Bar, LabelList, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Download, Table2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/segmented'
import { Table, THead, TBody, Tr, Th, Td } from '@/components/ui/table'
import { Pagination } from '@/components/ui/pagination'
import { clampOffset, DEFAULT_PAGE_SIZE, PAGE_SIZES } from '@/hooks/use-pagination'
import { downloadCsv } from '@/lib/csv'
import { percentCeiling } from '@/lib/chart'
import { cn } from '@/lib/utils'

/// 柱子数不超过它时在柱顶标数值。
const MAX_BAR_LABELS = 16

export interface ChartSeries { key: string; label: string; color: string; axis?: 'right' }
export interface ChartPoint { bucket: string; [key: string]: string | number | null }

export function chartNumber(n: number, locale: string): string {
  const magnitude = Math.abs(n)
  return new Intl.NumberFormat(locale, {
    notation: magnitude >= 10_000 ? 'compact' : magnitude > 0 && magnitude < 0.0001 ? 'scientific' : 'standard',
    ...(magnitude > 0 && magnitude < 0.01 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 2 }),
  }).format(n)
}

export function TimeChart({ data, series, format, unit, label, stacked = false, line = false, percent = false, percentAxis = 'auto', defaultType = 'bar', compact = false, fill = false, minPlotHeight = 144, controls = true, paginateTable = false, secondaryAxis, partialBucket, legendDetail, legendExtra, header, resetKey }: {
  data: ChartPoint[]
  series: ChartSeries[]
  format: (value: number) => string
  unit: string
  label: string
  stacked?: boolean
  line?: boolean
  percent?: boolean
  /// 比率图纵轴：`auto` 按数据收紧上限（见 `percentCeiling`）；`full` 固定 0–100%，给 CPU / 内存这类「离满还有多远」的占用率。
  percentAxis?: 'auto' | 'full'
  defaultType?: 'area' | 'bar'
  compact?: boolean
  /// 桌面端让绘图区撑满父级剩余高度（父级需为 flex 列），避免同排卡片更高时图下方留白。
  fill?: boolean
  /// 视口型工作区可下调绘图区下限；其他统计页仍保留默认高度。
  minPlotHeight?: number
  controls?: boolean
  paginateTable?: boolean
  secondaryAxis?: { unit: string; format: (value: number) => string }
  /// 还在累计中的桶（通常是今天）：柱子画浅一些、提示里标「截至目前」，不让半天的量看起来像骤降。
  partialBucket?: string
  /// 图例项后面挂的合计（序列键 → 已格式化的文字）；给了它或 `legendExtra`，图例就放到图表上方，替掉「单位」说明。
  legendDetail?: Record<string, string>
  /// 图例行末尾的附加内容（如「每次请求均价」）。
  legendExtra?: React.ReactNode
  /// 卡片头部：拿到图表自带的控件（类型、数据表、导出）后自己决定放哪，控件就不再单独占一行。
  header?: (controls: React.ReactNode) => React.ReactNode
  /// 变了就把图表自带的状态（类型、数据表、隐藏的序列）重置回缺省，但不重新挂载：
  /// 头部（口径页签）在图表里面，用 `key` 重挂会让刚按下的页签丢掉键盘焦点。
  resetKey?: string
}) {
  const { t, i18n } = useTranslation()
  const id = useId().replaceAll(':', '')
  const [type, setType] = useState<'area' | 'bar'>(defaultType)
  const [table, setTable] = useState(false)
  const [tableOffset, setTableOffset] = useState(0)
  const [tableLimit, setTableLimit] = useState(DEFAULT_PAGE_SIZE)
  const offset = clampOffset(tableOffset, tableLimit, data.length)
  const tableRows = paginateTable ? data.slice(offset, offset + tableLimit) : data
  const [hidden, setHidden] = useState<string[]>([])
  const [seenReset, setSeenReset] = useState(resetKey)
  if (seenReset !== resetKey) {
    setSeenReset(resetKey)
    setType(defaultType)
    setTable(false)
    setTableOffset(0)
    setHidden([])
  }
  // 柱顶数值放不放得下取决于绘图区的实际宽度（卡片并排或叠放时同一个视口宽度下宽度不同），所以量它，不按视口断点猜。
  const plot = useRef<HTMLDivElement>(null)
  const [plotWidth, setPlotWidth] = useState(0)
  useEffect(() => {
    const node = plot.current
    if (!node) return
    const observer = new ResizeObserver(([entry]) => setPlotWidth(entry?.contentRect.width ?? 0))
    observer.observe(node)
    return () => observer.disconnect()
  }, [table])
  const visible = series.filter((s) => !hidden.includes(s.key))
  const axisMinimum = (right = false) => {
    const onAxis = visible.filter((s) => !!(secondaryAxis && s.axis === 'right') === right)
    return data.reduce((minimum, point) => {
      const negative = onAxis.map((s) => point[s.key]).filter((value): value is number => typeof value === 'number' && value < 0)
      return Math.min(minimum, stacked && !right ? negative.reduce((sum, value) => sum + value, 0) : Math.min(0, ...negative))
    }, 0)
  }
  const seriesUnit = (s: ChartSeries) => s.axis === 'right' && secondaryAxis ? secondaryAxis.unit : unit
  const seriesFormat = (s: ChartSeries | undefined) => s?.axis === 'right' && secondaryAxis ? secondaryAxis.format : format
  const seriesLabel = (s: ChartSeries) => secondaryAxis && seriesUnit(s) !== s.label ? `${s.label} (${seriesUnit(s)})` : s.label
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
  const exportRows = () => downloadCsv('usage-chart', [t('charts:date'), ...series.map((s) => `${s.label} (${seriesUnit(s)})`)], data.map((d) => [d.bucket, ...series.map((s) => d[s.key])]))
  const legendOnTop = !!secondaryAxis || !!legendDetail || !!legendExtra
  const legend = <div role="group" aria-label={t('charts:legend')} className={cn('flex flex-wrap items-center gap-x-1.5 gap-y-0.5', !legendOnTop && 'border-t border-border/60', !legendOnTop && (compact ? 'pt-1' : 'pt-3'))}>
    {series.map((s) => <button type="button" key={s.key} aria-pressed={!hidden.includes(s.key)} disabled={!hidden.includes(s.key) && visible.length === 1} onClick={() => setHidden((previous) => previous.includes(s.key) ? previous.filter((key) => key !== s.key) : [...previous, s.key])} className={cn('inline-flex min-h-8 max-w-full items-center gap-2 rounded-md px-2 text-xs outline-none hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 disabled:cursor-default', secondaryAxis && 'px-1', hidden.includes(s.key) && 'opacity-45')}>
      <span className={cn('relative shrink-0', s.axis === 'right' ? 'h-0.5 w-4 rounded-full' : 'h-2 w-2 rounded-full')} style={{ background: s.color }}>{s.axis === 'right' && <span className="absolute top-1/2 left-1/2 h-1.5 w-1.5 -translate-1/2 rounded-full ring-2 ring-card" style={{ background: s.color }} />}</span>
      <span className="truncate">{legendDetail?.[s.key] ? s.label : seriesLabel(s)}{legendDetail?.[s.key] && <b className="ml-1.5 text-sm font-semibold text-foreground tabular-nums">{legendDetail[s.key]}</b>}{secondaryAxis && <span className="ml-1 text-muted-foreground">{t(s.axis === 'right' ? 'charts:rightAxis' : 'charts:leftAxis')}</span>}</span>
    </button>)}
    {legendExtra}
  </div>
  const toolbar = controls ? <div className={cn('flex flex-wrap items-center', compact ? 'gap-1.5' : 'gap-2')}>
    {!line && !secondaryAxis && <Segmented size="sm" ariaLabel={t('charts:type')} value={type} onChange={setType} options={[{ value: 'area', label: t('charts:area') }, { value: 'bar', label: t('charts:bar') }]} />}
    <Button variant="ghost" size="sm" className={compact ? 'px-2' : undefined} aria-pressed={table} onClick={() => setTable(!table)}><Table2 className="h-3.5 w-3.5" />{t('charts:table')}</Button>
    <Button variant="outline" size="sm" className={compact ? 'px-2.5' : undefined} onClick={exportRows}><Download className="h-3.5 w-3.5" />{t('charts:export')}</Button>
  </div> : null
  return (
    <div className={cn('min-w-0', compact ? 'space-y-2' : 'space-y-4', fill && 'flex flex-col lg:min-h-0 lg:flex-1')} role="group" aria-label={label}>
      {header?.(toolbar)}
      {/* 自带卡片头时单位由卡片自己交代，不再单占一行 */}
      {(legendOnTop || !header) && <div className="flex flex-wrap items-center justify-between gap-3">
        {legendOnTop ? <>{secondaryAxis && <span className="sr-only">{t('charts:dualAxis', { left: unit, right: secondaryAxis.unit })}</span>}{legend}</> : <span className="text-xs text-muted-foreground">{t('charts:unit', { unit })}</span>}
        {!header && toolbar}
      </div>}
      {table ? (
        <div className="space-y-3">
        <Table dense stickyHeader wrapperClassName="max-h-80" className="tabular-nums" aria-label={label}>
          <THead><Tr><Th>{t('charts:date')}</Th>{series.map((s) => <Th key={s.key} numeric>{seriesLabel(s)}</Th>)}</Tr></THead>
          <TBody>{tableRows.map((point) => <Tr key={point.bucket}><Td className="whitespace-nowrap">{point.bucket}</Td>{series.map((s) => <Td key={s.key} numeric>{typeof point[s.key] === 'number' ? seriesFormat(s)(point[s.key] as number) : '—'}</Td>)}</Tr>)}</TBody>
        </Table>
        {paginateTable && <Pagination total={data.length} limit={tableLimit} offset={tableOffset} onOffset={setTableOffset} pageSizes={PAGE_SIZES} onLimit={(limit) => { setTableLimit(limit); setTableOffset(0) }} className="rounded-lg shadow-none" />}
        </div>
      ) : (
        <div ref={plot} className={cn('min-w-0', fill ? 'h-44 lg:relative lg:h-auto lg:flex-1' : compact ? 'h-44 lg:h-[clamp(8rem,calc(100dvh-40rem),14rem)]' : 'h-72 sm:h-80')} style={fill ? { minHeight: minPlotHeight } : undefined} aria-label={t('charts:plot')}>
          <ResponsiveContainer width="100%" height="100%" minWidth={0} className={fill ? 'lg:absolute lg:inset-0' : undefined}>
            <ComposedChart data={data} margin={{ top: barLabels ? 20 : 10, right: 10, bottom: 4, left: 0 }} accessibilityLayer>
              <defs>{series.map((s, i) => <linearGradient key={s.key} id={`${id}-${i}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={s.color} stopOpacity={0.28} /><stop offset="100%" stopColor={s.color} stopOpacity={0.025} /></linearGradient>)}</defs>
              <CartesianGrid vertical={false} stroke="var(--color-border)" strokeOpacity={0.4} />
              <XAxis dataKey="bucket" tickFormatter={(value: string) => value.length > 10 ? `${value.slice(5, 10)} ${value.slice(11, 16)}` : value.slice(5)} tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }} axisLine={false} tickLine={false} minTickGap={32} tickMargin={10} />
              <YAxis width={64} domain={percent ? [0, percentAxis === 'full' ? 100 : percentCeiling] : [axisMinimum(), 'auto']} tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }} tickFormatter={(n) => unit === 'USD' ? `$${chartNumber(Number(n), i18n.language)}` : `${chartNumber(Number(n), i18n.language)}${percent ? '%' : ''}`} axisLine={false} tickLine={false} tickMargin={8} />
              {secondaryAxis && <YAxis yAxisId="right" orientation="right" width={56} domain={[axisMinimum(true), 'auto']} tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }} tickFormatter={(n) => secondaryAxis.unit === 'USD' ? `$${chartNumber(Number(n), i18n.language)}` : chartNumber(Number(n), i18n.language)} axisLine={false} tickLine={false} tickMargin={8} />}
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
        </div>
      )}
      {!legendOnTop && (!compact || series.length > 1) && legend}
    </div>
  )
}
