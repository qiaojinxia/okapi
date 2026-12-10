import { getMoneyDecimalPlaces } from '@/lib/money'
import { numberFormat } from '@/lib/intl-cache'

/// 总览用的人读格式：遵循后台配置的金额小数位（默认 2 位；不足最小显示单位时多给有效位），时长过一秒换成秒。
export function formatUsd(micro: number, locale: string): string {
  const usd = micro / 1_000_000
  const d = getMoneyDecimalPlaces()
  const tiny = usd !== 0 && Math.abs(usd) < 10 ** -d
  return numberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    ...(tiny
      ? { maximumSignificantDigits: 2 }
      : { minimumFractionDigits: Math.min(2, d), maximumFractionDigits: d }),
  }).format(usd)
}

export function formatDuration(ms: number, locale: string): string {
  if (ms < 1000) return `${Math.round(ms).toLocaleString(locale)} ms`
  return `${(ms / 1000).toLocaleString(locale, { maximumFractionDigits: ms < 10_000 ? 1 : 0 })} s`
}

/// 与上一段等长窗口相比的变化；上期为 0 时没有可比的百分比。
export function delta(current: number, previous: number | undefined): number | null {
  if (previous === undefined || previous <= 0) return null
  return (current - previous) / previous
}
