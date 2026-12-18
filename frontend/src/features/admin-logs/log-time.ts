import { dateTimeFormat } from '@/lib/intl-cache'

export const logTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone

export function logInstant(ts: string | null) {
  if (!ts) return ''
  const raw = ts.trim().replace(' ', 'T')
  const date = new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : `${raw}Z`)
  return Number.isFinite(date.getTime()) ? date.toISOString() : ''
}

export function logTime(ts: string, locale: string, full = false) {
  const instant = logInstant(ts)
  if (!instant) return '—'
  return dateTimeFormat(locale, {
    timeZone: logTimezone, year: full ? 'numeric' : undefined, month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    fractionalSecondDigits: full ? 3 : undefined, timeZoneName: full ? 'shortOffset' : undefined,
  }).format(new Date(instant))
}
