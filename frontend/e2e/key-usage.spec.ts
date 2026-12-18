import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import type { LogStats } from '../src/features/logs/types'
import { tokenTrendPoints } from '../src/features/portal-keys/KeyUsageSparkline'

const stats: LogStats = {
  records: 77, settled: 73, failed: 3, refunded: 1, pending: 0,
  amount_micro: 869, refunded_amount_micro: 202,
  prompt_tokens: 90000, completion_tokens: 12000, cached_tokens: 2000, cache_read_samples: 74,
  avg_latency_ms: 2400, latency_samples: 73, avg_ttft_ms: 120, ttft_samples: 70,
}
const emptyStats: LogStats = {
  records: 0, settled: 0, failed: 0, refunded: 0, pending: 0,
  amount_micro: 0, refunded_amount_micro: 0,
  prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, cache_read_samples: 0,
  avg_latency_ms: null, latency_samples: 0, avg_ttft_ms: null, ttft_samples: 0,
}
const keys = [42, 43].map((id) => ({
  id, name: 'production', key_prefix: `sk-fixture-${id}`, status: id === 42 ? 1 : 2,
  used_micro: 100, amount_micro: 100, requests: 1, rpm_limit: null,
  created_at: '2026-09-28T00:00:00Z', group_override: null, ip_allowlist: null,
  usage_trend: {
    days: ['2026-09-22', '2026-09-23', '2026-09-24', '2026-09-25', '2026-09-26', '2026-09-27', '2026-09-28'],
    tokens: id === 42 ? [0, 150, 20, 500, 320, 1000, 400] : [0, 0, 0, 0, 0, 0, 0],
    timezone: 'UTC',
  },
}))
/// 密钥用量折线（`/api/me/logs/series`）夹具：#42 最近七天与列表迷你折线同一组 Token（合计 2,390），#43 全零。
/// 金额特意取 ≥ US$0.01：既有用例在汇总加载中断言"页面里没有 US$0.00"，折线读数不能抢这个前缀。
const seriesTokens = [0, 150, 20, 500, 320, 1000, 400]
const seriesRequests = [0, 2, 1, 4, 3, 8, 5]
const seriesAmount = [0, 2_000_000, 500_000, 3_000_000, 1_500_000, 6_000_000, 2_500_000]
function seriesFor(url: URL) {
  const id = Number(url.searchParams.get('api_key_id')), n = Number(url.searchParams.get('days') ?? 7)
  const end = Date.UTC(2026, 8, 28)
  const data = Array.from({ length: n }, (_, i) => {
    const day = new Date(end - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10)
    const k = i - (n - 7)  // 与最近七天对齐；更早的日子（30 天窗口）只有一个小尖峰
    const live = id === 42
    return {
      day, errors: 0,
      requests: live ? (k >= 0 ? seriesRequests[k] : i === 3 ? 6 : 0) : 0,
      tokens: live ? (k >= 0 ? seriesTokens[k] : i === 3 ? 4000 : 0) : 0,
      amount_micro: live ? (k >= 0 ? seriesAmount[k] : i === 3 ? 4_000_000 : 0) : 0,
    }
  })
  return { scope: 'user', api_key_id: id, days: n, window: { start_date: data[0].day, end_date: data[n - 1].day, timezone: 'UTC' }, data }
}
const log = {
  id: 99, request_id: 'aaaaaaaa-0000-4000-8000-000000000042', api_key_id: 42, key_name: 'production',
  model: 'fixture-model', log_type: 2, status: 20, is_stream: true,
  usage: { prompt_tokens: 1000, completion_tokens: 500, cached_tokens: 200, reasoning_tokens: 0,
    cache_read_reported: true, cache_write_reported: true, cache_write_tokens: 0 },
  amount_micro: 869, original_amount_micro: 869, discount_micro: 0, pricing_snapshot: null,
  error_code: null, latency_ms: 2400, ttft_ms: 120, created_at: '2026-09-28T12:00:00Z',
}

