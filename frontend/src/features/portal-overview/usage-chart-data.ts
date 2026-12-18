import type { BreakdownRow } from './types'
import { aggregateCacheHit } from './cache-metrics'
import { CHART_PALETTE, chartColor, OTHER_COLOR } from '../../lib/chart'
import type { ChartPoint, ChartSeries } from '@/components/ui/time-chart'

export const USAGE_METRICS = ['amount', 'requests', 'tokens', 'original', 'cache', 'success', 'latency'] as const
export type UsageMetric = typeof USAGE_METRICS[number]

export function calendarDays(start: string, end: string): string[] {
  const date = new Date(`${start}T00:00:00Z`)
  const last = new Date(`${end}T00:00:00Z`)
  const days: string[] = []
  while (date <= last && days.length < 367) { days.push(date.toISOString().slice(0, 10)); date.setUTCDate(date.getUTCDate() + 1) }
  return days
}

export function usageValue(row: BreakdownRow, metric: UsageMetric): number {
  return metric === 'amount' ? row.amount_micro / 1_000_000 : metric === 'original' ? (row.original_micro ?? row.amount_micro + row.discount_micro) / 1_000_000
    : metric === 'requests' ? row.requests : row.prompt_tokens + row.completion_tokens
}

// 榜首优先保留上次的颜色，新上榜的模型只分配剩余颜色，超出色板才复用。
export function modelColors(models: BreakdownRow[], previous?: ReadonlyMap<string, string>, chartModels: string[] = []) {
  const colors = new Map<string, string>()
  const free = new Set(CHART_PALETTE)
  const leaders = new Set(models.slice(0, CHART_PALETTE.length).map(({ model }) => model))
  for (const [model, color] of previous ?? []) {
    if (leaders.has(model) && free.delete(color)) colors.set(model, color)
  }
  const available = [...free]
  for (const [i, { model }] of models.entries()) {
    if (!colors.has(model)) colors.set(model, available.shift() ?? previous?.get(model) ?? chartColor(i))
  }
  if (models.length > CHART_PALETTE.length) {
    const distinct = new Set(CHART_PALETTE)
    for (const name of chartModels) if (leaders.has(name)) distinct.delete(colors.get(name)!)
    for (const name of chartModels) {
      if (leaders.has(name)) continue
      const preferred = colors.get(name)!
      const color = distinct.has(preferred) ? preferred : [...distinct][0]
      colors.set(name, color)
      distinct.delete(color)
    }
  }
  return colors
}

const MIN_SERIES_SHARE = 0.01

export function chartLeaders(rows: BreakdownRow[], metric: UsageMetric) {
  if (metric === 'cache' || metric === 'success' || metric === 'latency') return []
  const rank = new Map<string, number>()
  for (const row of rows) rank.set(row.model, (rank.get(row.model) ?? 0) + usageValue(row, metric))
  const ranked = [...rank].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const sum = ranked.reduce((acc, [, value]) => acc + value, 0)
  return ranked.filter(([, value], i) => i === 0 || (i < 6 && sum > 0 && value / sum >= MIN_SERIES_SHARE)).map(([name]) => name)
}

export function usageChart(rows: BreakdownRow[], days: string[], metric: UsageMetric, other: string, labels: { total: string; latency: string; ttft: string }, colors: ReadonlyMap<string, string> = modelColors(rows)) {
  const byDay = new Map<string, BreakdownRow[]>()
  for (const row of rows) byDay.set(row.day, [...(byDay.get(row.day) ?? []), row])
  if (metric === 'cache' || metric === 'success' || metric === 'latency') {
    const data: ChartPoint[] = days.map((bucket) => {
      const group = byDay.get(bucket) ?? []
      const sum = (field: keyof BreakdownRow) => group.reduce((acc, row) => acc + Number(row[field] ?? 0), 0)
      const requests = sum('requests')
      const cache = aggregateCacheHit(group)
      const completePerformance = requests > 0 && group.every((r) => r.performance_requests === r.requests)
      return { bucket, value: metric === 'cache' ? (cache.bp == null ? null : cache.bp / 100)
        : metric === 'success' ? (requests > 0 ? (requests - sum('errors')) / requests * 100 : null)
          : completePerformance ? sum('latency_sum_ms') / requests : null,
        ttft: sum('ttft_samples') > 0 ? sum('ttft_sum_ms') / sum('ttft_samples') : null }
    })
    const series: ChartSeries[] = [{ key: 'value', label: metric === 'latency' ? labels.latency : labels.total, color: chartColor(0) }]
    if (metric === 'latency') series.push({ key: 'ttft', label: labels.ttft, color: chartColor(1) })
    return { data, series, stacked: false, line: true }
  }
  const top = chartLeaders(rows, metric)
  const hasOther = rows.some(row => !top.includes(row.model))
  // 独立序列 ID 防止带点号、方括号或 __proto__ 的模型名被当成属性路径。
  const series: ChartSeries[] = top.map((label, i) => ({ key: `s${i}`, identity: `model:${label}`, label, color: colors.get(label) ?? chartColor(i) }))
  if (hasOther) series.push({ key: 'other', label: other, color: OTHER_COLOR })
  const data: ChartPoint[] = days.map((bucket) => {
    const point: ChartPoint = { bucket }
    for (const s of series) point[s.key] = 0
    for (const row of byDay.get(bucket) ?? []) {
      const index = top.indexOf(row.model)
      const key = index < 0 ? 'other' : `s${index}`
      point[key] = Number(point[key] ?? 0) + usageValue(row, metric)
    }
    return point
  })
  return { data, series, stacked: true, line: false }
}
