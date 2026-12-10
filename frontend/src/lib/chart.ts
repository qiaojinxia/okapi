// 相对路径：e2e 纯逻辑用例直接 import 本文件，那里不解析 @/ 别名
import { numberFormat } from './intl-cache'

/// 图表分类色板：引设计令牌（index.css `--color-chart-*`），亮/暗主题各一套亮度，
/// 组件禁硬编码色值的规则对图表同样成立。堆叠图按序列顺序取色，超出 8 档循环。
export const CHART_PALETTE = [
  'var(--color-chart-1)',
  'var(--color-chart-2)',
  'var(--color-chart-3)',
  'var(--color-chart-4)',
  'var(--color-chart-5)',
  'var(--color-chart-6)',
  'var(--color-chart-7)',
  'var(--color-chart-8)',
]

/// Top N 之外的折叠桶：恒用中性灰——"其他"不该比任何具名序列显眼。
export const OTHER_KEY = '__other'
export const OTHER_COLOR = 'color-mix(in oklch, var(--color-muted-foreground) 45%, var(--color-card))'

export function chartColor(idx: number): string {
  return CHART_PALETTE[idx % CHART_PALETTE.length]
}

/// 比率图纵轴上限。错误率这类小比率（0.8%）若固定画到 100%，曲线会压成贴底的一条线、看不出起伏；
/// 最大值不到一半时按数据取一个整齐的上限（1 / 2 / 2.5 / 5 × 10ⁿ，留约两成余量），否则仍画到 100%。
export function percentCeiling(max: number): number {
  if (!Number.isFinite(max) || max <= 0 || max >= 50) return 100
  const target = max * 1.2
  const step = 10 ** Math.floor(Math.log10(target))
  const nice = [1, 2, 2.5, 5, 10].map((m) => m * step).find((v) => v >= target - 1e-9) ?? 10 * step
  return Math.min(100, nice)
}

/// 坐标轴 / 提示里的数字：一万以上用紧凑写法，极小值用科学计数，其余最多两位小数。
export function chartNumber(n: number, locale: string): string {
  const magnitude = Math.abs(n)
  return numberFormat(locale, {
    notation: magnitude >= 10_000 ? 'compact' : magnitude > 0 && magnitude < 0.0001 ? 'scientific' : 'standard',
    ...(magnitude > 0 && magnitude < 0.01 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 2 }),
  }).format(n)
}