async function prepare(page: Page, mode: 'account' | 'key' | 'legacy' = 'account', language = 'zh-CN') {
  const queries: URL[] = []
  await page.addInitScript(({ mode, language }) => {
    localStorage.setItem('okapi.key', 'key-usage-fixture')
    if (mode !== 'legacy') localStorage.setItem('okapi.login-mode', mode)
    localStorage.setItem('okapi.usage-scope', 'key')
    localStorage.setItem('okapi.lang', language)
    localStorage.setItem('okapi.theme', language === 'en' ? 'dark' : 'light')
  }, { mode, language })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.route('**/*', (route) => {
    const request = route.request(), url = new URL(request.url())
    if (request.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()
    expect(request.method(), '查看统计不应产生写请求').toBe('GET')
    queries.push(url)
    const responses: Record<string, unknown> = {
      '/api/me': { user_id: 7, key_id: 1, has_web_session: mode !== 'key', role: 1, permissions: [], balance_micro: 20000000, group: 'default' },
      '/api/notice': { notice: null }, '/api/pricing': { models: [], groups: [] },
      '/api/me/keys': { data: keys, total: keys.length }, '/api/me/groups': { data: [] },
      '/api/me/logs/stat': url.searchParams.get('api_key_id') === '42' ? stats : emptyStats,
      '/api/me/logs/series': seriesFor(url),
      '/api/me/logs': { data: [log], scope: 'user', next_before: null },
    }
    return route.fulfill({ json: responses[url.pathname] ?? { data: [] } })
  })
  return queries
}

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

test('密钥停用：慢请求与列表刷新期间仅锁定当前行，另一把密钥可重开编辑并保留草稿', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const toggle = gate(), refresh = gate()
  const rows = [{ ...keys[0] }, { ...keys[1], name: 'service-2' }]
  const writes: unknown[] = []
  let refreshing = false
  await page.route('**/api/me/keys?*', async route => {
    if (rows[0].status === 2) {
      refreshing = true
      await refresh.ready
    }
    await route.fulfill({ json: { data: rows, total: rows.length, key_limits_supported: true } })
  })
  await page.route('**/api/me/keys/42', async route => {
    writes.push([route.request().method(), route.request().postDataJSON()])
    await toggle.ready
    rows[0].status = 2
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/portal/keys')
  const first = page.getByRole('row').filter({ hasText: 'production' })
  const more = first.getByRole('button', { name: '更多操作' })
  const edit = page.getByRole('row').filter({ hasText: 'service-2' }).getByRole('button', { name: '编辑', exact: true })
  await more.click()
  await page.getByRole('menuitem', { name: '停用', exact: true }).click()
  await expect(first).toContainText('正在停用…')
  await expect(more).toBeDisabled()
  await expect(first.getByRole('button', { name: '编辑', exact: true })).toBeDisabled()
  await expect(first.locator('[data-slot=key-quick-quota]')).toBeDisabled()
  await more.evaluate((button: HTMLButtonElement) => button.click())
  await expect(page.getByRole('menu')).toHaveCount(0)
  await edit.click()
  const dialog = page.getByRole('dialog', { name: '编辑密钥' })
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeEnabled()
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await edit.click()
  const name = dialog.getByLabel('名称', { exact: true })
  await name.fill('unsaved-service-2')
  toggle.release()
  await expect.poll(() => refreshing).toBe(true)
  await expect(more).toBeDisabled()
  await expect(save).toBeEnabled()
  refresh.release()
  await expect(first.getByText('停用', { exact: true })).toBeVisible()
  await expect(more).toBeEnabled()
  await expect(page.getByText('已停用 production', { exact: true })).toBeVisible()
  await expect(name).toHaveValue('unsaved-service-2')
  await expect(save).toBeEnabled()
  expect(writes).toEqual([['PATCH', { status: 2 }]])
})

test('密钥停用失败：保留另一把密钥的草稿、解锁本行并允许重试', async ({ page }) => {
  await prepare(page)
  const toggle = gate()
  const writes: unknown[] = []
  const data = keys.map(key => ({ ...key }))
  await page.route('**/api/me/keys?*', route => route.fulfill({ json: { data, total: data.length } }))
  await page.route('**/api/me/keys/42', async route => {
    writes.push(route.request().postDataJSON())
    await toggle.ready
    if (writes.length === 1) return route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
    data[0].status = 2
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/portal/keys')
  const rows = page.locator('tbody tr')
  const more = rows.first().getByRole('button', { name: '更多操作' })
  const disable = page.getByRole('menuitem', { name: '停用', exact: true })
  await more.click()
  await disable.click()
  await expect(more).toBeDisabled()
  await rows.nth(1).getByRole('button', { name: '编辑', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '编辑密钥' })
  const name = dialog.getByLabel('名称', { exact: true })
  await name.fill('service-2')
  toggle.release()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await expect(more).toBeEnabled()
  await expect(rows.first().getByText('启用', { exact: true })).toBeVisible()
  await expect(name).toHaveValue('service-2')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
  await name.fill('production')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await more.click()
  await disable.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await expect(rows.first().getByText('停用', { exact: true })).toBeVisible()
  await expect(more).toBeEnabled()
  expect(writes).toEqual([{ status: 2 }, { status: 2 }])
})

test('密钥筛选：等待中保留旧行但不可操作，返回恢复前缀，切换登录即清空', async ({ page }) => {
  await prepare(page)
  const response = gate()
  const prefix = 'sk-okapi-1234567'
  const queries: string[] = []
  await page.route('**/api/me/keys?*', async route => {
    const query = new URL(route.request().url()).searchParams.get('q')
    if (query) {
      queries.push(query)
      await response.ready
    }
    const data = [{ ...keys[0], key_prefix: prefix }, keys[1]].filter(key => !query || key.key_prefix.includes(query))
    await route.fulfill({ json: { data, total: data.length, key_limits_supported: true } })
  })
  await page.goto('/portal/keys')
  const search = page.getByRole('searchbox', { name: /搜索密钥/ })
  const table = page.getByRole('table', { name: '密钥', exact: true })
  const rows = table.locator('tbody tr')
  const usage = page.getByRole('button', { name: '查看 production（#42）用量统计', exact: true })
  await expect(rows).toHaveCount(2)
  await expect(usage).toBeEnabled()
  const originalTable = await table.elementHandle()
  await search.fill(prefix + 'secret-never-send')
  await expect(search).toHaveValue(prefix)
  await expect(table).toHaveAttribute('aria-busy', 'true')
  await expect(page.getByRole('status').filter({ hasText: '正在筛选…' })).toBeVisible()
  await expect.poll(() => queries).toEqual([prefix])
  expect(await originalTable.evaluate(node => node.isConnected)).toBe(true)
  await expect(rows).toHaveCount(2)
  await expect(usage).toBeDisabled()
  await expect(rows.first().locator('[data-slot=key-quick-quota]')).toBeDisabled()
  await expect(rows.last().getByRole('button', { name: '编辑', exact: true })).toBeDisabled()
  await expect(rows.last().getByRole('button', { name: '更多操作' })).toBeDisabled()
  response.release()
  await expect(rows).toHaveCount(1)
  await expect(table).toHaveAttribute('aria-busy', 'false')
  await usage.click()
  await page.getByRole('dialog').getByRole('link', { name: '查看近 7 天明细' }).click()
  await expect(page).toHaveURL(url => url.pathname === '/portal/logs' && url.searchParams.get('scope') === 'user' && url.searchParams.get('api_key_id') === '42' && url.searchParams.get('start_date') === '2026-09-22')
  await page.goBack()
  await expect(page).toHaveURL(/\/portal\/keys$/)
  await expect(search).toHaveValue(prefix)
  await expect(rows).toHaveCount(1)
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state]))).not.toContain(prefix)
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'okapi.key' })))
  await expect(search).toHaveValue('')
  await expect(rows).toHaveCount(2)
  expect(queries.every(query => query === prefix)).toBe(true)
})

