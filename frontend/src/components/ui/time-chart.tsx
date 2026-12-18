import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChartColumn, Download, Table2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/segmented'
import { Table, THead, TBody, Tr, Th, Td } from '@/components/ui/table'
import { Pagination } from '@/components/ui/pagination'
import { useMediaQuery } from '@/hooks/use-media-query'
import { clampOffset, DEFAULT_PAGE_SIZE, PAGE_SIZES } from '@/hooks/use-pagination'
import { downloadCsv } from '@/lib/csv'
import { cn } from '@/lib/utils'

export interface ChartSeries { key: string; identity?: string; label: string; color: string; axis?: 'right' }
export interface ChartPoint { bucket: string; [key: string]: string | number | null }

const seriesId = (s: ChartSeries) => s.identity ?? s.key

// recharts 约 100 KB gz：只有绘图区用它，单独成块，图表真的要画时才下载。
// 绘图区外框高度固定，块到之前留白，不会撑动布局；页面其余部分（KPI、表格）不再等它。
const TimeChartPlot = lazy(() => import('./time-chart-plot').then((mod) => ({ default: mod.TimeChartPlot })))

export function TimeChart({ data, series, format, unit, label, syncId, stacked = false, line = false, percent = false, percentAxis = 'auto', defaultType = 'bar', compact = false, fill = false, minPlotHeight = 144, controls = true, paginateTable = false, secondaryAxis, partialBucket, chartNote, legendDetail, legendExtra, header, resetKey }: {
  syncId?: string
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
  chartNote?: React.ReactNode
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
  const { t } = useTranslation()
  const id = useId().replaceAll(':', '')
  const [type, setType] = useState<'area' | 'bar'>(defaultType)
  const [table, setTable] = useState(false)
  const [tableOffset, setTableOffset] = useState(0)
  const [tableLimit, setTableLimit] = useState(DEFAULT_PAGE_SIZE)
  const offset = clampOffset(tableOffset, tableLimit, data.length)
  const tableRows = paginateTable ? data.slice(offset, offset + tableLimit) : data
  const [hidden, setHidden] = useState<string[]>([])
  const visible = series.filter((s) => !hidden.includes(seriesId(s)))
  const [seenReset, setSeenReset] = useState(resetKey)
  if (seenReset !== resetKey) {
    setSeenReset(resetKey)
    setType(defaultType)
    setTable(false)
    setTableOffset(0)
    setHidden([])
  } else if (hidden.length) {
    const remaining = visible.length ? hidden.filter((id) => series.some((s) => seriesId(s) === id)) : []
    if (remaining.length !== hidden.length) setHidden(remaining)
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
  const seriesUnit = (s: ChartSeries) => s.axis === 'right' && secondaryAxis ? secondaryAxis.unit : unit
  const seriesFormat = (s: ChartSeries | undefined) => s?.axis === 'right' && secondaryAxis ? secondaryAxis.format : format
  const columnLabel = (s: ChartSeries) => seriesUnit(s) === s.label ? s.label : `${s.label} (${seriesUnit(s)})`
  const seriesLabel = (s: ChartSeries) => secondaryAxis ? columnLabel(s) : s.label
  const exportRows = () => downloadCsv('usage-chart', [t('charts:date'), ...series.map(columnLabel)], data.map((d) => [d.bucket, ...series.map((s) => d[s.key])]))
  const footerTools = useMediaQuery('(width < 40rem)') && fill && !!header
  const legendOnTop = !!secondaryAxis || !!legendDetail || !!legendExtra
  const legend = <div role="group" aria-label={t('charts:legend')} className={cn('flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5', legendOnTop && 'max-sm:w-full max-sm:justify-between', !legendOnTop && 'border-t border-border/60', !legendOnTop && (compact ? 'pt-1' : 'pt-3'))}>
    {series.map((s) => {
      const identity = seriesId(s)
      const off = hidden.includes(identity)
      return <button type="button" key={identity} aria-pressed={!off} disabled={!off && visible.length === 1}
        onClick={() => setHidden((previous) => off ? previous.filter((id) => id !== identity) : [...previous, identity])}
        className={cn('inline-flex min-h-8 max-w-full items-center gap-2 rounded-md px-2 text-xs outline-none transition-colors enabled:hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default', secondaryAxis && 'px-1 max-sm:gap-1 max-sm:px-0', off && 'text-muted-foreground line-through')}>
        <span aria-hidden className={cn('relative shrink-0 rounded-full transition-opacity', s.axis === 'right' ? 'h-0.5 w-4' : 'size-2', off && 'opacity-40')} style={{ background: s.color }}>{s.axis === 'right' && <span className="absolute top-1/2 left-1/2 size-1.5 -translate-1/2 rounded-full ring-2 ring-card" style={{ background: s.color }} />}</span>
        <span className="truncate">{legendDetail?.[s.key] ? s.label : seriesLabel(s)}{legendDetail?.[s.key] && <b className="ml-1.5 text-sm font-semibold tabular-nums max-sm:ml-1">{legendDetail[s.key]}</b>}{secondaryAxis && <span className="ml-1 text-muted-foreground">{t(s.axis === 'right' ? 'charts:rightAxis' : 'charts:leftAxis')}</span>}</span>
      </button>
    })}
    {!footerTools && legendExtra}
  </div>
  const toolbar = controls ? <div className={cn('flex max-w-full flex-wrap items-center', compact ? 'gap-1.5' : 'gap-2', footerTools && 'justify-end border-t border-border pt-1.5')}>
    {!table && !line && !secondaryAxis && <Segmented size="sm" ariaLabel={t('charts:type')} value={type} onChange={setType} options={[{ value: 'area', label: t('charts:area') }, { value: 'bar', label: t('charts:bar') }]} />}
    <Button variant="ghost" size="sm" className={cn('max-sm:min-h-11', compact && 'px-2')} onClick={() => setTable(!table)}>
      {table ? <ChartColumn aria-hidden className="size-3.5" /> : <Table2 aria-hidden className="size-3.5" />}{t(table ? 'charts:backToChart' : 'charts:table')}
    </Button>
    <Button variant="outline" size="sm" className={cn('max-sm:min-h-11', compact && 'px-2.5')} onClick={exportRows}><Download aria-hidden className="size-3.5" />{t('charts:export')}</Button>
  </div> : null
  return (
    <div className={cn('min-w-0', compact ? 'space-y-2' : 'space-y-4', fill && 'flex flex-col lg:min-h-0 lg:flex-1')} role="group" aria-label={label}>
      {header?.(footerTools ? null : toolbar)}
      {((legendOnTop && !table) || !header) && <div data-slot="chart-reading" className="flex flex-wrap items-center justify-between gap-3">
        {legendOnTop && !table ? <>{secondaryAxis && <span className="sr-only">{t('charts:dualAxis', { left: unit, right: secondaryAxis.unit })}</span>}{legend}</> : <span className="text-xs text-muted-foreground">{t('charts:unit', { unit })}</span>}
        {!header && toolbar}
      </div>}
      {table ? (
        <div className="space-y-3">
        <Table dense stickyHeader wrapperClassName="max-h-80" className="tabular-nums" aria-label={label}>
          <THead><Tr><Th>{t('charts:date')}</Th>{series.map((s) => <Th key={s.key} numeric>{seriesLabel(s)}</Th>)}</Tr></THead>
          <TBody>{tableRows.map((point) => <Tr key={point.bucket}>
            <Td className="whitespace-nowrap">{point.bucket}{partialBucket && point.bucket === partialBucket && <span className="ml-1.5 text-muted-foreground">{t('charts:soFar')}</span>}</Td>
            {series.map((s) => <Td key={s.key} numeric>{typeof point[s.key] === 'number' ? seriesFormat(s)(point[s.key] as number) : '—'}</Td>)}
          </Tr>)}</TBody>
        </Table>
        {paginateTable && <Pagination total={data.length} limit={tableLimit} offset={tableOffset} onOffset={setTableOffset} pageSizes={PAGE_SIZES} onLimit={(limit) => { setTableLimit(limit); setTableOffset(0) }} className="rounded-lg shadow-none" />}
        </div>
      ) : (
        <div ref={plot} className={cn('min-w-0', fill ? 'h-44 lg:relative lg:h-auto lg:flex-1' : compact ? 'h-44 lg:h-[clamp(8rem,calc(100dvh-40rem),14rem)]' : 'h-72 sm:h-80')} style={fill ? { minHeight: minPlotHeight } : undefined} aria-label={t('charts:plot')}>
          <Suspense fallback={null}>
            <TimeChartPlot id={id} syncId={syncId} data={data} series={series} visible={visible} type={type} line={line} stacked={stacked} percent={percent} percentAxis={percentAxis} unit={unit} format={format} secondaryAxis={secondaryAxis} partialBucket={partialBucket} plotWidth={plotWidth} fill={fill} />
          </Suspense>
        </div>
      )}
      {!table && !legendOnTop && (!compact || series.length > 1) && legend}
      {footerTools && !table && legendExtra}
      {footerTools && toolbar}
      {!table && chartNote}
    </div>
  )
}
