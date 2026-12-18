import { numberFormat } from './intl-cache'

// 金额统一入口：后端一律 micro-USD 整数（$1 = 1_000_000），
// quota 视图 = USD × 500_000（仅展示层，DESIGN §3）。组件禁手写换算。

const QUOTA_PER_USD = 500_000
const DECIMAL_STORAGE_KEY = 'okapi.moneyDecimalPlaces'

export const DEFAULT_MONEY_DECIMAL_PLACES = 2
export const MIN_MONEY_DECIMAL_PLACES = 0
export const MAX_MONEY_DECIMAL_PLACES = 6

export function normalizeMoneyDecimalPlaces(value: unknown): number {
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_MONEY_DECIMAL_PLACES &&
    value <= MAX_MONEY_DECIMAL_PLACES
  ) {
    return value
  }
  return DEFAULT_MONEY_DECIMAL_PLACES
}

function readStoredDecimalPlaces(): number {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_MONEY_DECIMAL_PLACES
    const raw = localStorage.getItem(DECIMAL_STORAGE_KEY)
    if (raw === null) return DEFAULT_MONEY_DECIMAL_PLACES
    const parsed = Number(raw)
    return normalizeMoneyDecimalPlaces(parsed)
  } catch {
    return DEFAULT_MONEY_DECIMAL_PLACES
  }
}

let moneyDecimalPlaces = readStoredDecimalPlaces()
const decimalListeners = new Set<() => void>()

export function getMoneyDecimalPlaces(): number {
  return moneyDecimalPlaces
}

export function setMoneyDecimalPlaces(value: unknown): void {
  const next = normalizeMoneyDecimalPlaces(value)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(DECIMAL_STORAGE_KEY, String(next))
    }
  } catch {
    // ignore storage errors in restricted environments
  }
  if (next === moneyDecimalPlaces) return
  moneyDecimalPlaces = next
  for (const listener of decimalListeners) listener()
}

export function subscribeMoneyDecimalPlaces(listener: () => void): () => void {
  decimalListeners.add(listener)
  return () => {
    decimalListeners.delete(listener)
  }
}

/// 界面上按 USD 填的金额 → micro-USD 整数（后端一律 micro 整数）。只认十进制写法、最多 6 位小数，
/// `signed` 时允许负号；`1e3`、`abc`、`1.0000001`、超出安全整数都返回 null，表单据此禁用提交。
/// 不用 `Math.round(Number(text) * 1e6)`：`Number` 会把 `1e3` 读成 1000、把 `abc` 读成 NaN 再兜成 0，
/// 管理员入账时多一个字母就是另一笔钱。
export function usdToMicro(text: string, { signed = false } = {}): number | null {
  const match = /^([+-]?)(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim())
  if (!match || (match[1] === '-' && !signed)) return null
  const micro = Number(match[2] + (match[3] ?? '').padEnd(6, '0'))
  if (!Number.isSafeInteger(micro)) return null
  return match[1] === '-' && micro !== 0 ? -micro : micro
}

export function formatMoney(micro: number, locale: string, decimals = moneyDecimalPlaces): string {
  if (!Number.isFinite(micro)) return '—'
  const usd = micro / 1_000_000
  const d = normalizeMoneyDecimalPlaces(decimals)
  return numberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: Math.min(2, d),
    maximumFractionDigits: d,
  }).format(usd)
}

/// 上游余额（IMPLEMENTATION §11.33）：不是站内账，货币随上游（DeepSeek / Moonshot 为 CNY），
/// 后端给的是该货币的 micro 整数。与 formatMoney 分开，站内金额永远是 USD。
export function formatUpstreamBalance(
  micro: number,
  currency: string,
  locale: string,
  narrowSymbol = false,
  decimals = moneyDecimalPlaces,
): string {
  if (!Number.isFinite(micro)) return '—'
  const d = normalizeMoneyDecimalPlaces(decimals)
  return numberFormat(locale, {
    style: 'currency',
    currency,
    currencyDisplay: narrowSymbol ? 'narrowSymbol' : 'symbol',
    minimumFractionDigits: Math.min(2, d),
    maximumFractionDigits: d,
  }).format(micro / 1_000_000)
}

/// 目录单价可低于一笔账单的精度，切成 1K 时仍不能把非零价格显示为免费。
export function formatUnitPrice(micro: number | null, locale: string): string {
  if (micro === null || !Number.isFinite(micro) || micro < 0) return '—'
  const thresholdMicro = 0.01
  const formatted = numberFormat(locale, {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 8,
  }).format((micro > 0 && micro < thresholdMicro ? thresholdMicro : micro) / 1_000_000)
  return micro > 0 && micro < thresholdMicro ? `<${formatted}` : formatted
}