test('密钥折线坐标：固定七天、零基线与大数范围稳定，不制造虚假波动', () => {
  expect(tokenTrendPoints([0, 0, 0, 0, 0, 0, 0]).split(' ').every((point) => point.endsWith(',25'))).toBe(true)
  expect(tokenTrendPoints([5, 5, 5, 5, 5, 5, 5]).split(' ').every((point) => point.endsWith(',3'))).toBe(true)
  const points = tokenTrendPoints([0, 1, 999, 1_000_000_000, 50, 0, 200]).split(' ').map((p) => p.split(',').map(Number))
  expect(points).toHaveLength(7)
  expect(points[0]).toEqual([3, 25])
  expect(points[3][1]).toBe(3)
  for (const [x, y] of points) {
    expect(x).toBeGreaterThanOrEqual(3)
    expect(x).toBeLessThanOrEqual(101)
    expect(y).toBeGreaterThanOrEqual(3)
    expect(y).toBeLessThanOrEqual(25)
  }
})

for (const { width, language } of [{ width: 1920, language: 'zh-CN' }, { width: 1440, language: 'en' }, { width: 1024, language: 'zh-CN' }]) {
  test(`密钥行内折线 ${width} ${language}：固定列宽和行高，零与缺失区别，点击打开对应统计`, async ({ page }) => {
    const queries = await prepare(page, 'account', language)
    await page.setViewportSize({ width, height: 900 })
    await page.route('**/api/me/keys?*', (route) => route.fulfill({ json: {
      data: [...keys, { ...keys[0], id: 44, usage_trend: null }, { ...keys[0], id: 45, usage_trend: { timezone: 'UTC', days: [] } }], total: 4,
    } }))
    await page.goto('/portal/keys')
    const charts = page.locator('[data-slot="key-usage-sparkline"]')
    await expect(charts).toHaveCount(4)
    await expect(charts.nth(0)).toHaveAttribute('data-state', 'ready')
    await expect(charts.nth(0).locator('[data-slot="key-trend-total"]')).toHaveText('2,390')
    await expect(charts.nth(1)).toHaveAttribute('data-state', 'empty')
    for (const i of [2, 3]) {
      await expect(charts.nth(i)).toHaveAttribute('data-state', 'unavailable')
      await expect(charts.nth(i).locator('svg')).toHaveCount(0)
    }
    const table = page.getByRole('table', { name: language === 'en' ? 'Keys' : '密钥', exact: true })
    await expect(table.locator('thead th').first()).toHaveText(language === 'en' ? 'Name' : '名称')
    await expect(table.locator('thead th').nth(2)).toHaveText('Token')
    await expect(table.getByRole('columnheader', { name: language === 'en' ? 'Prefix' : '前缀', exact: true })).toHaveCount(0)
    await expect(table.getByRole('columnheader', { name: language === 'en' ? 'Tokens · 7 days' : '近 7 天 Token', exact: true })).toBeVisible()
    for (const row of await table.locator('tbody tr').all()) expect((await row.boundingBox())!.height).toBe(56)
    for (const chart of await charts.all()) {
      expect((await chart.boundingBox())!.width).toBeGreaterThanOrEqual(120)
      expect((await chart.boundingBox())!.width).toBeLessThanOrEqual(160)
      expect((await chart.boundingBox())!.height).toBe(32)
    }
    if (width >= 1440) {
      expect(await page.locator('[data-slot="table-viewport"]').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      await expect(table.getByRole('columnheader').last()).toBeInViewport({ ratio: 1 })
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await charts.first().focus()
    await expect(page.getByRole('tooltip')).toContainText('2,390')
    await expect(page.getByRole('tooltip')).toContainText('09-27: 1,000')
    await expect(page.getByRole('tooltip')).toContainText('UTC')
    await page.keyboard.press('Escape')
    await charts.first().press('Enter')
    const dialog = page.getByRole('dialog', { name: language === 'en' ? 'Key usage overview' : '密钥用量概览' })
    await expect(dialog).toContainText('#42')
    await expect.poll(() => queries.filter((url) => url.pathname === '/api/me/logs/stat').length).toBe(1)
    await dialog.locator('header').getByRole('button').click()
    await charts.nth(1).click()
    await expect(dialog).toContainText('#43')
    await dialog.locator('header').getByRole('button').click()
    await page.getByRole('main').getByRole('heading', { name: language === 'en' ? 'Keys' : '密钥', exact: true }).click()
    await page.screenshot({ path: `test-results/key-sparkline-${width}-${language}.png`, animations: 'disabled' })
  })
}

for (const mode of ['account', 'key', 'legacy'] as const) {
  test(`密钥用量 ${mode}：按需加载独立汇总，Token 指标跳转保留准确密钥与统计范围`, async ({ page }) => {
    const queries = await prepare(page, mode)
    await page.goto('/portal/keys')
    const opener = page.getByRole('button', { name: '查看 production（#42）用量统计', exact: true })
    await expect(opener).toBeVisible()
    expect(queries.filter((url) => url.pathname === '/api/me/logs/stat')).toHaveLength(0)
    await opener.focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
    await expect(dialog).toContainText('#42')
    await expect(dialog).toContainText('近 30 天汇总')
    await expect(dialog).toContainText('US$0.000869')
    await expect(dialog).toContainText('已排除退款 US$0.000202')
    await expect(dialog).toContainText('结算 73 · 失败 3 · 退款 1')
    await expect(dialog).toContainText('已上报 74 / 77 条；缺失不作零')
    await expect(dialog).toContainText('120 ms')
    const requests = queries.filter((url) => url.pathname === '/api/me/logs/stat')
    expect(requests).toHaveLength(1)
    expect(Object.fromEntries(requests[0].searchParams)).toEqual({ scope: 'user', api_key_id: '42' })

    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(opener).toBeFocused()
    await opener.click()
    await dialog.getByRole('button', { name: /输入 Token.*90,000/ }).click()
    await expect(page).toHaveURL(/\/portal\/logs\?scope=user&api_key_id=42$/)
    await expect(page.getByRole('combobox', { name: '筛选密钥', exact: true })).toHaveValue('42')
    await expect(page.getByRole('region', { name: '筛选范围汇总' })).toContainText('90,000')
    const latest = queries.filter((url) => url.pathname === '/api/me/logs' || url.pathname === '/api/me/logs/stat').slice(-2)
    expect(latest.map((url) => url.pathname).sort()).toEqual(['/api/me/logs', '/api/me/logs/stat'])
    for (const url of latest) {
      expect(url.searchParams.get('scope')).toBe('user')
      expect(url.searchParams.get('api_key_id')).toBe('42')
      expect(url.searchParams.has('start_date')).toBe(false)
    }
    await page.reload()
    await expect(page.getByRole('combobox', { name: '筛选密钥', exact: true })).toHaveValue('42')
    await page.getByRole('button', { name: `展开 ${log.request_id} 的明细`, exact: true }).click()
    await expect(page.getByRole('dialog', { name: '请求与账单详情' })).toContainText('缓存读取')
  })
}

test('密钥用量：轮询暂时缺行不关抽屉或重置时段，关闭后不自动重开', async ({ page }) => {
  await page.clock.install()
  await prepare(page)
  let present = true, hits = 0
  await page.route('**/api/me/keys?*', route => {
    const data = present ? [{ ...keys[0], name: hits ? 'renamed' : 'production' }] : [keys[1]]
    hits++
    return route.fulfill({ json: { total: data.length, data } })
  })
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
  const range = dialog.getByRole('button', { name: '近 30 天', exact: true })
  await range.click()
  const details = dialog.getByRole('link', { name: '查看近 30 天明细' })
  await expect(details).toHaveAttribute('href', /api_key_id=42.*start_date=2026-08-30/)
  const first = await dialog.elementHandle()
  for (const visible of [false, true, false]) {
    present = visible
    const prior = hits
    await page.clock.fastForward(31_000)
    await expect.poll(() => hits).toBeGreaterThan(prior)
    await expect(page.locator('main tbody')).toContainText(visible ? '#42' : '#43')
    expect(await first.evaluate(node => node.isConnected)).toBe(true)
    await expect(dialog).toContainText('#42')
    if (present) await expect(dialog).toContainText('renamed')
    await expect(range).toHaveAttribute('aria-pressed', 'true')
    await expect(details).toHaveAttribute('href', /api_key_id=42.*start_date=2026-08-30/)
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('searchbox', { name: /搜索密钥/ })).toBeFocused()
  present = true
  await page.clock.fastForward(31_000)
  await expect(page.getByRole('button', { name: '查看 renamed（#42）用量统计' })).toBeVisible()
  await expect(dialog).toHaveCount(0)
})

test('密钥用量：连续两次全量列表确认移除才关闭，暂时缺行不误报启用', async ({ page }) => {
  await page.clock.install()
  await prepare(page)
  let hits = 0
  await page.route('**/api/me/keys?*', route => {
    const data = hits++ === 0 ? [keys[0]] : []
    return route.fulfill({ json: { total: data.length, data } })
  })
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
  await expect(dialog).toContainText('启用')
  await page.clock.fastForward(31_000)
  await expect(dialog).toContainText('状态待确认')
  await expect(dialog).not.toContainText('启用')
  await page.clock.fastForward(31_000)
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('searchbox', { name: /搜索密钥/ })).toBeFocused()
  expect(hits).toBe(3)
})

test('密钥用量：明确失权后立即关闭且不自动重开', async ({ page }) => {
  await page.clock.install()
  await prepare(page)
  let denied = false
  await page.route('**/api/me/keys?*', route => denied
    ? route.fulfill({ status: 403, json: { error: { code: 'permission_denied' } } })
    : route.fallback())
  await page.goto('/portal/keys')
  const opener = page.getByRole('button', { name: '查看 production（#42）用量统计' })
  await opener.click()
  const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
  await expect(dialog).toBeVisible()
  denied = true
  await page.clock.fastForward(31_000)
  await page.clock.fastForward(2_000)
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('密钥不存在或已无权查看。')).toBeVisible()
  denied = false
  await page.clock.fastForward(31_000)
  await expect(opener).toBeVisible()
  await expect(dialog).toHaveCount(0)
})

