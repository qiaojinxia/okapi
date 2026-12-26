// Intl 格式化器构造一次要几十微秒，而表格每个单元格、坐标轴每个刻度、每次渲染都要格式化；
// 按语言 + 选项缓存复用。无 options 时走零 JSON.stringify 快路径。
const defaultNumberFormats = new Map<string, Intl.NumberFormat>()
const numberFormats = new Map<string, Intl.NumberFormat>()
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>()

export function numberFormat(locale: string | undefined, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  if (!options) {
    const k = locale ?? ''
    let formatter = defaultNumberFormats.get(k)
    if (!formatter) {
      formatter = new Intl.NumberFormat(locale)
      defaultNumberFormats.set(k, formatter)
    }
    return formatter
  }
  const key = `${locale ?? ''}|${JSON.stringify(options)}`
  let formatter = numberFormats.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, options)
    numberFormats.set(key, formatter)
  }
  return formatter
}

export function formatNumber(value: number, locale: string | undefined): string {
  return numberFormat(locale).format(value)
}

export function dateTimeFormat(locale: string | undefined, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${options ? JSON.stringify(options) : ''}`
  let formatter = dateTimeFormats.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options)
    dateTimeFormats.set(key, formatter)
  }
  return formatter
}