export function formatAverageMoney(amountMicro: number, count: number, locale: string): string {
  if (count <= 0) return '—'
  const average = amountMicro / count
  if (average !== 0 && Math.abs(average) < 1) {
    return average > 0 ? `<${formatMoney(1, locale, 6)}` : `>${formatMoney(-1, locale, 6)}`
  }
  return formatMoneyAggregate(average, locale, true)
}

/// 聚合金额（KPI / 报表合计）。
///
/// 遵循后台配置的 `money_decimal_places`（默认 2 位）；金额大到百万时切紧凑记法避免撑破卡片；
/// `preserveSmallAmounts` 为真时，对绝对值小于当前最小显示单位的非零微额保留最多 6 位小数，避免报表里把微小退款/费用误显成 $0.00。
export function formatMoneyAggregate(
  micro: number,
  locale: string,
  preserveSmallAmounts = false,
  narrowSymbol = false,
  decimals = moneyDecimalPlaces,
): string {
  if (!Number.isFinite(micro)) return '—'
  const usd = micro / 1_000_000
  const d = normalizeMoneyDecimalPlaces(decimals)
  const compact = Math.abs(usd) >= 1_000_000
  const threshold = 10 ** -d
  const tiny = preserveSmallAmounts && Math.abs(usd) > 0 && Math.abs(usd) < threshold
  return numberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: narrowSymbol ? 'narrowSymbol' : 'symbol',
    notation: compact ? 'compact' : 'standard',
    minimumFractionDigits: compact ? 0 : Math.min(2, d),
    maximumFractionDigits: compact ? Math.min(2, d) : tiny ? Math.max(d, 6) : d,
  }).format(usd)
}

export function formatQuota(micro: number, locale: string): string {
  if (!Number.isFinite(micro)) return '—'
  const quota = (micro / 1_000_000) * QUOTA_PER_USD
  return numberFormat(locale, { maximumFractionDigits: 0 }).format(quota)
}

export function formatCount(n: number, locale: string): string {
  return numberFormat(locale, { notation: n >= 100_000 ? 'compact' : 'standard' }).format(n)
}

/// 倍率展示：后端 NUMERIC 原样下发（"1.000000" / "0.9000"），表格里一列六位零
/// 是噪音——去掉尾零、最多保留 4 位（对齐 new-api 倍率表的写法 1 / 2.5 / 0.075）。
/// 字符串处理不经浮点：倍率进 JS Number 再回字符串会把 0.075 变成 0.07500000000000001 之类。
export function formatRatio(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '—'
  const s = String(raw)
  if (!s.includes('.')) return s
  const [int, frac] = s.split('.')
  const trimmed = frac.slice(0, 4).replace(/0+$/, '')
  return trimmed === '' ? int : `${int}.${trimmed}`
}

/// 后端占比一律以基点（万分之一）整数下发，展示层统一转百分比。
export function formatBp(bp: number, locale: string): string {
  return numberFormat(locale, {
    style: 'percent',
    minimumFractionDigits: 1,
    maximumFractionDigits: 2,
  }).format(bp / 10_000)
}

/// 生成速度后端下发「每千秒 token 数」整数（避免浮点），展示层还原 tok/s。
export function formatTokensPerSec(per1kSec: number, locale: string): string {
  return numberFormat(locale, { maximumFractionDigits: 1 }).format(per1kSec / 1_000)
}

export interface SimulatorInput {
  basePricePer1mMicro?: number
  modelRatio: number
  completionRatio: number
  cacheRatio: number
  /// 缓存写入倍率（Anthropic cache_creation；缺省 1 = 按常规输入计）。
  cacheWriteRatio?: number
  groupRatio: number
  promptTokens: number
  cachedTokens: number
  cacheWriteTokens?: number
  completionTokens: number
}

/// 定价模拟器（展示层估算；权威语义在后端 pricing 引擎）：
/// (常规×1 + 缓存读×cache + 缓存写×cacheWrite + 补全×completion) × model × group × $2/1M。
/// prompt 三段互斥，与后端 `TokenUsage::prompt_uncached()` 同口径。
export function simulateChargeMicro(input: SimulatorInput): number {
  const cached = Math.min(input.cachedTokens, input.promptTokens)
  const cacheWrite = Math.min(input.cacheWriteTokens ?? 0, input.promptTokens - cached)
  const weighted =
    (input.promptTokens - cached - cacheWrite) +
    cached * input.cacheRatio +
    cacheWrite * (input.cacheWriteRatio ?? 1) +
    input.completionTokens * input.completionRatio
  return Math.round(weighted * input.modelRatio * input.groupRatio * (input.basePricePer1mMicro ?? 2_000_000) / 1_000_000)
}