test('密钥汇总：有记录但没有采集缓存或首字延迟时显示破折号', async ({ page }) => {
  await prepare(page)
  await page.route('**/api/me/logs/stat?*', route => route.fulfill({ json: { ...emptyStats, records: 1, settled: 1 } }))
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
  await expect(dialog.getByRole('button', { name: /^缓存读取/ })).toContainText('—')
  await expect(dialog.getByRole('button', { name: /^平均首字延迟/ })).toContainText('—')
  await expect(dialog).not.toContainText('近 30 天暂无用量记录')
})

test('同名与停用密钥：切换后无旧数据串入，空记录与未采集不伪装为零', async ({ page }) => {
  const queries = await prepare(page)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/me/logs/stat?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('api_key_id') !== '42') return route.fallback()
    await gate
    return route.fulfill({ json: stats })
  })
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
  await expect(dialog.getByRole('region', { name: '筛选范围汇总' })).toHaveAttribute('aria-busy', 'true')
  await expect(dialog).not.toContainText('US$0.00')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '查看 production（#43）用量统计' }).click()
  await expect(dialog).toContainText('#43')
  await expect(dialog).toContainText('停用')
  await expect(dialog).toContainText('近 30 天暂无用量记录。')
  release()
  await expect(dialog).not.toContainText('90,000')
  await expect(dialog.getByRole('region', { name: '用量趋势' }).locator('.recharts-surface')).toHaveCount(0)
  await dialog.getByRole('link', { name: '查看近 7 天明细' }).click()
  await expect(page).toHaveURL(url => url.searchParams.get('api_key_id') === '43' && url.searchParams.get('start_date') === '2026-09-22')
  await expect.poll(() => queries.filter((url) => url.pathname === '/api/me/logs').at(-1)?.searchParams.get('api_key_id')).toBe('43')
})

