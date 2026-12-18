import { expect, test } from '@playwright/test'
import { percentCeiling } from '../src/lib/chart'
import { formatMoney, formatAverageMoney } from '../src/lib/money'
import { logMoney } from '../src/features/logs/types'

/// 不经浏览器的纯函数回归：显示精度与图表刻度。

test('单笔调用金额跟随后台小数位，但不足最小显示单位的非零小额保留有效位，不显示成 $0.00', () => {
  // 缺省 2 位小数：普通金额照常四舍五入，同一笔小额在日志里必须原样可见
  expect(formatMoney(3_400, 'en-US')).toBe('$0.00')
  expect(logMoney(3_400, 'en-US')).toBe('$0.0034')
  expect(logMoney(1, 'en-US')).toBe('$0.000001')
  expect(logMoney(316_447, 'en-US')).toBe('$0.32')
  expect(logMoney(2_000_000, 'en-US')).toBe('$2.00')
  expect(logMoney(0, 'en-US')).toBe('$0.00')
})

test('每次请求均价：先除再格式化，非零微额、真零与无请求互不混淆', () => {
  expect(formatAverageMoney(1_000_000, 1_000, 'zh-CN')).toBe('US$0.001')
  expect(formatAverageMoney(1, 1, 'en-US')).toBe('$0.000001')
  expect(formatAverageMoney(1, 3, 'en-US')).toBe('<$0.000001')
  expect(formatAverageMoney(-1, 3, 'en-US')).toBe('>-$0.000001')
  expect(formatAverageMoney(0, 3, 'en-US')).toBe('$0.00')
  expect(formatAverageMoney(0, 0, 'en-US')).toBe('—')
  expect(formatAverageMoney(168_000_000, 8_400, 'en-US')).toBe('$0.02')
})

test('比率图纵轴：小比率按数据收紧到整齐的上限，过半或无数据时画到 100%', () => {
  expect(percentCeiling(0.82)).toBe(1)
  expect(percentCeiling(1)).toBe(2)
  expect(percentCeiling(4.2)).toBe(10)
  expect(percentCeiling(20)).toBe(25)
  expect(percentCeiling(41.9)).toBe(100)
  expect(percentCeiling(99.9)).toBe(100)
  expect(percentCeiling(0)).toBe(100)
  expect(percentCeiling(Number.NaN)).toBe(100)
  expect(percentCeiling(0.004)).toBeCloseTo(0.005, 9)
})
