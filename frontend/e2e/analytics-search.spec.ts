import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { LOG_MAX_HOURS, logsWindow, reportLogWindow } from '../src/features/analytics/search'

test('分析自然日：以报表时区单独计算两个零点，覆盖夏令时与长窗口', () => {
  const range = (start: string, end = start, timezone = 'America/Los_Angeles') => reportLogWindow({
    start_date: start, end_date: end, timezone, start_at: `${start} 00:00:00`, end_at: `${end} 23:00:00`, generated_at: `${end} 23:59:59`,
  })
  expect(range('2026-12-15', '2026-12-15', 'Unsupported/Zone')).toBeUndefined()
  expect(range('2026-03-08')).toEqual({ from: '2026-03-08T08:00:00.000Z', to: '2026-03-09T07:00:00.000Z' })
  expect(range('2026-11-01')).toEqual({ from: '2026-11-01T07:00:00.000Z', to: '2026-11-02T08:00:00.000Z' })
  expect(range('2026-01-01', '2026-12-31', 'Asia/Shanghai')).toEqual({ from: '2025-12-31T16:00:00.000Z', to: '2026-12-31T16:00:00.000Z' })
})

// 纯逻辑用例，不起浏览器。

test('分析窗口带进日志页：不超过后端上限用 hours，更长的改用绝对起点，不被静默截成 90 天', () => {
  expect(logsWindow(1)).toEqual({ hours: 24 })
  expect(logsWindow(7)).toEqual({ hours: 168 })
  expect(logsWindow(90)).toEqual({ hours: 2160 })
  const now = Date.parse('2026-10-23T12:00:00Z')
  // 91 天起就超过 2160 小时：日志页拿 hours 会被后端钳成 90 天
  expect(logsWindow(91, now)).toEqual({ from: '2026-07-24T12:00:00.000Z' })
  expect(logsWindow(366, now)).toEqual({ from: '2025-10-22T12:00:00.000Z' })
})

test('LOG_MAX_HOURS 与后端 hours 钳位同值', () => {
  const rust = readFileSync(fileURLToPath(new URL('../../crates/okapi-console/src/logs.rs', import.meta.url)), 'utf8')
  const clamp = /fn hours\(&self\)[^}]*clamp\(1,\s*(\d+)\)/.exec(rust)
  expect(Number(clamp?.[1])).toBe(LOG_MAX_HOURS)
})