for (const width of [1024, 1440, 1920]) test(`密钥列表 ${width}：紧凑名称列、桌面完整展示、窄屏名称首列固定与统一行高`, async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width, height: 900 })
  const longName = 'production-客服机器人-上海团队-长名称用于验证列宽和省略'.repeat(3)
  await page.route('**/api/me/keys?*', (route) => route.fulfill({ json: {
    total: 3, data: [
      { ...keys[0], name: 'web' },
      { ...keys[0], id: 44, name: longName, group_override: 'vip', model_allowlist: ['model-a', 'model-b'], ip_allowlist: ['10.0.0.0/8'], expires_at: '2030-10-01T12:30:00Z', requests: 999999999999, rpm_limit: 123456789 },
      { ...keys[1], name: '222' },
    ],
  } }))
  await page.goto('/portal/keys')
  const rows = page.locator('tbody tr')
  await expect(rows).toHaveCount(3)
  const tokenCell = rows.nth(1).locator('td').nth(2)
  const nameCell = rows.nth(1).locator('td').first()
  expect((await tokenCell.boundingBox())!.width).toBeGreaterThanOrEqual(160)
  expect((await nameCell.boundingBox())!.width).toBeGreaterThanOrEqual(132)
  expect((await nameCell.boundingBox())!.width).toBeLessThanOrEqual(200)
  await expect(nameCell).toHaveAttribute('title', longName)
  const label = nameCell.getByRole('button').locator('span')
  expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await expect(page.getByRole('columnheader', { name: '名称', exact: true })).toHaveCSS('text-align', 'left')
  await expect(page.getByRole('columnheader', { name: '有效期', exact: true })).toHaveCSS('text-align', 'left')
  await expect(page.getByRole('columnheader', { name: '消费 / 额度', exact: true })).toHaveCSS('text-align', 'left')
  await expect(page.getByRole('columnheader', { name: '累计请求', exact: true })).toHaveCSS('text-align', 'left')
  await expect(page.getByRole('columnheader', { name: 'RPM 上限', exact: true })).toHaveCSS('text-align', 'left')
  const actionsHeader = page.getByRole('columnheader', { name: '操作', exact: true })
  await expect(actionsHeader).toHaveCSS('text-align', 'center')
  const headerBounds = (await actionsHeader.boundingBox())!
  for (const row of await rows.all()) {
    expect((await row.boundingBox())!.height).toBe(56)
    await expect(row.locator('td').nth(4)).toHaveCSS('text-align', 'left')
    await expect(row.locator('td').nth(5)).toHaveCSS('text-align', 'left')
    await expect(row.locator('td').nth(6)).toHaveCSS('text-align', 'left')
    const cell = row.locator('td').first()
    await expect(cell).toHaveCSS('text-align', 'left')
    const rect = (await cell.boundingBox())!
    const content = (await cell.locator(':scope > div').boundingBox())!
    expect(Math.abs(content.y + content.height / 2 - rect.y - rect.height / 2)).toBeLessThan(1)
    for (const item of [cell.getByRole('button'), cell.locator(':scope > div > span')]) {
      const bounds = (await item.boundingBox())!
      expect(Math.abs(bounds.x - content.x)).toBeLessThan(1)
    }
    const actions = row.locator('td').nth(5)
    const actionBounds = (await actions.boundingBox())!
    const groupBounds = (await actions.getByRole('group').boundingBox())!
    expect(Math.abs(groupBounds.x + groupBounds.width / 2 - headerBounds.x - headerBounds.width / 2)).toBeLessThan(1)
    for (const button of await actions.getByRole('button').all()) {
      const bounds = (await button.boundingBox())!
      expect(bounds.x).toBeGreaterThanOrEqual(actionBounds.x)
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(actionBounds.x + actionBounds.width)
      expect(Math.abs(bounds.y + bounds.height / 2 - actionBounds.y - actionBounds.height / 2)).toBeLessThan(1)
    }
  }
  const viewport = page.locator('[data-slot="table-viewport"]')
  if (width >= 1440) {
    expect(await viewport.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await expect(rows.first().getByRole('button', { name: '更多操作', exact: true })).toBeInViewport({ ratio: 1 })
  } else {
    expect(await viewport.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  }
  await expect(rows.nth(1).locator('time')).toHaveAttribute('datetime', '2030-10-01T12:30:00Z')
  await expect(rows.nth(1).locator('time > span')).toHaveCount(2)
  const left = (await nameCell.boundingBox())!.x
  await page.locator('[data-slot="table-viewport"]').evaluate((el) => { el.scrollLeft = el.scrollWidth })
  expect(Math.abs((await nameCell.boundingBox())!.x - left)).toBeLessThan(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.locator('[data-slot="table-viewport"]').evaluate((el) => { el.scrollLeft = 0 })
  await page.screenshot({ path: `test-results/key-list-layout-${width}.png`, animations: 'disabled' })
})

for (const { width, language } of [{ width: 1440, language: 'zh-CN' }, { width: 1440, language: 'en' }, { width: 1920, language: 'zh-CN' }]) {
  test(`密钥整表视觉 ${width} ${language}：列头基线、信息层次与悬停一致`, async ({ page }) => {
    await prepare(page, 'account', language)
    await page.setViewportSize({ width, height: 1000 })
    await page.route('**/api/me/keys?*', (route) => route.fulfill({ json: {
      total: 14, data: Array.from({ length: 14 }, (_, index) => ({
        ...keys[index % 2], id: index + 42,
        name: ['production', '客服助手', 'web', 'development'][index % 4],
        key_prefix: `sk-okapi-fixture${index}`, status: index === 2 ? 2 : 1,
        usage_trend: index < 3 ? keys[index % 2].usage_trend : undefined,
        used_micro: index === 1 ? 8634700 : index === 2 ? 0 : 1100,
        quota_mode: index === 1 ? 1 : 0, quota_micro: index === 1 ? 50000000 : null,
        requests: index === 1 ? 1820 : index === 2 ? 0 : 18,
        rpm_limit: index === 1 ? 600 : null,
        expires_at: index === 1 ? '2030-10-01T12:30:00Z' : index === 2 ? '2020-10-01T12:30:00Z' : null,
      })),
    } }))
    await page.goto('/portal/keys')
    const table = page.getByRole('table')
    await expect(table.locator('tbody tr')).toHaveCount(14)
    await expect(table.locator('thead th')).toHaveText(language === 'en'
      ? ['Name', 'Status', 'Token', 'Spend / Limit', 'Expires', 'Actions', 'Tokens · 7 days', 'Requests', 'RPM limit', 'Created']
      : ['名称', '状态', 'Token', '消费 / 额度', '有效期', '操作', '近 7 天 Token', '累计请求', 'RPM 上限', '创建时间'])
    expect(await page.locator('[data-slot="table-viewport"]').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    for (const heading of await table.locator('thead th').all()) {
      expect(await heading.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
    for (const row of await table.locator('tbody tr').all()) expect((await row.boundingBox())!.height).toBe(56)
    const first = table.locator('tbody tr').first()
    const name = first.locator('td').first()
    const before = await name.evaluate((el) => getComputedStyle(el).backgroundColor)
    await first.locator('td').nth(1).hover()
    await expect.poll(() => name.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(before)
    const spend = first.locator('[data-slot=key-quick-quota] > span').first()
    const namePrimary = (await name.getByRole('button').boundingBox())!
    const spendPrimary = (await spend.locator(':scope > span').first().boundingBox())!
    const nameSecondary = (await name.locator(':scope > div > span').boundingBox())!
    const spendSecondary = (await spend.locator(':scope > span').last().boundingBox())!
    expect(Math.abs(namePrimary.y - spendPrimary.y)).toBeLessThan(1)
    expect(Math.abs(nameSecondary.y - spendSecondary.y)).toBeLessThan(1)
    await expect(name.locator(':scope > div > span')).toHaveCSS('font-size', '11px')
    await expect(spend.locator(':scope > span').last()).toHaveCSS('font-size', '11px')
    await page.locator('#main-content').getByRole('heading', { name: language === 'en' ? 'Keys' : '密钥', exact: true }).hover()
    await expect(page.locator('[data-slot="key-usage-sparkline"]').nth(3)).toHaveText(language === 'en' ? 'Upgrade needed' : '待升级')
    await page.screenshot({ path: `test-results/key-list-polished-${width}-${language}.png`, animations: 'disabled' })
  })
}

test('密钥趋势：旧后端与加载失败有明确状态，刷新后显示真实汇总', async ({ page }) => {
  const queries = await prepare(page)
  let updated = false
  await page.route('**/api/me/keys?*', (route) => route.fulfill({ json: {
    total: 3,
    data: updated ? [keys[0], keys[1], { ...keys[0], id: 44, usage_trend: null }] : [
      { ...keys[0], usage_trend: undefined }, keys[1], { ...keys[0], id: 44, usage_trend: null },
    ],
  } }))
  await page.goto('/portal/keys')
  await expect(page.getByText('当前后端未返回密钥趋势数据', { exact: false })).toBeVisible()
  const charts = page.locator('[data-slot="key-usage-sparkline"]')
  await expect(charts.nth(0)).toHaveText('待升级')
  await expect(charts.nth(0).locator('svg')).toHaveCount(0)
  await expect(charts.nth(1)).toContainText('暂无用量')
  await expect(charts.nth(1).locator('[data-slot="key-trend-total"]')).toHaveText('0')
  await expect(charts.nth(2)).toHaveText('暂不可用')
  updated = true
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(charts.nth(0)).toHaveAttribute('data-state', 'ready')
  await expect(charts.nth(0).locator('[data-slot="key-trend-total"]')).toHaveText('2,390')
  await expect(page.getByText('当前后端未返回密钥趋势数据', { exact: false })).toHaveCount(0)
  expect(queries.filter((q) => q.pathname === '/api/me/logs/stat')).toHaveLength(0)
})

test('统计失败可重试或进入明细；真实缓存零与无首字样本分别显示', async ({ page }) => {
  await prepare(page)
  let failures = true, count = 0
  await page.route('**/api/me/logs/stat?*', (route) => {
    count++
    return route.fulfill(failures ? { status: 500, json: { error: { code: 'internal_error' } } } : {
      json: { ...stats, cached_tokens: 0, cache_read_samples: 77, avg_ttft_ms: null, ttft_samples: 0 },
    })
  })
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
  await expect(dialog).toContainText('汇总暂不可用，仍可查看明细')
  await expect(dialog.getByRole('button', { name: /^实际消费/ })).toContainText('—')
  await expect(dialog.getByRole('link', { name: '查看近 7 天明细' })).toBeEnabled()
  failures = false
  await dialog.getByRole('button', { name: '重试' }).click()
  await expect(dialog.getByRole('button', { name: /^缓存读取/ })).toContainText('缓存读取0')
  await expect(dialog).toContainText('暂无有效流式首字样本')
  await dialog.getByRole('button', { name: '刷新' }).click()
  await expect.poll(() => count).toBe(3)
  await expect(dialog).not.toContainText('汇总暂不可用')
})

for (const { width, language } of [{ width: 1920, language: 'zh-CN' }, { width: 1440, language: 'en' }, { width: 390, language: 'zh-CN' }]) {
  test(`密钥摘要布局 ${width}px ${language}：六项指标两列对齐，操作与焦点始终可达`, async ({ page }) => {
    await prepare(page, 'account', language)
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/portal/keys')
    const english = language === 'en'
    await page.getByRole('button', { name: english ? 'View usage for production (#42)' : '查看 production（#42）用量统计', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: english ? 'Key usage overview' : '密钥用量概览' })
    const cards = dialog.getByRole('region', { name: english ? 'Filtered summary' : '筛选范围汇总' }).getByRole('button')
    await expect(cards).toHaveCount(6)
    const boxes = await Promise.all((await cards.all()).map((card) => card.boundingBox()))
    for (let i = 0; i < 6; i += 2) {
      expect(Math.abs(boxes[i]!.y - boxes[i + 1]!.y)).toBeLessThanOrEqual(1)
      expect(Math.abs(boxes[i]!.width - boxes[i + 1]!.width)).toBeLessThanOrEqual(1)
      if (i > 0) expect(boxes[i]!.x).toBeCloseTo(boxes[0]!.x, 1)
    }
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    const details = dialog.getByRole('link', { name: english ? 'Logs · Last 7 days' : '查看近 7 天明细', exact: true })
    await expect(details).toBeInViewport()
    await details.focus()
    await page.keyboard.press('Tab')
    await expect(dialog.locator('header').getByRole('button')).toBeFocused()
    await page.screenshot({ path: `test-results/key-usage-${width}-${language}.png`, animations: 'disabled' })
  })
}

test('密钥用量：趋势带查询窗口和时区，独立汇总仍按近 30 天打开', async ({ page }) => {
  const queries = await prepare(page)
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const dialog = page.getByRole('dialog')
  const trend = dialog.getByRole('region', { name: '用量趋势' })
  const link = dialog.getByRole('link', { name: /查看近 .* 天明细/ })
  await expect(link).toHaveCount(1)
  await expect(link).toHaveText('查看近 7 天明细')
  await expect(link).toHaveAttribute('href', /start_date=2026-09-22/)
  await trend.getByRole('button', { name: '近 30 天' }).click()
  await expect(link).toHaveText('查看近 30 天明细')
  await expect(link).toHaveAttribute('href', /start_date=2026-08-30/)
  await expect(link).toHaveCount(1)
  await expect(dialog.getByRole('heading', { name: '近 30 天汇总' })).toBeVisible()
  await link.click()
  await expect(page).toHaveURL(/\/portal\/logs\?/)
  for (const path of ['/api/me/logs', '/api/me/logs/stat']) {
    await expect.poll(() => queries.some(url => url.pathname === path && url.searchParams.get('start_date') === '2026-08-30'
      && url.searchParams.get('end_date') === '2026-09-28' && url.searchParams.get('timezone') === 'UTC' && url.searchParams.get('api_key_id') === '42')).toBe(true)
  }
})

test('密钥用量折线：打开即按需请求近 7 天序列，三个指标读数可切换，近 30 天换窗口重取', async ({ page }) => {
  const queries = await prepare(page)
  await page.goto('/portal/keys')
  expect(queries.filter((url) => url.pathname === '/api/me/logs/series'), '列表本身不请求折线序列').toHaveLength(0)
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
  const trend = dialog.getByRole('region', { name: '用量趋势' })
  const totals = trend.locator('[data-slot="key-series-total"]')
  // 合计与列表迷你折线同一组数：2,390 Token；23 次请求；US$15.50
  await expect(totals).toHaveText(['2,390', '23', 'US$15.50'])
  await expect(trend.getByRole('button', { name: /^Token/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(trend.getByRole('group', { name: 'production 的用量折线图' })).toBeVisible()
  await expect(trend).toContainText('单位：Token')
  await expect(trend).toContainText(/日均\s*341/)
  await expect(trend).toContainText(/峰值日\s*1,000 · 09-27/)
  await expect(trend).toContainText('按 UTC 自然日统计')
  let requests = queries.filter((url) => url.pathname === '/api/me/logs/series')
  expect(requests).toHaveLength(1)
  expect(Object.fromEntries(requests[0].searchParams)).toEqual({ scope: 'user', api_key_id: '42', days: '7' })

  await trend.getByRole('button', { name: /^消费金额/ }).click()
  await expect(trend.getByRole('button', { name: /^消费金额/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(trend).toContainText('单位：USD')
  await expect(trend).toContainText(/峰值日\s*US\$6\.00 · 09-27/)
  await trend.getByRole('button', { name: /^请求数/ }).click()
  await expect(trend).toContainText('单位：次')
  await expect(trend).toContainText(/峰值日\s*8 · 09-27/)
  // 切指标不重新请求，同一份序列
  expect(queries.filter((url) => url.pathname === '/api/me/logs/series')).toHaveLength(1)

  await trend.getByRole('button', { name: '近 30 天' }).click()
  await expect.poll(() => queries.filter((url) => url.pathname === '/api/me/logs/series').length).toBe(2)
  requests = queries.filter((url) => url.pathname === '/api/me/logs/series')
  expect(requests[1].searchParams.get('days')).toBe('30')
  // 30 天窗口多出一个小尖峰：Token 2,390 + 4,000，请求 23 + 6
  await expect(totals).toHaveText(['6,390', '29', 'US$19.50'])
  await expect(trend.getByRole('button', { name: '近 30 天' })).toHaveAttribute('aria-pressed', 'true')
  // 汇总仍只请求一次（折线不拖累既有汇总的按需加载）
  expect(queries.filter((url) => url.pathname === '/api/me/logs/stat')).toHaveLength(1)
})

test('密钥用量折线：切换周期拿到新数据前不显示上一周期的零值和空态', async ({ page }) => {
  await prepare(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/me/logs/series?*', async route => {
    if (new URL(route.request().url()).searchParams.get('days') !== '30') return route.fallback()
    await gate
    return route.fulfill({ json: { window: { timezone: 'UTC' }, data: [
      { day: '2026-09-09', requests: 8, tokens: 16000, amount_micro: 3200000, errors: 0 },
    ] } })
  })
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#43）用量统计' }).click()
  const panel = page.getByRole('region', { name: '用量趋势' })
  const range = panel.getByRole('button', { name: '近 30 天' })
  await expect(panel.getByRole('status')).toHaveText('近 7 天没有调用记录。')
  await range.press('Enter')
  await expect(range).toHaveAttribute('aria-pressed', 'true')
  await expect(panel.locator('[aria-busy=true]')).toBeVisible()
  await expect(panel).not.toContainText('没有调用记录')
  await expect(panel).not.toContainText('US$0.00')
  release()
  await expect(panel.locator('[data-slot=key-series-total]')).toHaveText(['16,000', '8', 'US$3.20'])
  const details = page.getByRole('dialog').locator('[data-slot=key-usage-details]')
  await expect(details).toHaveText('查看近 30 天明细')
  await expect(details).toHaveAttribute('aria-disabled', 'true')
  await expect(details).not.toHaveAttribute('href')
  await expect(range).toBeFocused()
})

test('密钥用量折线：没有调用时明说，不把"零"画成有数据；折线失败可重试且不影响汇总', async ({ page }) => {
  await prepare(page)
  let fail = true
  await page.route('**/api/me/logs/series?*', (route) => {
    if (new URL(route.request().url()).searchParams.get('api_key_id') === '42' && fail) {
      return route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
    }
    return route.fallback()
  })
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const dialog = page.getByRole('dialog', { name: '密钥用量概览' })
  const trend = dialog.getByRole('region', { name: '用量趋势' })
  await expect(trend.getByRole('alert')).toContainText('用量趋势暂不可用')
  await expect(trend.locator('[data-slot="key-series-total"]')).toHaveText(['—', '—', '—'])
  // 汇总不受影响
  await expect(dialog).toContainText('US$0.000869')
  fail = false
  await trend.getByRole('button', { name: '重试' }).click()
  await expect(trend.locator('[data-slot="key-series-total"]')).toHaveText(['2,390', '23', 'US$15.50'])
  await expect(trend.getByRole('alert')).toHaveCount(0)

  // 全零的密钥：明说没有调用
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '查看 production（#43）用量统计' }).click()
  await expect(trend.locator('[data-slot="key-series-total"]')).toHaveText(['0', '0', 'US$0.00'])
  await expect(trend.getByRole('status')).toHaveText('近 7 天没有调用记录。')
})

test('密钥用量折线：旧后端 / 异常响应视为不可用，而不是画一条全零的平线', async ({ page }) => {
  await prepare(page)
  await page.route('**/api/me/logs/series?*', (route) => route.fulfill({ json: { data: [] } }))
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '查看 production（#42）用量统计' }).click()
  const trend = page.getByRole('dialog', { name: '密钥用量概览' }).getByRole('region', { name: '用量趋势' })
  await expect(trend.getByRole('alert')).toContainText('用量趋势暂不可用')
  await expect(trend.locator('svg.recharts-surface')).toHaveCount(0)
  await expect(trend.getByRole('status')).toHaveCount(0)
})

for (const { width, language } of [{ width: 320, language: 'en' }, { width: 390, language: 'zh-CN' }, { width: 1440, language: 'en' }]) {
  test(`密钥用量折线 ${width}px ${language}：折线与读数不撑宽抽屉，英文文案完整`, async ({ page }) => {
    await prepare(page, 'account', language)
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/portal/keys')
    const english = language === 'en'
    await page.getByRole('button', { name: english ? 'View usage for production (#42)' : '查看 production（#42）用量统计', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: english ? 'Key usage overview' : '密钥用量概览' })
    const trend = dialog.getByRole('region', { name: english ? 'Usage trend' : '用量趋势' })
    await expect(trend.locator('[data-slot="key-series-total"]')).toHaveText(['2,390', '23', english ? '$15.50' : 'US$15.50'])
    await expect(trend.locator('svg.recharts-surface').first()).toBeVisible()
    if (english) {
      await expect(trend).toContainText('Unit: Tokens')
      await expect(trend).toContainText('Daily avg')
      await expect(trend).toContainText('Peak day')
      await expect(trend.getByRole('button', { name: 'Last 30 days' })).toBeVisible()
    }
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    const box = (await trend.boundingBox())!
    const dialogBox = (await dialog.boundingBox())!
    expect(box.x + box.width).toBeLessThanOrEqual(dialogBox.x + dialogBox.width)
    await trend.getByRole('button', { name: english ? 'Last 30 days' : '近 30 天' }).click()
    const footer = dialog.locator('footer')
    const details = footer.getByRole('link', { name: english ? 'Logs · Last 30 days' : '查看近 30 天明细' })
    await expect(details).toBeInViewport()
    expect((await footer.getByRole('button').boundingBox())!.y).toBeCloseTo((await details.boundingBox())!.y, 0)
    await page.screenshot({ path: `test-results/key-usage-trend-${width}-${language}.png`, animations: 'disabled' })
  })
}
