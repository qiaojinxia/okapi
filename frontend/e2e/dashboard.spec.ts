import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'

const health = { postgres: true, redis: true, clickhouse: true, nats_connected: true, outbox_pending: 0, dlq_depth: 0, cooling_keys: 0, pricebook_epoch: 4 }
// 首页趋势分两路：图表走精简查询（fields=core，毫秒级），质量与 Token 构成共用一次完整查询（不查上期）。
const isChart = (url: string) => url.startsWith('/admin/stats/trend') && url.includes('fields=core')
const isUsage = (url: string) => url.startsWith('/admin/stats/trend') && !url.includes('fields=core')
const bucket = (requests: number) => ({ requests, tokens: requests * 1000, amount_micro: requests * 20000, errors: 42, error_rate_bp: 100, active_users: 28 })

async function showDistribution(page: Page, view: 'model' | 'channel' | 'tokens') {
  const tab = page.locator('[data-slot="dashboard-distribution"]').getByRole('tab').nth(['model', 'channel', 'tokens'].indexOf(view))
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
}

for (const { width, height, theme, language } of [
  { width: 1366, height: 768, theme: 'light', language: 'zh-CN' },
  { width: 1920, height: 1080, theme: 'light', language: 'zh-CN' },
  { width: 1366, height: 900, theme: 'dark', language: 'en' },
]) {
  test(`首页视觉 ${width}×${height} ${theme}：趋势与分布并排同顶同底，标题对齐，排行条与速览完整不溢出`, async ({ page }) => {
    await prepare(page, language)
    await page.setViewportSize({ width, height })
    await page.addInitScript((theme) => localStorage.setItem('okapi.theme', theme), theme)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/admin')
    const trend = page.locator('[data-slot="dashboard-trend"]')
    const distribution = page.locator('[data-slot="dashboard-distribution"]')
    await expect(trend.getByLabel(language === 'en' ? 'Trend plot' : '趋势绘图区')).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    const [leftTitle, rightTitle] = await Promise.all([trend, distribution].map((card) => card.locator('h2').first().boundingBox()))
    expect(Math.abs(leftTitle!.y + leftTitle!.height / 2 - rightTitle!.y - rightTitle!.height / 2)).toBeLessThanOrEqual(2)
    const charts = page.locator('[data-slot="dashboard-charts"]')
    expect(await charts.evaluate((node) => Number.parseFloat(getComputedStyle(node).columnGap))).toBe(10)
    for (const view of ['model', 'channel', 'tokens'] as const) {
      await showDistribution(page, view)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      const card = (await distribution.boundingBox())!
      if (view !== 'tokens') {
        // 五项各一行一条占比条；名称过长只截断名称，每一行都在卡片之内
        await expect(distribution.getByRole('listitem')).toHaveCount(5)
        await expect(distribution.locator('[role="tabpanel"]:visible [data-slot="share-bar"]')).toHaveCount(5)
        const rows = await distribution.getByRole('listitem').evaluateAll((nodes) => nodes.map((node) => { const box = node.getBoundingClientRect(); return { x: box.x, right: box.right } }))
        for (const row of rows) {
          expect(row.x).toBeGreaterThanOrEqual(card.x)
          expect(row.right).toBeLessThanOrEqual(card.x + card.width)
        }
      } else {
        await expect(distribution.locator('[data-slot="token-segments"] > div')).toHaveCount(5)
      }
      // 左右两张卡同顶同底（右侧更高时趋势卡随之拉高）
      const left = (await trend.boundingBox())!
      expect(Math.abs(left.y - card.y)).toBeLessThanOrEqual(1)
      expect(Math.abs(left.y + left.height - card.y - card.height)).toBeLessThanOrEqual(1)
      await page.screenshot({ path: test.info().outputPath(`dashboard-${view}.png`), animations: 'disabled' })
    }
  })
}

for (const width of [1024, 1366, 1920]) {
  test(`首页日期位置 ${width}px：统计日历在标题下方的副行，宽屏下不压到周期选择`, async ({ page }) => {
    await prepare(page)
    await page.setViewportSize({ width, height: 900 })
    await page.route('**/admin/stats/overview?*', (route) => route.fulfill({ json: {
      days: 7, today: bucket(4200), yesterday: bucket(3600), window: bucket(8400),
      calendar: { start_date: '2026-09-20', end_date: '2026-09-26', today: '2026-09-26', timezone: 'America/Los_Angeles' },
    } }))
    await page.goto('/admin')
    const header = page.locator('[data-slot="dashboard-header"]')
    const date = header.locator('[data-slot="dashboard-calendar"]')
    const today = header.getByRole('button', { name: '今日', exact: true })
    await expect(date).toHaveText('2026-09-20 — 2026-09-26 · America/Los_Angeles')
    const [titleBox, dateBox, todayBox] = await Promise.all([header.locator('h1').boundingBox(), date.boundingBox(), today.boundingBox()])
    expect(dateBox!.y).toBeGreaterThanOrEqual(titleBox!.y + titleBox!.height - 1)
    if (width >= 1366) expect(dateBox!.x + dateBox!.width).toBeLessThanOrEqual(todayBox!.x)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: test.info().outputPath('dashboard-date-position.png'), animations: 'disabled' })
  })
}

test('运营概览手机首屏对齐经营、质量与趋势，图表控件和待办仍可用', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/admin')
  const trend = page.locator('[data-slot=dashboard-trend]')
  await expect(page.getByRole('region', { name: '经营概览' })).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole('region', { name: '费用与调用质量' }).getByRole('link', { name: /成功率/ })).toBeInViewport()
  await expect(trend.getByRole('heading')).toBeInViewport()
  const metric = trend.getByRole('group', { name: '图表指标' })
  const reading = trend.getByRole('group', { name: '显示的序列' })
  const plot = trend.getByLabel('趋势绘图区')
  const table = trend.getByRole('button', { name: '数据表' })
  await expect(plot).toBeVisible()
  const [a, b, c, d] = await Promise.all([metric, reading, plot, table].map(item => item.boundingBox()))
  expect(a!.y + a!.height).toBeLessThanOrEqual(b!.y)
  expect(b!.y + b!.height).toBeLessThanOrEqual(c!.y)
  expect(c!.y + c!.height).toBeLessThanOrEqual(d!.y)
  await table.click()
  await expect(trend.getByRole('table')).toBeVisible()
  await trend.getByRole('button', { name: '返回图表' }).click()
  await expect(trend.getByLabel('趋势绘图区')).toBeVisible()
  await expect(page.locator('[data-slot=dashboard-header]').getByRole('link', { name: '详细分析' })).toHaveAttribute('href', /^\/admin\/stats/)
})

for (const viewport of [{ width: 1024, height: 768 }, { width: 1366, height: 768 }, { width: 1920, height: 1080 }]) {
  test(`首页 ${viewport.width}×${viewport.height}：趋势与分布同顶同底，切换视图、展开费用明细与数据表不撑出横向滚动`, async ({ page }) => {
    await prepare(page)
    await page.setViewportSize(viewport)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/admin')
    const trend = page.locator('[data-slot="dashboard-trend"]')
    const distribution = page.locator('[data-slot="dashboard-distribution"]')
    const checkLayout = async () => {
      const [left, right] = await Promise.all([trend, distribution].map((node) => node.boundingBox()))
      expect(Math.abs(left!.y - right!.y)).toBeLessThanOrEqual(1)
      expect(Math.abs(left!.y + left!.height - right!.y - right!.height)).toBeLessThanOrEqual(1)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    }
    await expect(trend.getByLabel('趋势绘图区')).toBeVisible()
    for (const view of ['model', 'channel', 'tokens'] as const) {
      await showDistribution(page, view)
      await checkLayout()
      // 绘图区在趋势卡之内，不被撑出卡片
      const plot = (await trend.getByLabel('趋势绘图区').boundingBox())!
      const chart = (await trend.boundingBox())!
      expect(plot.y + plot.height).toBeLessThanOrEqual(chart.y + chart.height - 1)
    }
    await page.screenshot({ path: test.info().outputPath('dashboard-flow.png'), animations: 'disabled' })
    await distribution.locator('summary').click()
    await page.getByRole('button', { name: '费用明细', exact: true }).click()
    await checkLayout()
    // 来源详情、费用明细和图表数据表都在各自的卡片里展开，不挤出横向滚动
    await trend.getByRole('button', { name: '数据表', exact: true }).click()
    await checkLayout()
    await expect(trend.getByRole('table')).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('dashboard-flow-expanded.png'), animations: 'disabled' })
    await page.getByRole('button', { name: '费用明细', exact: true }).click()
    // 有公告时顶栏多一个带红点的入口，不占页面高度，图表仍在首屏
    await page.route('**/api/notices', (route) => route.fulfill({ json: { data: [{ id: 'maint', title: '维护通知', body: '本次通知与统计卡片同时显示，图表仍需保持在首屏。', level: 'info', popup: false, updated_at: '2026-10-02T00:00:00Z' }] } }))
    await page.reload()
    await expect(page.locator('[data-slot="notice-dot"]')).toBeVisible()
    await checkLayout()
  })
}

for (const viewport of [{ width: 1024, height: 768 }, { width: 1366, height: 768 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
  test(`用量分布 ${viewport.width}×${viewport.height}：模型、渠道、Token 三个页签的页签条与内容区位置一致，切换只换里面的内容`, async ({ page }) => {
    await prepare(page)
    await page.setViewportSize(viewport)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/admin')
    const distribution = page.locator('[data-slot="dashboard-distribution"]')
    const boxes = []
    for (const view of ['model', 'channel', 'tokens'] as const) {
      await showDistribution(page, view)
      boxes.push({
        tabs: (await distribution.getByRole('tablist').boundingBox())!,
        body: (await distribution.locator('[role="tabpanel"]:visible').boundingBox())!,
      })
    }
    for (const other of boxes.slice(1)) {
      for (const key of ['x', 'y', 'width'] as const) {
        expect(Math.abs(other.tabs[key] - boxes[0].tabs[key]), `tabs.${key}`).toBeLessThanOrEqual(1)
        expect(Math.abs(other.body[key] - boxes[0].body[key]), `body.${key}`).toBeLessThanOrEqual(1)
      }
    }
  })
}

for (const { width, language } of [{ width: 1366, language: 'zh-CN' }, { width: 390, language: 'en' }]) {
  test(`用量分布 ${width}px ${language}：三签单卡、键盘切换和返回保留视图，占比条按占比画，不重复请求或重复计数`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const requests = await prepare(page, language)
    await page.goto('/admin?days=30')
    const card = page.locator('[data-slot="dashboard-distribution"]')
    const tabs = card.getByRole('tab')
    await expect(card).toHaveCount(1)
    await expect(tabs).toHaveCount(3)
    await expect(card.getByRole('tabpanel')).toHaveCount(1)
    // 占比条按占比画：第一名 25%，前五项合计 75%，其余 25% 在榜外——只在文字里说明，不画占位项
    const bars = card.locator('[role="tabpanel"]:visible [data-slot="share-bar"] > span')
    await expect(bars).toHaveCount(5)
    await expect(bars.first()).toHaveAttribute('data-share-bp', '2500')
    expect(await bars.evaluateAll((nodes) => nodes.reduce((sum, node) => sum + Number(node.getAttribute('data-share-bp')), 0))).toBe(7500)
    await expect(card).toContainText(language === 'en' ? 'Top 5 share 75.0%' : '前 5 项占比 75.0%')
    await card.scrollIntoViewIfNeeded()
    const scroll = await page.evaluate(() => window.scrollY)
    await tabs.nth(0).focus()
    await tabs.nth(0).press('ArrowRight')
    await expect(tabs.nth(1)).toBeFocused()
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
    await tabs.nth(1).press('Enter')
    await expect(page).toHaveURL('/admin?days=30&distribution=channel')
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
    expect(Math.abs(await page.evaluate(() => window.scrollY) - scroll)).toBeLessThanOrEqual(1)
    await expect(card.getByRole('listitem')).toHaveCount(5)
    await expect(card.getByRole('listitem').first().getByRole('link')).toHaveAttribute('href', '/admin/stats?days=30&channel_id=1')
    await tabs.nth(1).press('End')
    await expect(tabs.nth(2)).toBeFocused()
    await tabs.nth(2).press('Space')
    await expect(page).toHaveURL('/admin?days=30&distribution=tokens')
    await expect(card.getByRole('tabpanel')).toHaveCount(1)
    await expect(card.locator('[data-slot="token-segments"]')).toBeVisible()
    await expect(card.locator('[data-slot="token-segments"] dd:first-of-type')).toHaveText(language === 'en' ? ['240K', '140K', '20,000', '170K', '30,000'] : ['24万', '14万', '20,000', '17万', '30,000'])
    // 五段互斥、合起来占满整条（取整误差在 5 个基点内）
    const tokenBars = card.locator('[data-slot="token-segments"] [data-slot="share-bar"] > span')
    await expect(tokenBars).toHaveCount(5)
    expect(Math.abs(await tokenBars.evaluateAll((nodes) => nodes.reduce((sum, node) => sum + Number(node.getAttribute('data-share-bp')), 0)) - 10000)).toBeLessThanOrEqual(5)
    expect(requests.filter(isUsage)).toHaveLength(1)
    expect(requests.filter((url) => url.startsWith('/admin/stats/breakdown?'))).toHaveLength(2)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.reload()
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true')
    await showDistribution(page, 'channel')
    await page.goBack()
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true')
    await page.goForward()
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
    await card.screenshot({ path: test.info().outputPath('distribution-channels.png'), animations: 'disabled' })
    await showDistribution(page, 'tokens')
    await card.screenshot({ path: test.info().outputPath('distribution-tokens.png'), animations: 'disabled' })
    await showDistribution(page, 'model')
    await card.screenshot({ path: test.info().outputPath('distribution-models.png'), animations: 'disabled' })
    await page.goto('/admin?distribution=invalid')
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
  })
}

async function prepare(page: Page, language = 'zh-CN') {
  const requests: string[] = []
  await page.addInitScript((language) => {
    localStorage.setItem('okapi.key', 'dashboard-fixture')
    localStorage.setItem('okapi.lang', language)
  }, language)
  await page.route('**/*', (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()
    expect(request.method()).toBe('GET')
    requests.push(url.pathname + url.search)
    const days = Number(url.searchParams.get('days') ?? 7)
    const endDate = url.searchParams.get('end_date') ?? '2026-09-26'
    const startDate = url.searchParams.get('start_date') ?? new Date(Date.parse(`${endDate}T00:00:00Z`) - (days - 1) * 86400_000).toISOString().slice(0, 10)
    const calendar = { start_date: startDate, end_date: endDate, today: '2026-09-26', timezone: 'UTC', generated_at: '2026-09-26 23:00:00' }
    const fixtures: Record<string, unknown> = {
      '/api/me': { user_id: 1, key_id: 1, role: 100, group: 'default', balance_micro: 200000000, permissions: ['*'] },
      '/api/notice': { notice: null },
      '/admin/diagnose': health,
      '/admin/reconciliation': { drift_count: 0, drifts: [] },
      '/admin/stats/overview': { days, calendar, today: bucket(4200), yesterday: bucket(3600), window: bucket(days === 1 ? 4200 : days === 30 ? 36000 : 8400) },
      '/admin/stats/trend': { days, granularity: 'day', window: {
        ...calendar, start_at: `${startDate} 00:00:00`, end_at: `${endDate} 23:59:59`,
      }, data: [
        { bucket: '2026-09-20', requests: 2800, amount_micro: 56000000, tokens: 200000 },
        { bucket: '2026-09-23', requests: 1400, amount_micro: 28000000, tokens: 100000 },
        { bucket: '2026-09-26', requests: 4200, amount_micro: 84000000, tokens: 300000 },
      ].filter((row) => row.bucket >= startDate && row.bucket <= endDate), total: { requests: 8400, errors: 84, avg_output_tps_milli: 42500, cost_known_requests: 4200, cost_coverage_bp: 5000, known_cost_micro: 4200000, known_margin_micro: 1800000, avg_latency_ms: 1300, avg_ttft_ms: 150, ttft_samples: 6000, prompt_tokens: 400000, cached_tokens: 140000, cache_read_known_requests: 8400, cache_write_known_requests: 8400, cache_write_tokens: 20000, completion_tokens: 200000, reasoning_tokens: 30000, cache_hit_bp: 3500 } },
      '/admin/stats/breakdown': { days, total_amount_micro: 10000000, total_requests: 10000, data: Array.from({ length: 5 }, (_, i) => ({
        rank: i + 1, key: url.searchParams.get('by') === 'channel' ? String(i + 1) : ['gpt-5.1', 'claude-sonnet-4.5', 'gemini-2.5-pro', 'deepseek-chat', 'qwen3-coder'][i],
        label: url.searchParams.get('by') === 'channel' ? ['OpenAI Primary', 'Anthropic Direct', 'Google Cloud', 'DeepSeek Official', 'Alibaba Cloud'][i] : null,
        channel_id: i + 1, amount_micro: (5 - i) * 500000, share_bp: (5 - i) * 500, requests: (5 - i) * 500,
      })) },
      '/admin/stats/margin': { days, window: { start_date: days === 30 ? '2026-08-28' : '2026-09-20', end_date: '2026-09-26', timezone: 'UTC' }, data: [
        { day: '2026-09-20', requests: 2800, amount_micro: 56000000 },
        { day: '2026-09-23', requests: 1400, amount_micro: 28000000 },
        { day: '2026-09-26', requests: 4200, amount_micro: 84000000 },
      ] },
      '/admin/stats/realtime': { window_secs: 60, qps_milli: 1800, requests: 108, errors: 1, error_rate_bp: 93, tokens: 148000, amount_micro: 2310000,
        series: Array.from({ length: 60 }, (_, i) => ({ ts: i, requests: (i * 17) % 8, errors: 0, tokens: 0, amount_micro: 0 })) },
      '/admin/stats/inventory': {
        users: { total: 1258, active: 1100, new_today: 16, new_7d: 56 }, api_keys: { total: 3210, active: 2856, used_7d: 1560 },
        channels: { total: 24, healthy: 22, no_key: 0, auto_disabled: 2 }, models: { total: 136, priced: 132, served: 128 },
      },
    }
    return route.fulfill({ json: fixtures[url.pathname] ?? { data: [] } })
  })
  return requests
}

test('首页完整趋势查询只发一次由质量与 Token 共用，图表与排行走精简查询，短期复用，手动刷新绕过后端缓存', async ({ page }) => {
  const requests = await prepare(page)
  const fresh: string[] = []
  page.on('request', (request) => {
    if (request.headers()['cache-control'] === 'no-cache') fresh.push(new URL(request.url()).pathname)
  })
  await page.goto('/admin')
  await expect(page.getByRole('region', { name: '经营概览' }).getByRole('link')).toHaveCount(4)
  await expect.poll(() => requests.filter(isUsage).length).toBe(1)
  expect(requests.filter(isChart)).toHaveLength(1)
  expect(requests.filter(isUsage)[0]).toContain('compare=false')
  for (const url of requests.filter((url) => url.startsWith('/admin/stats/trend?'))) expect(url).toContain('cached=true')
  // 排行只读金额 / 请求 / Token 与占比：精简查询，不查上期。
  const rankings = requests.filter((url) => url.startsWith('/admin/stats/breakdown?'))
  expect(rankings).toHaveLength(2)
  for (const url of rankings) for (const part of ['cached=true', 'fields=core', 'compare=false']) expect(url).toContain(part)
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  for (const path of ['/admin/stats/overview', '/admin/stats/trend', '/admin/stats/breakdown']) {
    await expect.poll(() => fresh.includes(path)).toBe(true)
  }
  await expect.poll(() => requests.filter(isUsage).length).toBe(2)
  await expect.poll(() => requests.filter(isChart).length).toBe(2)
})

for (const width of [390, 768, 1366]) {
  test(`首页 ${width}px 指标按 Token、请求、收入、错误率排序，明细入口保持对应指标`, async ({ page }) => {
    await prepare(page)
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/admin')
    const cards = page.getByRole('region', { name: '经营概览' }).getByRole('link')
    await expect(cards).toHaveCount(4)
    const metrics = [
      ['Token 数', 'measure=tokens'], ['请求数', 'measure=requests'],
      ['收入', 'measure=amount'], ['错误率', 'measure=error_rate'],
    ]
    for (const [index, [label, query]] of metrics.entries()) {
      await expect(cards.nth(index)).toHaveAccessibleName(new RegExp(`近 7 天 · ${label}`))
      await expect(cards.nth(index)).toHaveAttribute('href', `/admin/stats?days=7&${query}`)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

test('Dashboard 指标与详情默认使用所选日期，键盘进入分析及返回保留同一范围', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin?days=30')
  const summary = page.getByRole('region', { name: '经营概览' })
  await expect(summary.getByRole('link')).toHaveCount(4)
  const expected = [
    ['请求数', 'measure=requests'], ['收入', 'measure=amount'], ['Token 数', 'measure=tokens'], ['错误率', 'measure=error_rate'],
  ]
  for (const [label, suffix] of expected) {
    await expect(summary.getByRole('link', { name: new RegExp(`近 30 天 · ${label}`) })).toHaveAttribute('href', `/admin/stats?days=30&${suffix}`)
  }
  const token = summary.getByRole('link', { name: /近 30 天 · Token 数/ })
  await token.focus()
  await expect(token).toBeFocused()
  await token.press('Enter')
  await expect(page).toHaveURL('/admin/stats?days=30&measure=tokens')
  await expect.poll(() => requests.some((url) => url === '/admin/stats/trend?days=30&metric=tokens')).toBe(true)
  await page.goBack()
  await expect(page.getByRole('button', { name: '近 30 天', exact: true })).toHaveAttribute('aria-pressed', 'true')
  for (const [label, suffix] of expected) {
    await expect(summary.getByRole('link', { name: new RegExp(`近 30 天 · ${label}`) })).toHaveAttribute('href', `/admin/stats?days=30&${suffix}`)
  }
  await summary.getByRole('link', { name: /近 30 天 · 收入/ }).click()
  await expect(page).toHaveURL('/admin/stats?days=30&measure=amount')
  await expect.poll(() => requests.some((url) => url === '/admin/stats/trend?days=30&metric=amount')).toBe(true)
  await page.goBack()
  await expect(page).toHaveURL('/admin?days=30')
})

test('Dashboard 无请求时不把错误率显示为 0%，仍可进入同窗分析', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/stats/overview?*', (route) => route.fulfill({ json: { days: 1, today: bucket(0), yesterday: bucket(3600), window: bucket(0) } }))
  await page.goto('/admin?days=1')
  const error = page.getByRole('region', { name: '经营概览' }).getByRole('link', { name: /今日 · 错误率/ })
  await expect(error.getByTitle('—', { exact: true })).toBeVisible()
  await expect(error).not.toContainText('100%')
  await expect(error).toHaveAttribute('href', '/admin/stats?days=1&measure=error_rate')
})

test('Dashboard 指标卡：涨跌对照上一周期，错误率按百分点比较，迷你趋势不含还在累计的今天', async ({ page }) => {
  await prepare(page)
  const calendar = { start_date: '2026-09-20', end_date: '2026-09-26', today: '2026-09-26', timezone: 'UTC' }
  // 带 start_date 的是上一周期：请求 / Token / 收入都是本期的一半，错误率 0.5% → 1.0%
  await page.route('**/admin/stats/overview?*', (route) => {
    const previous = new URL(route.request().url()).searchParams.has('start_date')
    return route.fulfill({ json: { days: 7, calendar, today: bucket(100), yesterday: bucket(100), window: previous ? { ...bucket(4200), error_rate_bp: 50 } : { ...bucket(8400), error_rate_bp: 100 } } })
  })
  await page.goto('/admin')
  const summary = page.getByRole('region', { name: '经营概览' })
  await expect(summary.getByRole('link', { name: /近 7 天 · 请求数/ })).toBeVisible()
  // 三个用量类指标翻倍：箭头加百分比，涨为绿；副行说明对照的是哪一段
  await expect(summary.getByText('▲ 100%', { exact: true })).toHaveCount(3)
  await expect(summary.locator('.text-success-ink', { hasText: '▲ 100%' })).toHaveCount(3)
  await expect(summary.getByText('较前 7 天', { exact: true })).toHaveCount(2)
  // 错误率是比例：直接比数值（百分点），涨是坏事所以标红，副行给上一周期的值
  const rate = summary.getByRole('link', { name: /近 7 天 · 错误率/ })
  await expect(rate.getByText('▲ 0.5pp', { exact: true })).toHaveClass(/text-destructive/)
  await expect(rate).toContainText('前 7 天 0.5%')
  // 迷你趋势取自同一次精简图表查询：近 7 天去掉还在累计的今天，剩 6 个点；全是 0 的错误率不画线
  const sparks = summary.locator('[data-slot="sparkline"]')
  await expect(sparks).toHaveCount(3)
  expect((await sparks.first().locator('polyline').getAttribute('points'))!.trim().split(' ')).toHaveLength(6)
})

test('Dashboard 趋势口径用键盘切换后焦点仍在页签上，图表自带的数据表随口径回到图', async ({ page }) => {
  await prepare(page)
  await page.goto('/admin')
  const metrics = page.getByRole('group', { name: '图表指标' })
  const requests = metrics.getByRole('button', { name: '请求数', exact: true })
  await requests.focus()
  await requests.press('Enter')
  await expect(requests).toHaveAttribute('aria-pressed', 'true')
  // 口径页签在图表组件里面：切换不能把它重新挂载，否则键盘焦点会丢
  await expect(requests).toBeFocused()
  const trend = page.locator('[data-slot=dashboard-trend]')
  await expect(trend.getByRole('heading')).toHaveText('请求量趋势')
  await trend.getByRole('button', { name: '数据表' }).click()
  await expect(trend.getByRole('table', { name: '请求量趋势' })).toBeVisible()
  await expect(trend).not.toContainText('以浅色显示')
  await metrics.getByRole('button', { name: '收入' }).click()
  await expect(trend.getByRole('heading')).toHaveText('收入趋势')
  await expect(trend.getByRole('table')).toHaveCount(0)
})

for (const width of [320, 390]) {
  test(`Dashboard ${width}px 慢请求：骨架保持卡片列宽，加载中没有可误点的指标`, async ({ page }) => {
    await prepare(page)
    await page.setViewportSize({ width, height: 800 })
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => { release = resolve })
    await page.route('**/admin/stats/overview?*', async (route) => {
      await pending
      await route.fulfill({ json: { days: 7, today: bucket(4200), yesterday: bucket(3600), window: bucket(8400) } })
    })
    await page.goto('/admin')
    const summary = page.getByRole('region', { name: '经营概览' })
    try {
      await expect(summary.locator('[aria-busy=true]')).toBeVisible()
      await expect(summary.getByRole('link')).toHaveCount(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      expect(await summary.evaluate((node) => [...node.querySelectorAll('.skeleton-shimmer')].every((placeholder) => placeholder.getBoundingClientRect().right <= node.getBoundingClientRect().right))).toBe(true)
    } finally { release() }
    await expect(summary.getByRole('link')).toHaveCount(4)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

async function prepareChannelAlert(page: Page) {
  const requests = await prepare(page)
  await page.route('**/admin/stats/channels?*', (route) => {
    const url = new URL(route.request().url())
    requests.push(url.pathname + url.search)
    const row = { channel_id: 42, name: 'Primary', provider: 'openai', requests: 100, errors: 7, error_rate_bp: 700, ttft_p50_ms: 100, ttft_p95_ms: 200, ttft_p99_ms: 300, failovers: 1, sticky_rate_bp: 9500, tokens_per_1k_sec: 10000, amount_micro: 100000 }
    return route.fulfill({ json: { total_items: 2, data: url.searchParams.get('limit') === '10' ? [row, { ...row, channel_id: 43, name: 'Additional' }] : [row] } })
  })
  return requests
}

test('首页自定义日期：刷新保留 4 天经营概览，渠道告警和详情独立使用近 7 天', async ({ page }) => {
  const requests = await prepareChannelAlert(page)
  const calendar = { start_date: '2026-09-10', end_date: '2026-09-13', today: '2026-09-26', timezone: 'UTC' }
  const dates = `start_date=${calendar.start_date}&end_date=${calendar.end_date}`
  const overviewQuery = `/admin/stats/overview?days=4&${dates}`
  const overview = () => requests.filter((url) => url.startsWith(overviewQuery))
  await page.route(`**${overviewQuery}*`, (route) => {
    const url = new URL(route.request().url())
    expect(route.request().method()).toBe('GET')
    requests.push(url.pathname + url.search)
    return route.fulfill({ json: { days: 4, calendar, today: bucket(4200), yesterday: bucket(3600), window: bucket(overview().length === 1 ? 4600 : 4800) } })
  })
  const channels = () => requests.filter((url) => url.startsWith('/admin/stats/channels?'))
  const alertQuery = '/admin/stats/channels?days=7&limit=100&min_error_bp=500'
  const issue = page.locator('#dashboard-attention').getByRole('link', { name: /渠道错误率 ≥ 5%/ })
  const requestCard = page.getByRole('region', { name: '经营概览' }).getByRole('link', { name: /自定义日期 · 请求数/ })
  await page.goto(`/admin?${dates}`)
  await expect(requestCard).toBeVisible()
  await expect(requestCard.getByText('4,600', { exact: true })).toBeVisible()
  await expect(issue.getByText('近 7 天（不随自定义日期变化）')).toBeVisible()
  expect(overview()).toHaveLength(1)
  expect(channels()).toEqual([alertQuery])

  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(overview).toHaveLength(2)
  await expect.poll(channels).toEqual([alertQuery, alertQuery])
  await expect(requestCard.getByText('4,800', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(`/admin?${dates}`)
  await expect(issue).toHaveAttribute('href', '/admin/quality?days=7&tab=channels')
  await issue.click()
  await expect(page).toHaveURL('/admin/quality?days=7&tab=channels')
  await expect.poll(channels).toEqual([alertQuery, alertQuery, '/admin/stats/channels?days=7&limit=10&offset=0'])
})

test('首页异常进入同窗渠道健康，质量页日期和页签刷新、前进后退不丢失', async ({ page }) => {
  const requests = await prepareChannelAlert(page)
  await page.goto('/admin?days=30&scope=window')
  const attention = page.locator('#dashboard-attention')
  const issue = attention.getByRole('link', { name: /渠道错误率 ≥ 5%/ })
  await expect(issue).toHaveAttribute('href', '/admin/quality?days=30&tab=channels')
  await issue.click()
  await expect(page.getByRole('tab', { name: '渠道健康' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel', { name: '渠道健康' })).toBeVisible()
  await expect(page.getByRole('button', { name: '近 30 天' })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => requests.includes('/admin/stats/channels?days=30&limit=10&offset=0')).toBe(true)
  await expect(page.getByRole('link', { name: 'Additional', exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('tab', { name: '渠道健康' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('button', { name: '近 30 天' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('tab', { name: '错误分布' }).click()
  await page.getByRole('button', { name: '近 1 天' }).click()
  await expect(page).toHaveURL('/admin/quality?days=1&tab=errors')
  await expect.poll(() => requests.includes('/admin/stats/errors?days=1&limit=10&offset=0')).toBe(true)
  await page.goBack()
  await expect(page).toHaveURL('/admin/quality?days=30&tab=errors')
  await page.goBack()
  await expect(page).toHaveURL('/admin/quality?days=30&tab=channels')
  await page.goForward()
  await expect(page.getByRole('tab', { name: '错误分布' })).toHaveAttribute('aria-selected', 'true')
  await page.goto('/admin/quality?days=-1&tab=unknown')
  await expect(page.getByRole('button', { name: '近 7 天' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('tab', { name: '质量趋势' })).toHaveAttribute('aria-selected', 'true')
  await page.setViewportSize({ width: 320, height: 800 })
  // 图表和滚动页签通过 ResizeObserver 重新分配宽度，检查重排后的状态。
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.getByRole('tab', { name: '错误分布' }).click()
  await expect(page.getByRole('tab', { name: '错误分布' })).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: 'test-results/quality-mobile-320.png', fullPage: true, animations: 'disabled' })
})

test('首页渠道待办写明统计时段，没选到渠道的失败单列；渠道健康把 id=0 显示成未分配渠道', async ({ page }) => {
  await prepare(page)
  const days: string[] = []
  await page.route('**/admin/stats/channels?*', (route) => {
    const url = new URL(route.request().url())
    days.push(url.searchParams.get('days') ?? '')
    const base = { provider: 'anthropic', failovers: 0, sticky_rate_bp: 0, tokens_per_1k_sec: 0, amount_micro: 0 }
    return route.fulfill({ json: { total_items: 2, data: [
      { ...base, channel_id: 9, name: 'kiro', requests: 13, errors: 1, error_rate_bp: 769, ttft_p50_ms: 1529, ttft_p95_ms: 2246, ttft_p99_ms: 2685 },
      // 后端对没有成功出字的桶给 null 分位、空 provider
      { ...base, channel_id: 0, name: '', provider: '', requests: 7, errors: 7, error_rate_bp: 10000, ttft_p50_ms: null, ttft_p95_ms: null, ttft_p99_ms: null },
    ] } })
  })
  await page.goto('/admin')
  const attention = page.locator('#dashboard-attention')
  // 只有 1 个真渠道超阈值；id=0 不算渠道，单独一条说"多少次请求没选到渠道"
  await expect(attention.getByText('近 7 天有 1 个渠道错误率 ≥ 5%（如 kiro）')).toBeVisible()
  await expect(attention.getByText('近 7 天有 7 次请求没选到可用渠道就失败了')).toBeVisible()
  await expect(attention.getByText(/2 个渠道错误率/)).toHaveCount(0)
  await expect(attention.getByRole('link', { name: /没选到可用渠道/ })).toHaveAttribute('href', '/admin/quality?days=7&tab=channels')
  await expect(attention.getByRole('link', { name: /没选到可用渠道/ }).getByText('查看渠道健康', { exact: true })).toBeVisible()
  await page.goto('/admin?days=1')
  await expect.poll(() => days.at(-1)).toBe('1')
  await expect(attention.getByText('近 24 小时有 1 个渠道错误率 ≥ 5%（如 kiro）')).toBeVisible()
  await expect(attention.getByText('近 24 小时有 7 次请求没选到可用渠道就失败了')).toBeVisible()

  await page.goto('/admin/quality?days=1&tab=channels')
  const panel = page.getByRole('tabpanel', { name: '渠道健康' })
  await expect(panel.getByRole('link', { name: 'kiro', exact: true })).toBeVisible()
  const unassigned = panel.getByText('未分配渠道', { exact: true })
  await expect(unassigned).toBeVisible()
  await expect(panel.getByText('#0')).toHaveCount(0)
  await expect(panel.getByRole('link', { name: /未分配渠道/ })).toHaveCount(0)
  const row = panel.getByRole('row').filter({ hasText: '未分配渠道' })
  await expect(row).not.toContainText('ms')
  await expect(row.getByText('—')).toHaveCount(2)
  await unassigned.focus()
  await expect(page.getByText(/在选到渠道之前就失败了/)).toBeVisible()
  await expect(panel.getByRole('row').filter({ hasText: 'kiro' })).toContainText('1529 / 2246 / 2685 ms')
})

test('Dashboard 一套日期选择同步所有历史统计，默认近 7 天，刷新保留且显示日期时区', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin')
  const summary = page.getByRole('region', { name: '经营概览' })
  await expect(summary.getByTitle('8,400', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '所选时段', exact: true })).toHaveCount(0)
  await expect(page.locator('[data-slot=dashboard-header]')).toContainText('2026-09-20 — 2026-09-26 · UTC')
  await page.getByRole('button', { name: '今日', exact: true }).click()
  await expect(summary.getByRole('link', { name: /今日 · 请求数/ })).toBeVisible()
  await expect(summary.getByTitle('4,200', { exact: true })).toBeVisible()
  await expect(summary).not.toContainText('100%')
  await expect(page.getByRole('region', { name: '模型消费排行', exact: true })).toContainText('今日 ·')
  await expect(page.getByRole('region', { name: '模型消费排行', exact: true })).toContainText('前 5 项占比')
  await showDistribution(page, 'tokens')
  await expect(page.getByRole('region', { name: 'Token 用量构成', exact: true })).toContainText('今日')
  await expect.poll(() => requests.filter((url) => /\/admin\/stats\/(overview|trend|breakdown)\?/.test(url)).filter((url) => new URL(url, 'http://test').searchParams.get('days') === '1').length).toBe(5)
  await page.getByRole('button', { name: '近 30 天', exact: true }).click()
  await expect(summary.getByTitle('36,000', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: '详细分析', exact: true })).toHaveAttribute('href', '/admin/stats?days=30')
  await page.reload()
  await expect(page.getByRole('button', { name: '近 30 天', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(summary.getByTitle('36,000', { exact: true })).toBeVisible()
})

test('今日为零但历史有调用时，默认显示近 7 天用量；切到今日也不出现误导的下降百分比', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/stats/overview?*', (route) => {
    const days = Number(new URL(route.request().url()).searchParams.get('days'))
    return route.fulfill({ json: { days, today: bucket(0), yesterday: bucket(229), window: bucket(days === 1 ? 0 : 229) } })
  })
  await page.goto('/admin')
  const summary = page.getByRole('region', { name: '经营概览' })
  await expect(summary.getByRole('link', { name: /近 7 天 · 请求数/ }).getByTitle('229', { exact: true })).toBeVisible()
  await expect(summary.getByRole('link', { name: /近 7 天 · Token 数/ })).toContainText('23万')
  await page.getByRole('button', { name: '今日', exact: true }).click()
  await expect(summary.getByRole('link', { name: /今日 · 请求数/ }).getByTitle('0', { exact: true })).toBeVisible()
  await expect(summary).toContainText('昨日 229')
  await expect(summary).not.toContainText('100%')
  await expect(summary.getByRole('link', { name: /今日 · Token 数/ })).toHaveAttribute('href', '/admin/stats?days=1&measure=tokens')
})

test('自定义日期同步概览、质量、图表和排行；详情、刷新、前进后退和同长度不同日期不串缓存', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin')
  await page.getByText('自定义日期', { exact: true }).click()
  await page.getByLabel('开始日期', { exact: true }).fill('2026-09-10')
  await page.getByLabel('结束日期', { exact: true }).fill('2026-09-13')
  await page.getByRole('button', { name: '应用日期', exact: true }).click()
  await expect(page).toHaveURL('/admin?start_date=2026-09-10&end_date=2026-09-13')
  const summary = page.getByRole('region', { name: '经营概览' })
  await expect(summary.getByRole('link', { name: /自定义日期 · 请求数/ })).toBeVisible()
  await expect(page.locator('[data-slot=dashboard-header]')).toContainText('2026-09-10 — 2026-09-13 · UTC')
  const selected = () => requests.filter((url) => /\/admin\/stats\/(overview|trend|breakdown)\?/.test(url)).filter((url) => new URL(url, 'http://test').searchParams.get('start_date') === '2026-09-10')
  await expect.poll(() => selected().length).toBe(5)
  for (const request of selected()) {
    const query = new URL(request, 'http://test').searchParams
    expect(query.get('days')).toBe('4')
    expect(query.get('end_date')).toBe('2026-09-13')
  }
  const dates = 'days=7&start_date=2026-09-10&end_date=2026-09-13'
  await expect(page.getByRole('link', { name: '详细分析', exact: true })).toHaveAttribute('href', `/admin/stats?${dates}`)
  await expect(summary.getByRole('link', { name: /自定义日期 · Token 数/ })).toHaveAttribute('href', `/admin/stats?${dates}&measure=tokens`)
  await expect(page.getByRole('link', { name: '查看质量趋势', exact: true })).toHaveAttribute('href', `/admin/stats?${dates}&measure=latency`)
  for (const by of ['model', 'channel'] as const) {
    await showDistribution(page, by)
    await expect(page.getByRole('region', { name: by === 'model' ? '模型消费排行' : '渠道消费排行', exact: true }).getByRole('link', { name: '查看全部', exact: true })).toHaveAttribute('href', `/admin/stats?${dates}&view=breakdown&by=${by}`)
  }
  await showDistribution(page, 'model')
  await expect(page.getByRole('region', { name: '实时流量', exact: true })).toContainText('最近 60 秒')
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => selected().length).toBe(10)
  await page.reload()
  await expect(summary.getByRole('link', { name: /自定义日期 · 请求数/ })).toBeVisible()
  await page.getByRole('button', { name: '2026-09-10 — 2026-09-13', exact: true }).click()
  await page.getByLabel('开始日期', { exact: true }).fill('2026-09-14')
  await page.getByLabel('结束日期', { exact: true }).fill('2026-09-17')
  await page.getByRole('button', { name: '应用日期', exact: true }).click()
  await expect.poll(() => requests.some((url) => url.startsWith('/admin/stats/overview?days=4&start_date=2026-09-14&end_date=2026-09-17'))).toBe(true)
  await page.goBack()
  await expect(page.locator('[data-slot=dashboard-header]')).toContainText('2026-09-10 — 2026-09-13 · UTC')
  await page.goForward()
  await expect(page.locator('[data-slot=dashboard-header]')).toContainText('2026-09-14 — 2026-09-17 · UTC')
  await page.getByRole('button', { name: '近 7 天', exact: true }).click()
  await expect(page).toHaveURL('/admin?days=7')
  await expect(summary.getByRole('link', { name: /近 7 天 · 请求数/ })).toBeVisible()
})

test('后端未确认自定义日期时不把默认窗口伪装成所选日期，概览失败也不显示旧数字', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/stats/overview?*', (route) => route.fulfill({ json: { days: 7, today: bucket(4200), yesterday: bucket(3600), window: bucket(8400) } }))
  await page.goto('/admin?start_date=2026-09-10&end_date=2026-09-13')
  const summary = page.getByRole('region', { name: '经营概览' })
  await expect(summary.getByRole('alert')).toContainText('后端未确认所选日期范围')
  await expect(summary.getByRole('link')).toHaveCount(0)
  await expect(summary).not.toContainText('8,400')
})

test('旧 scope 深链不再切换独立口径，非法或不完整的自定义日期回退到近 7 天', async ({ page }) => {
  const requests = await prepare(page)
  for (const search of ['scope=today', 'scope=window', 'start_date=2026-02-30&end_date=2026-03-01', 'start_date=2026-09-10', 'start_date=2025-01-01&end_date=2026-09-26']) {
    await page.goto(`/admin?${search}`)
    await expect(page.getByRole('region', { name: '经营概览' }).getByRole('link', { name: /近 7 天 · 请求数/ })).toBeVisible()
    await expect(page.getByRole('button', { name: '近 7 天', exact: true })).toHaveAttribute('aria-pressed', 'true')
  }
  // 非法日期不会发出去；唯一带日期的是近 7 天的上一周期（指标卡环比）
  expect(requests.filter((url) => url.startsWith('/admin/stats/overview?') && url.includes('start_date'))
    .every((url) => url.includes('start_date=2026-09-13&end_date=2026-09-19'))).toBe(true)
})

test('Dashboard：刷新覆盖当前卡片，图表补零且日均按完整时段计算，切换指标不重复查询', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin')
  await page.getByRole('group', { name: '图表指标' }).getByRole('button', { name: '请求数', exact: true }).click()
  await expect(page.getByText('日均（含今日）').locator('..')).toContainText('1,200')
  await expect(page.getByText('单日峰值').locator('..')).toContainText('4,200 · 09-26')
  const trend = page.locator('[data-slot=dashboard-trend]')
  await expect(trend.getByRole('group', { name: '请求量趋势', exact: true })).toBeVisible()
  await trend.getByRole('button', { name: '数据表', exact: true }).click()
  await expect(trend.locator('tbody tr')).toHaveCount(7)
  await expect(trend.locator('tbody tr').filter({ hasText: '2026-09-21' })).toContainText('0')
  const before = requests.filter((r) => r.startsWith('/admin/stats/trend')).length
  await page.getByRole('group', { name: '图表指标' }).getByRole('button', { name: '收入' }).click()
  await expect(trend.getByRole('group', { name: '显示的序列' })).toContainText('US$168.00')
  expect(requests.filter((r) => r.startsWith('/admin/stats/trend'))).toHaveLength(before)
  const healthCount = requests.filter((r) => r === '/admin/diagnose').length
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => requests.filter((r) => r === '/admin/diagnose').length).toBe(healthCount + 1)
  // 刷新同时覆盖精简图表与完整汇总两路。
  await expect.poll(() => requests.filter((r) => r.startsWith('/admin/stats/trend')).length).toBe(before + 2)
})

test('运营趋势：收入 1 美元、1,000 次请求的均价不是零，表格说明不依赖颜色', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/stats/trend?*', route => route.fulfill({ json: {
    days: 7, granularity: 'day', total: { requests: 1000, amount_micro: 1000000 },
    window: { today: '2026-09-26', start_at: '2026-09-20 00:00:00', end_at: '2026-09-26 12:30:00', timezone: 'UTC' },
    data: [{ bucket: '2026-09-26', requests: 1000, amount_micro: 1000000, tokens: 12000 }],
  } }))
  await page.goto('/admin')
  const trend = page.locator('[data-slot=dashboard-trend]')
  await expect(trend).toContainText('US$0.001')
  await expect(trend).toContainText('以浅色显示')
  await trend.getByRole('button', { name: '数据表' }).click()
  await expect(trend).not.toContainText('以浅色显示')
  await expect(trend.locator('tbody tr').last()).toContainText('截至目前')
  await expect(trend.locator('tbody tr').last()).toContainText('US$1.00')
  await trend.getByRole('button', { name: '返回图表' }).click()
  await expect(trend).toContainText('以浅色显示')
})

test('Dashboard 综合趋势默认同屏展示数量与收入，单位独立且导出保留两项原始值', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin')
  const summary = page.getByRole('region', { name: '经营概览' })
  await expect(summary.getByRole('link', { name: /近 7 天 · 请求数/ })).toBeVisible()
  const trend = page.getByRole('group', { name: '请求量与收入趋势', exact: true })
  await expect(page.getByRole('group', { name: '图表指标' }).getByRole('button', { name: '综合' })).toHaveAttribute('aria-pressed', 'true')
  await expect(trend).toContainText('左轴：请求数 · 右轴：USD')
  await expect(page.getByText('每次请求均价').locator('..')).toContainText('US$0.02')
  await expect(trend.locator('.recharts-bar')).toHaveCount(1)
  await expect(trend.locator('.recharts-line')).toHaveCount(1)
  // 叠着右轴折线时柱顶不标数值（会被折线盖住），数值留给悬停提示
  await expect(trend.locator('.recharts-label-list')).toHaveCount(0)
  await trend.locator('.recharts-line-dots circle').last().hover()
  const tooltip = trend.locator('.recharts-tooltip-wrapper')
  await expect(tooltip).toContainText('2026-09-26')
  await expect(tooltip).toContainText('4,200')
  await expect(tooltip).toContainText('US$84.00')
  await expect(tooltip).not.toContainText('当前显示合计')
  // 图例项后面直接带着时段合计
  const legend = trend.getByRole('group', { name: '显示的序列' })
  await expect(legend.getByRole('button', { name: /^请求数.*8,400.*左轴$/ })).toBeVisible()
  await expect(legend.getByRole('button', { name: /^收入.*US\$168\.00.*右轴$/ })).toBeVisible()
  const income = legend.getByRole('button', { name: /^收入.*右轴$/ })
  await income.click()
  await expect(income).toHaveAttribute('aria-pressed', 'false')
  await expect(legend.getByRole('button', { name: /^请求数.*左轴$/ })).toBeDisabled()
  await expect(trend.locator('.recharts-line')).toHaveCount(0)
  await expect(income).toHaveCSS('opacity', '1')
  await expect(income).toHaveCSS('text-decoration-line', 'line-through')
  await trend.getByRole('button', { name: '数据表' }).click()
  await expect(legend).toHaveCount(0)
  await expect(trend.getByRole('columnheader')).toHaveText(['日期', '请求数', '收入 (USD)'])
  await expect(trend.locator('tbody tr').filter({ hasText: '2026-09-20' }).locator('td')).toHaveText(['2026-09-20', '2,800', 'US$56.00'])
  await expect(trend.locator('tbody tr').filter({ hasText: '2026-09-21' }).locator('td')).toHaveText(['2026-09-21', '0', 'US$0.00'])
  const download = page.waitForEvent('download')
  await trend.getByRole('button', { name: '导出全部 CSV' }).click()
  const csv = await readFile((await (await download).path())!, 'utf8')
  expect(csv).toContain('日期,请求数,收入 (USD)')
  expect(csv).toContain('2026-09-20,2800,56')
  await trend.getByRole('button', { name: '返回图表' }).click()
  await expect(income).toHaveAttribute('aria-pressed', 'false')
  await income.click()
  await expect(trend.locator('.recharts-line')).toHaveCount(1)
  expect(requests.filter(isChart)).toHaveLength(1)
  expect(requests.filter(isUsage)).toHaveLength(1)
  await page.getByRole('button', { name: '近 30 天', exact: true }).click()
  await expect(summary.getByRole('link', { name: /近 30 天 · 请求数/ })).toBeVisible()
  await page.getByRole('button', { name: '近 7 天', exact: true }).click()
  await expect(summary.getByRole('link', { name: /近 7 天 · 请求数/ })).toBeVisible()
})

test('Dashboard：健康检查未完成与失败不能报全绿，实时与资源失败可重试', async ({ page }) => {
  await prepare(page)
  let release: () => void = () => undefined
  const pending = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/admin/diagnose', async (route) => { await pending; await route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }) })
  for (const endpoint of ['realtime*', 'inventory']) await page.route(`**/admin/stats/${endpoint}`, (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
  await page.goto('/admin')
  const healthRegion = page.getByRole('region', { name: '系统连接状态', exact: true })
  await expect(healthRegion.getByRole('status')).toHaveText('检查中')
  await expect(page.getByText(/服务 \d+\/\d+ 正常/)).toHaveCount(0)
  release()
  await expect(healthRegion.getByRole('link', { name: '系统状态待确认', exact: true })).toBeVisible()
  await expect(page.getByText('部分检查未完成，暂时无法确认全部状态。')).toBeVisible()
  await expect(page.getByRole('region', { name: '实时流量' }).getByRole('alert').filter({ hasText: '实时数据暂不可用' })).toBeVisible()
  await expect(page.getByRole('region', { name: '站点速览', exact: true }).getByRole('alert')).toBeVisible()
  await expect(page.getByRole('heading', { name: '站点规模' })).toHaveCount(0)
  await expect(page.getByText(/服务 \d+\/\d+ 正常/)).toHaveCount(0)
  // 页头的“待确认”入口直达下方的待办条
  await healthRegion.getByRole('link', { name: '系统状态待确认' }).click()
  await expect(page).toHaveURL('/admin#dashboard-attention')
  await expect(page.locator('#dashboard-attention')).toBeFocused()
  await page.route('**/admin/diagnose', (route) => route.fulfill({ json: health }))
  await page.route('**/admin/stats/inventory', (route) => route.fulfill({ json: {
    users: { total: 1258, active: 1100, new_today: 16, new_7d: 56 }, api_keys: { total: 3210, active: 2856, used_7d: 1560 },
    channels: { total: 24, healthy: 24, no_key: 0, auto_disabled: 0 }, models: { total: 136, priced: 136, served: 136 },
  } }))
  await page.getByRole('alert').filter({ hasText: '部分检查未完成' }).getByRole('button', { name: '重试' }).click()
  await expect(healthRegion).toContainText('服务 4/4 正常')
  // 全部确认正常、没有待办：待办条整条不占位
  await expect(page.locator('#dashboard-attention')).toHaveCount(0)
})

test('Dashboard 待办条共用检查数据，可从首屏直接进入处理页并保留日期和口径', async ({ page }) => {
  const requests = await prepare(page)
  await page.route('**/admin/diagnose', (route) => {
    requests.push('/admin/diagnose')
    return route.fulfill({ json: { ...health, redis: false, cooling_keys: 3 } })
  })
  await page.goto('/admin?days=30&scope=window')
  const actions = page.getByRole('region', { name: '优先处理', exact: true })
  await expect(actions).toBeInViewport({ ratio: 1 })
  await expect(actions.getByRole('link')).toHaveCount(4)
  await expect(actions.getByRole('link', { name: /Redis/ })).toContainText('服务连接异常')
  for (const endpoint of ['/admin/diagnose', '/admin/reconciliation', '/admin/models?unpriced=true&limit=1', '/admin/pools', '/admin/stats/channels?days=30&limit=100&min_error_bp=500']) {
    expect(requests.filter((url) => url === endpoint)).toHaveLength(1)
  }
  // 页头的服务状态与待办条共用同一次诊断：一行文字，逐项状态在悬停说明里，键盘可读可关
  const healthRegion = page.getByRole('region', { name: '系统连接状态', exact: true })
  await expect(healthRegion).toContainText('服务 Redis 异常')
  await healthRegion.getByText(/^服务 Redis 异常/).focus()
  await expect(page.getByRole('tooltip')).toContainText('Redis: 连接异常')
  await expect(page.getByRole('tooltip')).toContainText('PG: 连接正常')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await expect(actions.getByRole('link', { name: /3 把渠道 key/ })).toHaveAttribute('href', '/admin/channels')
  // 另一条带日期的是上一周期（指标卡环比），不算重复查询
  expect(requests.filter((url) => url.startsWith('/admin/stats/overview') && !url.includes('start_date'))).toHaveLength(1)
})

test('Dashboard：成本覆盖率与质量同窗，未知成本不推算利润，刷新失败隐藏旧值', async ({ page }) => {
  const queries = await prepare(page)
  await page.goto('/admin')
  const summary = page.getByRole('region', { name: '费用与调用质量', exact: true })
  const costDetails = summary.getByRole('button', { name: '费用明细', exact: true })
  await expect(costDetails).toHaveAttribute('aria-expanded', 'false')
  await expect(summary.locator('dd')).toHaveCount(5)
  await expect(summary).not.toContainText('US$4.20')
  await costDetails.click()
  await expect(costDetails).toHaveAttribute('aria-expanded', 'true')
  await expect(summary).toContainText('US$4.20')
  await expect(summary).toContainText('US$1.80')
  await expect(summary).toContainText('50.0%')
  await summary.getByRole('button', { name: '部分成本未采集' }).focus()
  await expect(page.getByRole('tooltip')).toContainText('未采集部分不按零成本计算')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '近 30 天', exact: true }).click()
  await expect.poll(() => queries.filter(isUsage).at(-1)).toBe('/admin/stats/trend?days=30&metric=amount&cached=true&compare=false')
  await expect.poll(() => queries.filter(isChart).at(-1)).toBe('/admin/stats/trend?days=30&metric=amount&cached=true&fields=core')
  await expect(summary.getByRole('link', { name: '查看质量趋势' })).toHaveAttribute('href', '/admin/stats?days=30&measure=latency')
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(summary.getByRole('alert')).toBeVisible()
  await expect(summary).not.toContainText('US$4.20')
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: { data: [], total: { requests: 100, cost_known_requests: 0, cost_coverage_bp: 0, known_cost_micro: 0, known_margin_micro: null, avg_ttft_ms: 0, ttft_samples: 0, prompt_tokens: 0, cache_hit_bp: 0 } } }))
  await summary.getByRole('button', { name: '重试' }).click()
  await expect(summary.locator('dd').filter({ hasText: '—' })).toHaveCount(7)
  await expect(summary).not.toContainText('US$0.00')
})

test('Dashboard 质量摘要前移，各指标可键盘进入对应分析并保留时间窗', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin?days=30')
  const operations = page.getByRole('region', { name: '费用与调用质量', exact: true })
  const trend = page.getByRole('group', { name: '请求量与收入趋势', exact: true })
  await expect(operations.locator('dd')).toHaveCount(5)
  expect((await operations.boundingBox())!.y).toBeLessThan((await trend.boundingBox())!.y)
  for (const [label, measure] of [['成功率', 'error_rate'], ['平均时延', 'latency'], ['首字延迟（TTFT）', 'ttft'], ['输出吞吐量', 'throughput'], ['缓存命中', 'cache']]) {
    const link = operations.getByRole('link', { name: new RegExp(`^${label} .*查看明细$`) })
    await expect(link).toHaveAttribute('href', `/admin/stats?days=30&measure=${measure}`)
    await link.focus()
    await expect(link).toBeFocused()
  }
  await operations.getByRole('link', { name: /^首字延迟（TTFT） .*查看明细$/ }).press('Enter')
  await expect(page).toHaveURL('/admin/stats?days=30&measure=ttft')
  await expect.poll(() => requests.includes('/admin/stats/trend?days=30&metric=ttft')).toBe(true)
  await page.goBack()
  await expect(page).toHaveURL('/admin?days=30')
  await expect(operations.locator('dd')).toHaveText(['99.0%', '150 ms', '1,300 ms', '42.5 Token/s', '35.0%'])
})

for (const { width, language, dark } of [
  { width: 1366, language: 'zh-CN', dark: false },
  { width: 1024, language: 'en', dark: false },
  { width: 1366, language: 'zh-CN', dark: true },
]) test(`Dashboard 费用默认收起，质量指标齐行，键盘展开不重复查询 ${width}px ${language} ${dark ? 'dark' : 'light'}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 768 })
  const requests = await prepare(page, language)
  await page.goto('/admin')
  if (dark) await page.evaluate(() => document.documentElement.classList.add('dark'))
  const operations = page.getByRole('region', { name: language === 'en' ? 'Cost & call quality' : '费用与调用质量', exact: true })
  const toggle = operations.getByRole('button', { name: language === 'en' ? 'Cost details' : '费用明细', exact: true })
  const costs = page.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(costs).toBeHidden()
  await expect(operations.locator('dd')).toHaveText(['99.0%', '150 ms', '1,300 ms', '42.5 Token/s', '35.0%'])
  const tops = await operations.locator('dt').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top))
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(1)
  const collapsedHeight = (await operations.boundingBox())!.height
  await page.screenshot({ path: test.info().outputPath('quality-cost-collapsed.png'), animations: 'disabled' })
  await toggle.focus()
  await expect(toggle).toHaveAccessibleDescription(/Missing costs|未采集部分/)
  await toggle.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(costs).toBeVisible()
  const currency = language === 'en' ? '$' : 'US$'
  await expect(costs.locator('dd')).toHaveText([`${currency}4.20`, `${currency}1.80`, '50.0%'])
  await expect(operations.locator('dd')).toHaveText(['99.0%', '150 ms', '1,300 ms', '42.5 Token/s', '35.0%', `${currency}4.20`, `${currency}1.80`, '50.0%'])
  expect(requests.filter(isUsage)).toHaveLength(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await toggle.press('Escape')
  await page.mouse.move(0, 0)
  await operations.screenshot({ path: test.info().outputPath('quality-cost-expanded.png'), animations: 'disabled' })
  await toggle.press('Space')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(costs).toBeHidden()
  await expect(operations.locator('dd')).toHaveCount(5)
  expect(Math.abs((await operations.boundingBox())!.height - collapsedHeight)).toBeLessThan(1)
})

test('Dashboard 质量摘要展示已有吞吐量和缓存样本，完整指标优先，明确零值与缺失分开', async ({ page }) => {
  await prepare(page)
  let total: Record<string, number | null> = {
    requests: 1172, prompt_tokens: 4300000000,
    avg_output_tps_milli: null, observed_output_tps_milli: 205575, output_tps_samples: 752,
    cache_hit_bp: null, measured_cache_hit_bp: 3473, measured_cache_hit_requests: 54,
  }
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: { data: [], total } }))
  await page.goto('/admin?days=7')
  const operations = page.getByRole('region', { name: '费用与调用质量', exact: true })
  const throughput = operations.getByRole('link', { name: /^输出吞吐量 / })
  const cache = operations.getByRole('link', { name: /^缓存命中 / })
  await expect(throughput).toHaveText('205.6 Token/s')
  await expect(cache).toHaveText('34.73%')
  await expect(throughput.locator('xpath=ancestor::div[1]')).toContainText('样本 752 / 1,172 次')
  await expect(cache.locator('xpath=ancestor::div[1]')).toContainText('样本 54 / 1,172 次')
  await expect(cache).toHaveAttribute('href', '/admin/stats?days=7&measure=cache')
  await throughput.focus()
  await expect(page.getByRole('tooltip')).toContainText('数值只代表这些样本')
  await page.keyboard.press('Escape')
  await cache.focus()
  await expect(page.getByRole('tooltip')).toContainText('缺失记录不按零命中计算')
  await page.keyboard.press('Escape')

  total = { ...total, observed_output_tps_milli: 0, measured_cache_hit_bp: 0 }
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(throughput).toHaveText('0 Token/s')
  await expect(cache).toHaveText('0.0%')
  await expect(operations).toContainText('样本 54 / 1,172 次')

  total = { ...total, avg_output_tps_milli: 42500, cache_hit_bp: 3500 }
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(throughput).toHaveText('42.5 Token/s')
  await expect(cache).toHaveText('35.0%')
  await expect(operations).not.toContainText('样本 54 / 1,172 次')
  await expect(operations).not.toContainText('样本 752 / 1,172 次')

  total = { requests: 1172, prompt_tokens: 4300000000 }
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(throughput).toHaveText('—')
  await expect(cache).toHaveText('—')
  await expect(operations).not.toContainText('样本 54 / 1,172 次')
})

test('Dashboard 英文样本指标在窄屏保留样本范围，零请求不显示旧样本值', async ({ page }) => {
  await prepare(page, 'en')
  let requests = 100
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: { data: [], total: {
    requests, avg_output_tps_milli: null, observed_output_tps_milli: 125500, output_tps_samples: 12,
    cache_hit_bp: null, measured_cache_hit_bp: 2000, measured_cache_hit_requests: 8,
  } } }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/admin')
  const operations = page.getByRole('region', { name: 'Cost & call quality', exact: true })
  await expect(operations).toContainText('125.5 Token/s')
  await expect(operations).toContainText('20.0%')
  await expect(operations).toContainText('Samples 12 / 100 calls')
  await expect(operations).toContainText('Samples 8 / 100 calls')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  requests = 0
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(operations.getByRole('link', { name: /^Output throughput / })).toHaveText('—')
  await expect(operations.getByRole('link', { name: /^Cache hit / })).toHaveText('—')
  await expect(operations).not.toContainText('Samples')
})

for (const language of ['zh-CN', 'en']) test(`Dashboard 实时平均 QPS 与一分钟请求一致，低流量和微小收入保留精度 ${language}`, async ({ page }) => {
  await prepare(page, language)
  const zh = language === 'zh-CN'
  let calls = 10
  let failed = true
  await page.route('**/admin/stats/realtime?*', (route) => route.fulfill({ json: {
    window_secs: 60, qps_milli: 0, requests: calls, errors: failed ? calls : 0, error_rate_bp: failed ? 10000 : 0,
    tokens: failed ? 0 : 150, amount_micro: failed ? 0 : 25,
    // Traffic occurred earlier in the minute; the last ten seconds are idle.
    series: Array.from({ length: 60 }, (_, i) => ({ ts: i, requests: i < calls ? 1 : 0, errors: failed && i < calls ? 1 : 0, tokens: 0, amount_micro: 0 })),
  } }))
  await page.goto('/admin')
  const realtime = page.getByRole('region', { name: zh ? '实时流量' : 'Live traffic', exact: true })
  const status = realtime.locator('[tabindex="0"]')
  const tip = page.getByRole('tooltip')
  // 副行只放一句话（请求数与平均 QPS）；其余数字在悬停 / 聚焦说明里
  const reopen = async () => { await status.blur(); await status.focus() }
  await expect(realtime).toContainText(zh ? '最近 60 秒 10 次请求 · 0.167 QPS' : '10 requests in the last 60 s · 0.167 QPS')
  await status.focus()
  await expect(tip).toContainText(zh ? '平均 QPS 0.167' : 'Avg QPS 0.167')
  await expect(tip).toContainText(zh ? '错误率 100.0%' : 'Error rate 100.0%')
  await expect(tip).toContainText(zh ? 'Token 数 0' : 'Tokens 0')
  await expect(tip).toContainText(zh ? '收入 US$0.00' : 'Revenue $0.00')
  await expect(tip).toContainText(zh ? '最近 10 秒 QPS：0' : 'Last 10 seconds QPS: 0')
  await expect(tip).toContainText(zh ? '包含失败请求' : 'including failed requests')
  await page.keyboard.press('Escape')
  const refresh = page.getByRole('button', { name: zh ? '刷新' : 'Refresh', exact: true })
  calls = 1
  await refresh.click()
  await expect(realtime).toContainText('0.017 QPS')
  calls = 0
  await refresh.click()
  await expect(realtime).toContainText(zh ? '最近 60 秒无请求' : 'no requests in the last 60 s')
  await reopen()
  await expect(tip).toContainText(zh ? '平均 QPS 0' : 'Avg QPS 0')
  // 一分钟内没有调用时错误率没有意义，不显示成 0%
  await expect(tip).not.toContainText(zh ? '错误率' : 'Error rate')
  await page.keyboard.press('Escape')
  calls = 3
  failed = false
  await refresh.click()
  await expect(realtime).toContainText('0.05 QPS')
  await reopen()
  await expect(tip).toContainText(zh ? 'Token 数 150' : 'Tokens 150')
  await expect(tip).toContainText(zh ? '收入 US$0.000025' : 'Revenue $0.000025')
  await expect(tip).toContainText(zh ? '错误率 0.0%' : 'Error rate 0.0%')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(status).toBeVisible()
  // 视口缩小后版面要再排一帧；立刻量会偶发赶在重排之前（包体字节数一变，概率跟着变）
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('Dashboard 最近一分钟无调用不显示 0% 错误率，更新频率与数据时间可查', async ({ page }) => {
  await prepare(page)
  let calls = 0
  await page.route('**/admin/stats/realtime?*', (route) => route.fulfill({ json: {
    window_secs: 60, qps_milli: calls, requests: calls, errors: 0, error_rate_bp: 0, tokens: 0, amount_micro: 0, series: [],
  } }))
  await page.goto('/admin')
  const realtime = page.getByRole('region', { name: '实时流量', exact: true })
  const status = realtime.locator('[tabindex="0"]')
  const tip = page.getByRole('tooltip')
  await expect(realtime).toContainText('最近 60 秒无请求')
  await status.focus()
  await expect(tip).toContainText('最近 60 秒 · 每 5 秒更新')
  await expect(tip).toContainText('更新于')
  await expect(tip).not.toContainText('错误率')
  await page.keyboard.press('Escape')
  calls = 10
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(realtime).toContainText('最近 60 秒 10 次请求')
  await status.blur()
  await status.focus()
  await expect(tip).toContainText('错误率 0.0%')
})

test('Dashboard 同步缺口直接可见，恢复及刷新失败不沿用旧状态', async ({ page }) => {
  await prepare(page)
  let pending = 7
  let failed = 2
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: {
    days: 7, data: [], total: { requests: 0, errors: 0, avg_output_tps_milli: 0 },
    window: { freshness: { stale: false, pending_events: pending, failed_events: failed, queue_age_seconds: 25, event_gap_seconds: null, checked_at: '2026-09-26T10:00:00Z', last_event_at: '2026-09-26T09:59:50Z', last_ingested_at: '2026-09-26T09:59:30Z' } },
  } }))
  await page.goto('/admin')
  const operations = page.getByRole('region', { name: '费用与调用质量', exact: true })
  // 请求为空时不能以 100% 成功或 0 Token/s 暗示采样正常。
  await expect(operations.getByRole('link', { name: /^成功率 / })).toContainText('—')
  await expect(operations.getByRole('link', { name: /^输出吞吐量 / })).toContainText('—')
  const delayed = operations.getByRole('button', { name: '统计尚未同步完整', exact: true })
  await expect(delayed).toBeInViewport({ ratio: 1 })
  await delayed.focus()
  await expect(page.getByRole('tooltip')).toContainText('待入库 7 · 失败 2 · 延迟 25 秒')
  await expect(delayed).toHaveAccessibleDescription(/汇总、排行与诊断每分钟更新/)
  await delayed.press('Escape')
  pending = 0
  failed = 0
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(operations.getByRole('button', { name: /^统计更新于 / })).toBeVisible()
  await expect(delayed).toHaveCount(0)
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(operations.getByRole('button', { name: '统计刷新失败', exact: true })).toBeVisible()
  await expect(operations.getByRole('button', { name: /^统计更新于 / })).toHaveCount(0)
})

test('Dashboard 汇总每分钟更新当前时段，后台和离开页面停止刷新', async ({ page }) => {
  await page.clock.install()
  const requests = await prepare(page)
  await page.goto('/admin')
  await expect(page.getByRole('region', { name: '费用与调用质量' })).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByRole('region', { name: '费用与调用质量' }).locator('dd')).toHaveCount(5)
  // 带日期的 overview 是上一周期（指标卡环比），缓存 5 分钟、不随每分钟刷新，这里不计
  const count = (prefix: string) => requests.filter((url) => url.startsWith(prefix) && !(url.startsWith('/admin/stats/overview') && url.includes('start_date'))).length
  await page.clock.fastForward(60_000)
  await expect.poll(() => count('/admin/stats/overview?days=7')).toBe(2)
  expect(count('/admin/stats/margin')).toBe(0)
  // 完整用量查询最重：自动刷新每 5 分钟才带上它，第一分钟只刷图表等轻查询
  await expect.poll(() => requests.filter(isChart).length).toBe(2)
  expect(requests.filter(isUsage)).toHaveLength(1)
  await expect.poll(() => count('/admin/stats/breakdown?days=7')).toBe(4)
  await page.getByRole('button', { name: '近 30 天', exact: true }).click()
  await expect(page.getByRole('region', { name: '经营概览' }).getByRole('link', { name: /近 30 天 · 请求数/ })).toBeVisible()
  await expect.poll(() => count('/admin/stats/overview?days=30')).toBe(1)
  await page.clock.fastForward(60_000)
  await expect.poll(() => count('/admin/stats/overview?days=30')).toBe(2)
  expect(count('/admin/stats/overview?days=7')).toBe(2)
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }))
  await page.clock.fastForward(60_000)
  expect(count('/admin/stats/overview?days=30')).toBe(2)
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }))
  await page.getByRole('link', { name: '详细分析', exact: true }).click()
  await expect(page).toHaveURL('/admin/stats?days=30')
  await expect(page.getByRole('region', { name: '费用与调用质量' })).toHaveCount(0)
  const afterLeaving = count('/admin/stats/overview?days=30')
  await page.clock.fastForward(60_000)
  expect(count('/admin/stats/overview?days=30')).toBe(afterLeaving)
})

for (const width of [1024, 1366]) {
  test(`Dashboard ${width}×768 首屏优先展示待办、经营指标和调用质量，趋势、分布与速览向下滚动可达`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 })
    const requests = await prepare(page)
    await page.goto('/admin')
    for (const name of ['实时流量', '系统连接状态', '优先处理', '经营概览', '费用与调用质量']) {
      await expect(page.getByRole('region', { name, exact: true })).toBeInViewport({ ratio: 1 })
    }
    await expect(page.getByRole('group', { name: '请求量与收入趋势', exact: true })).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    // 摘要布局共享原有汇总数据，不为每个小指标单独请求。
    expect(requests.filter(isChart)).toHaveLength(1)
    expect(requests.filter(isUsage)).toHaveLength(1)
    await page.screenshot({ path: `test-results/dashboard-firstscreen-${width}.png`, animations: 'disabled' })
    // 首屏以下的卡片整页向下滚动即可完整看到，不需要在卡片里再找滚动条。
    for (const name of ['模型消费排行', '渠道消费排行', 'Token 用量构成']) {
      await showDistribution(page, name === '模型消费排行' ? 'model' : name === '渠道消费排行' ? 'channel' : 'tokens')
      const panel = page.getByRole('region', { name, exact: true })
      await panel.scrollIntoViewIfNeeded()
      await expect(panel).toBeInViewport({ ratio: 0.98 })
    }
    const inventory = page.getByRole('region', { name: '站点速览', exact: true })
    await inventory.scrollIntoViewIfNeeded()
    await expect(inventory).toBeInViewport({ ratio: 0.98 })
  })
}

test('首页侧栏随可用宽度自适应，手动展开与收起跨刷新和窗口变化保留', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto('/admin')
  await expect(page.getByRole('button', { name: '收起侧栏', exact: true })).toBeVisible()
  await page.setViewportSize({ width: 1024, height: 768 })
  await expect(page.getByRole('button', { name: '展开侧栏', exact: true })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('okapi.sidebar'))).toBeNull()
  // 自适应不写入偏好，扩大窗口可恢复完整导航。
  await page.setViewportSize({ width: 1366, height: 768 })
  await expect(page.getByRole('button', { name: '收起侧栏', exact: true })).toBeVisible()
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
  await page.reload()
  const sidebar = page.locator('#app-navigation')
  await expect(sidebar.getByRole('searchbox')).toHaveCount(0)
  await expect(sidebar.locator('nav a[href="/admin"]').getByText('运营概览')).toBeVisible()
  await expect(page.getByRole('button', { name: '收起侧栏', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.reload()
  const expand = page.getByRole('button', { name: '展开侧栏', exact: true })
  await expect(expand).toBeVisible()
  await expect(sidebar.locator('svg.lucide-search')).toHaveCount(0)
  await expand.click()
  await expect(sidebar.locator('nav a[href="/admin"]').getByText('运营概览')).toBeVisible()
})

test('Token 构成区分已记录总量、部分缓存、同批实报样本和疑似测试，来源展开不额外请求', async ({ page }) => {
  await prepare(page)
  const trendRequests: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/admin/stats/trend') trendRequests.push(url.pathname + url.search)
  })
  const source = (tokens: number | null, requests = 0) => ({ tokens, requests })
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: { data: [], total: {
    requests: 221, prompt_tokens: 32300, completion_tokens: 41500, cached_tokens: 11420, reasoning_tokens: 0,
    cache_write_tokens: null, recorded_cache_write_tokens: 720, cache_read_known_requests: 208, cache_write_known_requests: 17,
    cache_hit_bp: null, measured_cache_hit_bp: 6415, measured_cache_hit_requests: 17, measured_prompt_tokens: 5300, measured_cache_read_tokens: 3400,
    suspected_test_requests: 210, suspected_test_tokens: 70000, test_detection_basis: 'fixture_model_name',
    token_provenance: {
      prompt: { upstream: source(5300, 17), estimated: source(1000, 4), local_override: source(0), unknown: source(26000, 200) },
      completion: { upstream: source(3000, 17), estimated: source(2000, 4), local_override: source(0), unknown: source(36500, 200) },
    },
  } } }))
  await page.goto('/admin')
  const panel = page.getByRole('region', { name: 'Token 用量构成', exact: true })
  await showDistribution(page, 'tokens')
  await expect(panel.getByTitle('73,800', { exact: true })).toHaveText('73,800 Tokens')
  await expect(panel).toContainText('已记录用量')
  await expect(panel).toContainText('输入 32,300 + 输出 41,500')
  await expect(panel.locator('[data-slot="token-segments"] dd:first-of-type')).toHaveText(['20,160', '11,420部分', '720部分', '41,500', '—'])
  const coverage = panel.getByRole('group', { name: '缓存采集覆盖率', exact: true })
  await expect(coverage).toContainText('208 / 221 · 94.11%')
  await expect(coverage).toContainText('17 / 221 · 7.69%')
  await expect(coverage).toContainText('64.15%')
  await expect(coverage).toContainText('样本 17 / 221 次')
  await expect(panel).toContainText('疑似测试 210 次 · 70,000 Token（仍计入）')
  await expect(panel.locator('summary')).toContainText('上游实报 8,300 · 来源未知 62,500')
  await panel.locator('summary').click()
  const provenance = panel.getByRole('group', { name: '用量来源', exact: true })
  await expect(provenance).toContainText('本地估算')
  await expect(provenance).toContainText('3,000')
  await expect(provenance).toContainText('本地覆盖')
  await expect(provenance).toContainText('输入 26,000 / 输出 36,500')
  await expect(panel).not.toContainText('NaN')
  expect(trendRequests.filter((url) => !url.includes('fields=core'))).toHaveLength(1)
  expect(trendRequests).toHaveLength(2)
  await page.screenshot({ path: 'test-results/dashboard-token-quality.png', fullPage: true, animations: 'disabled' })
  await panel.screenshot({ path: 'test-results/token-quality-panel.png', animations: 'disabled' })
})

test('Token 旧接口缺少缓存及来源字段时显示未知，不把零计数当作明确上报', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: { data: [], total: {
    requests: 2, prompt_tokens: 42, completion_tokens: 310, cached_tokens: 0, reasoning_tokens: 0,
  } } }))
  await page.goto('/admin')
  const panel = page.getByRole('region', { name: 'Token 用量构成', exact: true })
  await showDistribution(page, 'tokens')
  await expect(panel.getByTitle('352', { exact: true })).toHaveText('352 Tokens')
  await expect(panel.locator('[data-slot="token-segments"] dd:first-of-type')).toHaveText(['42', '—', '—', '310', '—'])
  await expect(panel).not.toContainText('100.0%')
  await expect(panel).not.toContainText('疑似测试')
  await panel.locator('summary').click()
  await expect(panel).toContainText('当前接口未提供完整用量来源')
})

test('Token 明确上报零缓存时展示 0，完整覆盖率与未知状态分开', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: { data: [], total: {
    requests: 2, prompt_tokens: 600, completion_tokens: 20, cached_tokens: 0, reasoning_tokens: 0,
    cache_read_known_requests: 2, cache_write_known_requests: 2, cache_write_tokens: 0, recorded_cache_write_tokens: 0,
    measured_cache_hit_bp: 0, measured_cache_hit_requests: 2, measured_prompt_tokens: 600, measured_cache_read_tokens: 0,
    token_detail_observations: { reasoning_tokens: { observed_tokens: 0, observed_records: 2, complete: true } },
  } } }))
  await page.goto('/admin')
  const panel = page.getByRole('region', { name: 'Token 用量构成', exact: true })
  await showDistribution(page, 'tokens')
  await expect(panel.locator('[data-slot="token-segments"] dd:first-of-type')).toHaveText(['600', '0', '0', '20', '0'])
  await expect(panel.getByRole('group', { name: '缓存采集覆盖率', exact: true })).toContainText('2 / 2 · 100.0%')
  await expect(panel).not.toContainText('缓存数据未完整上报')
  await expect(panel).not.toContainText('部分')
})

test('Token 来源缺失数值不补零，英文说明和窄屏保持可读', async ({ page }) => {
  await prepare(page, 'en')
  const unknown = { requests: 2, tokens: null }, zero = { requests: 0, tokens: 0 }
  await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: { data: [], total: {
    requests: 2, prompt_tokens: 42, completion_tokens: 310,
    token_provenance: { prompt: { upstream: unknown, estimated: zero, local_override: zero, unknown }, completion: { upstream: zero, estimated: zero, local_override: zero, unknown } },
  } } }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/admin')
  const panel = page.getByRole('region', { name: 'Token usage mix', exact: true })
  await showDistribution(page, 'tokens')
  await expect(panel).toContainText('Recorded usage')
  await expect(panel.locator('summary')).toContainText('Upstream reported — · unknown source —')
  await panel.locator('summary').click()
  await expect(panel).not.toContainText('NaN')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('Dashboard 单卡切换模型、渠道与 Token 构成，占比包含榜外用量，明细保留时间窗', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin?days=30')
  const models = page.getByRole('region', { name: '模型消费排行', exact: true })
  const channels = page.getByRole('region', { name: '渠道消费排行', exact: true })
  const tokens = page.getByRole('region', { name: 'Token 用量构成', exact: true })
  await expect(models.getByRole('listitem')).toHaveCount(5)
  await expect(models.getByRole('listitem').first()).toContainText('25.0%')
  await expect(models.getByRole('listitem').first().getByRole('link')).toHaveAccessibleName(/2,500 次请求/)
  await expect(models).toContainText('US$10.00')
  await expect(models.getByRole('link', { name: /gpt-5.1/ })).toHaveAttribute('href', '/admin/stats?days=30&model=gpt-5.1')
  await showDistribution(page, 'channel')
  await expect(channels.getByRole('listitem')).toHaveCount(5)
  await expect(channels.getByRole('link', { name: /OpenAI Primary/ })).toHaveAttribute('href', '/admin/stats?days=30&channel_id=1')
  await expect(channels.getByRole('link', { name: '查看全部', exact: true })).toHaveAttribute('href', '/admin/stats?days=30&view=breakdown&by=channel')
  await showDistribution(page, 'tokens')
  await expect(tokens.getByTitle('600,000', { exact: true })).toHaveText('60万 Tokens')
  // 五段互斥，缓存与推理不能在输入/输出基础上再重复累计。
  await expect(tokens.locator('[data-slot="token-segments"] dd:first-of-type')).toHaveText(['24万', '14万', '20,000', '17万', '30,000'])
  expect(requests.filter(isUsage)).toHaveLength(1)
  expect(requests.filter(isChart)).toHaveLength(1)
  expect(requests.filter((url) => url.startsWith('/admin/stats/breakdown'))).toEqual([
    '/admin/stats/breakdown?days=30&by=model&limit=5&cached=true&fields=core&compare=false', '/admin/stats/breakdown?days=30&by=channel&limit=5&cached=true&fields=core&compare=false',
  ])
  await showDistribution(page, 'model')
  await expect(models.getByRole('button', { name: /再看|收起/ })).toHaveCount(0)
  await expect(models.getByRole('listitem')).toHaveCount(5)
  await expect(models.getByRole('link', { name: '查看全部', exact: true })).toHaveAttribute('href', '/admin/stats?days=30&view=breakdown&by=model')
  await showDistribution(page, 'channel')
  await expect(channels.getByRole('listitem')).toHaveCount(5)
  expect(requests.filter((url) => url.startsWith('/admin/stats/breakdown'))).toHaveLength(2)
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => requests.filter((url) => url.startsWith('/admin/stats/breakdown')).length).toBe(4)
  expect(requests.filter(isUsage)).toHaveLength(2)
  expect(requests.filter(isChart)).toHaveLength(2)
  await page.getByRole('button', { name: '近 7 天', exact: true }).click()
  await showDistribution(page, 'model')
  await expect(models).toContainText('近 7 天')
  await expect(models.getByRole('link', { name: /gpt-5.1/ })).toHaveAttribute('href', '/admin/stats?days=7&model=gpt-5.1')
  await models.getByRole('link', { name: /gpt-5.1/ }).click()
  await expect(page).toHaveURL(/days=7&model=gpt-5.1/)
  await page.goBack()
  await expect(models.getByRole('listitem')).toHaveCount(5)
})

test('Dashboard 排行加载、空态和失败分开，缺失名称可读、无渠道不能下钻到错误对象', async ({ page }) => {
  await prepare(page)
  let release: () => void = () => undefined
  const pending = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/admin/stats/breakdown?*', async (route) => {
    const by = new URL(route.request().url()).searchParams.get('by')
    if (by === 'model') { await pending; return route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }) }
    return route.fulfill({ json: { total_amount_micro: 0, total_requests: 30, data: [
      { key: '42', label: null, channel_id: 42, rank: 1, amount_micro: 0, share_bp: 0, requests: 20 },
      { key: '0', label: null, channel_id: 0, rank: 2, amount_micro: 0, share_bp: 0, requests: 10 },
    ] } })
  })
  await page.goto('/admin')
  const models = page.getByRole('region', { name: '模型消费排行', exact: true })
  const channels = page.getByRole('region', { name: '渠道消费排行', exact: true })
  await expect(models.getByRole('status')).toBeVisible()
  await showDistribution(page, 'channel')
  await expect(channels.getByRole('link', { name: /渠道名称不可用（ID 42）/ })).toHaveAttribute('href', '/admin/stats?days=7&channel_id=42')
  await expect(channels.getByText('未分配渠道', { exact: true })).toBeVisible()
  await expect(channels.getByRole('link', { name: /未分配渠道/ })).toHaveCount(0)
  await expect(channels.getByRole('listitem').first()).toContainText('—')
  await expect(channels).toContainText('前 2 项占比 —')
  release()
  await showDistribution(page, 'model')
  await expect(models.getByRole('alert')).toBeVisible()
  await page.route('**/admin/stats/breakdown?*', (route) => route.fulfill({ json: { data: [], total_amount_micro: 0, total_requests: 0 } }))
  await models.getByRole('button', { name: '重试' }).click()
  await expect(models.getByRole('alert')).toHaveCount(0)
  await expect(models.getByText('窗口内还没有调用记录。')).toBeVisible()
})

test.describe('触屏口径说明', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })
  test('轻触查看口径，再次轻触或点空白关闭，键盘也可关闭', async ({ page }) => {
    await prepare(page)
    await page.goto('/admin')
    const help = page.getByRole('button', { name: '概览口径', exact: true })
    const tip = page.getByRole('tooltip').filter({ hasText: '同一日期范围' })
    await help.tap()
    await expect(tip).toBeVisible()
    await help.tap()
    await expect(tip).toHaveCount(0)
    await help.tap()
    await expect(tip).toBeVisible()
    const heading = page.locator('[data-slot="dashboard-header"] h1')
    const titleBottom = await heading.evaluate(node => node.getBoundingClientRect().bottom)
    await expect.poll(() => tip.evaluate(node => node.getBoundingClientRect().top)).toBeGreaterThan(titleBottom)
    await heading.tap()
    await expect(tip).toHaveCount(0)
    await help.press('Enter')
    await expect(tip).toBeVisible()
    await help.press('Escape')
    await expect(tip).toHaveCount(0)
    await expect(help).toBeFocused()
  })
})

test('窄屏长说明保持在视口内，鼠标可移入阅读，键盘能读取和关闭', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto('/admin')
  const help = page.getByRole('button', { name: '概览口径', exact: true })
  const tooltip = page.getByRole('tooltip').filter({ hasText: '同一日期范围' })
  await help.hover()
  await expect(tooltip).toBeVisible()
  const box = await tooltip.boundingBox()
  expect(box!.x).toBeGreaterThanOrEqual(8)
  expect(box!.x + box!.width).toBeLessThanOrEqual(312)
  expect(box!.y).toBeGreaterThanOrEqual(8)
  expect(box!.y + box!.height).toBeLessThanOrEqual(732)
  expect(await tooltip.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  await tooltip.hover()
  await page.waitForTimeout(180)
  await expect(tooltip).toBeVisible()
  await page.mouse.move(1, 1)
  await expect(tooltip).toHaveCount(0)
  await help.focus()
  await expect(help).toHaveAccessibleDescription(/主数字、费用与调用质量、趋势和排行使用同一日期范围/)
  await expect(tooltip).toBeVisible()
  await page.screenshot({ path: 'test-results/tooltip-mobile.png', animations: 'disabled' })
  await help.press('Escape')
  await expect(tooltip).toHaveCount(0)
  await expect(help).toBeFocused()
})

test('Dashboard 首屏资源与连接状态复用请求，异常说明支持键盘，资源可直接进入管理', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin?days=30&scope=window')
  const inventory = page.getByRole('region', { name: '站点速览', exact: true })
  const healthSummary = page.getByRole('region', { name: '系统连接状态', exact: true })
  await expect(healthSummary).toBeInViewport({ ratio: 1 })
  await inventory.scrollIntoViewIfNeeded()
  await expect(inventory).toBeInViewport({ ratio: 1 })
  await expect(inventory.getByRole('link')).toHaveCount(4)
  for (const [label, value, href] of [
    ['用户', '1,258', '/admin/users'], ['活跃密钥', '2,856', '/admin/keys'],
    ['可用渠道', '22 / 24', '/admin/channels'], ['模型', '136', '/admin/pricing'],
  ]) {
    const link = inventory.getByRole('link', { name: new RegExp(`^${label} `) })
    await expect(link).toContainText(value)
    await expect(link).toHaveAttribute('href', href)
  }
  // 服务状态是页头里的一句话；逐项状态在读屏文字和悬停说明里
  await expect(healthSummary).toContainText('服务 4/4 正常')
  await expect(healthSummary).toContainText('PG: 连接正常')
  const channels = inventory.getByRole('link', { name: /^可用渠道 / })
  await channels.focus()
  await expect(page.getByRole('tooltip')).toHaveText('22 / 24 有可用 key · 2 条已自动停用')
  await expect(channels).toHaveAccessibleDescription('22 / 24 有可用 key · 2 条已自动停用')
  await channels.press('Escape')
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  expect(requests.filter((url) => url === '/admin/diagnose')).toHaveLength(1)
  expect(requests.filter((url) => url === '/admin/stats/inventory')).toHaveLength(1)
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => requests.filter((url) => url === '/admin/diagnose').length).toBe(2)
  expect(requests.filter((url) => url === '/admin/stats/inventory')).toHaveLength(2)
  await channels.focus()
  await channels.press('Enter')
  await expect(page).toHaveURL('/admin/channels')
  await page.goBack()
  await expect(page).toHaveURL('/admin?days=30&scope=window')
})

test('Dashboard 顶部概况加载和失败不显示零值或正常状态，恢复后同步更新', async ({ page }) => {
  await prepare(page)
  let release: () => void = () => undefined
  const pending = new Promise<void>((resolve) => { release = resolve })
  for (const endpoint of ['/admin/diagnose', '/admin/stats/inventory']) await page.route(`**${endpoint}`, async (route) => {
    await pending
    await route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
  })
  await page.goto('/admin')
  const inventory = page.getByRole('region', { name: '站点速览', exact: true })
  const healthSummary = page.getByRole('region', { name: '系统连接状态', exact: true })
  try {
    await expect(inventory.getByRole('status')).toBeVisible()
    await expect(inventory.getByRole('link')).toHaveCount(0)
    await expect(healthSummary.getByRole('status')).toHaveText('检查中')
    await expect(healthSummary).not.toContainText('连接正常')
  } finally { release() }
  await expect(inventory.getByRole('alert')).toBeVisible()
  await expect(inventory.getByRole('link')).toHaveCount(0)
  await expect(healthSummary.getByRole('link', { name: '系统状态待确认' })).toHaveAttribute('href', '#dashboard-attention')
  await page.unroute('**/admin/stats/inventory')
  await page.route('**/admin/diagnose', (route) => route.fulfill({ json: { ...health, clickhouse: null, nats_connected: false } }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(inventory.getByRole('link')).toHaveCount(4)
  // 未启用的组件不计入分母，也不算故障
  await expect(healthSummary).toContainText('服务 2/2 正常')
  await expect(healthSummary).toContainText('PG: 连接正常')
  await expect(healthSummary).toContainText('CH: 未启用或未连接')
  await expect(healthSummary).toContainText('NATS: 未启用或未连接')
  await page.route('**/admin/diagnose', (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(healthSummary.getByRole('link', { name: '系统状态待确认' })).toBeVisible()
  await expect(healthSummary).not.toContainText('连接正常')
})

for (const width of [320, 390, 1280, 1440]) {
  test(`Dashboard：${width}px 布局与长金额不溢出`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 1280 ? 800 : 1000 })
    await prepare(page, width === 390 ? 'en' : 'zh-CN')
    await page.route('**/admin/models?*', (route) => route.fulfill({ json: { data: [{ model_name: 'demo-model', pricing_mode: null }] } }))
    await page.route('**/admin/stats/channels?*', (route) => route.fulfill({ json: { data: [{ channel_id: 1, name: 'OpenAI Primary', error_rate_bp: 760 }] } }))
    await page.goto(width === 1280 ? '/admin' : '/admin?scope=window')
    await expect(page.locator('.recharts-surface').last()).toBeVisible()
    await expect(page.getByRole('link', { name: width === 390 ? 'Detailed analysis' : '详细分析' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    if (width === 320) {
      const amount = page.getByRole('region', { name: '经营概览' }).getByTitle('US$168.00', { exact: true })
      expect(await amount.evaluate((node) => {
        const range = document.createRange()
        range.selectNodeContents(node)
        return range.getClientRects().length
      })).toBe(1)
    }
    if (width >= 1280) {
      // 首屏依次是页头状态、待办条、经营指标和调用质量；下方趋势与分布向下滚动可完整查看，速览贴在分布卡底部。
      await expect(page.getByRole('region', { name: '实时流量' })).toBeInViewport({ ratio: 1 })
      await expect(page.getByRole('region', { name: '系统连接状态' })).toBeInViewport({ ratio: 1 })
      await expect(page.getByRole('region', { name: '经营概览' })).toBeInViewport({ ratio: 1 })
      await expect(page.getByRole('region', { name: '优先处理', exact: true })).toBeInViewport({ ratio: 1 })
      await expect(page.getByRole('region', { name: '费用与调用质量' }).locator('dl')).toBeInViewport({ ratio: 0.98 })
      for (const panel of [page.getByRole('group', { name: '请求量与收入趋势', exact: true }), page.getByRole('region', { name: '用量分布', exact: true }), page.getByRole('region', { name: '站点速览', exact: true })]) {
        await panel.scrollIntoViewIfNeeded()
        await expect(panel).toBeInViewport({ ratio: 0.98 })
      }
    }
    if (width === 390) await page.evaluate(() => document.documentElement.classList.add('dark'))
    await page.screenshot({ path: `test-results/dashboard-${width}.png`, fullPage: true, animations: 'disabled' })
  })
}

for (const width of [320, 390, 768, 1024, 1366]) {
  test(`Dashboard ${width}px 实时与服务状态在页头，其后依次展示待办、经营指标和调用质量`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    const requests = await prepare(page)
    await page.goto('/admin')
    const summary = page.getByRole('region', { name: '经营概览', exact: true })
    const realtime = page.getByRole('region', { name: '实时流量', exact: true })
    const attention = page.getByRole('region', { name: '优先处理', exact: true })
    const operations = page.getByRole('region', { name: '费用与调用质量', exact: true })
    await expect(page.getByRole('main').getByRole('region').first()).toHaveAccessibleName('实时流量')
    await expect(realtime).toHaveCount(1)
    await expect(realtime).toBeInViewport({ ratio: 1 })
    await expect(attention).toBeVisible()
    await expect(summary.getByRole('link')).toHaveCount(4)
    const [liveBox, attentionBox, summaryBox, operationsBox] = await Promise.all([realtime, attention, summary, operations].map((panel) => panel.boundingBox()))
    expect(liveBox!.y + liveBox!.height).toBeLessThanOrEqual(attentionBox!.y)
    expect(attentionBox!.y + attentionBox!.height).toBeLessThanOrEqual(summaryBox!.y)
    expect(summaryBox!.y + summaryBox!.height).toBeLessThanOrEqual(operationsBox!.y)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(requests.filter((url) => url.startsWith('/admin/stats/realtime?'))).toHaveLength(1)
    await page.screenshot({ path: test.info().outputPath(`dashboard-realtime-first-${width}.png`), animations: 'disabled' })
    await summary.scrollIntoViewIfNeeded()
    await expect(summary).toBeInViewport({ ratio: 1 })
  })
}

test('Dashboard 排行直接展示请求量，免费调用有数量且不能伪造消费占比', async ({ page }) => {
  const requests = await prepare(page)
  await page.route('**/admin/stats/breakdown?*', (route) => route.fulfill({ json: {
    total_amount_micro: 0, total_requests: 1234567, data: [
      { rank: 1, key: 'free-model', label: 'Example free model', channel_id: 9, amount_micro: 0, share_bp: 0, requests: 1234567 },
    ],
  } }))
  await page.goto('/admin?days=30')
  for (const name of ['模型消费排行', '渠道消费排行']) {
    await showDistribution(page, name === '模型消费排行' ? 'model' : 'channel')
    const ranking = page.getByRole('region', { name, exact: true })
    const row = ranking.getByRole('listitem')
    await expect(row.getByRole('link')).toHaveAccessibleName(/123万 次请求/)
    await expect(row).toContainText('US$0.00')
    await expect(row).toContainText('—')
    await expect(row).not.toContainText('0%')
    // 总消费为 0 时占比未知：只留一条灰底，不画任何占比
    await expect(ranking.locator('[data-share-bp]')).toHaveCount(0)
  }
  // 请求次数取自已返回的排行，不追加实体或日志查询。
  expect(requests.filter((url) => url.startsWith('/admin/logs'))).toHaveLength(0)
})

test('Dashboard 渠道排行：渠道名是邮箱就遮住中间，普通渠道名与模型排行原样', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/stats/breakdown?*', (route) => route.fulfill({ json: {
    total_amount_micro: 3_000_000, total_requests: 30, data: [
      { rank: 1, key: '1', label: 'harry.potter@gmail.com', channel_id: 1, amount_micro: 2_000_000, share_bp: 6667, requests: 20 },
      { rank: 2, key: '2', label: 'openai-main', channel_id: 2, amount_micro: 1_000_000, share_bp: 3333, requests: 10 },
    ],
  } }))
  await page.goto('/admin?days=30')
  await showDistribution(page, 'channel')
  const channels = page.getByRole('region', { name: '渠道消费排行', exact: true })
  await expect(channels.getByRole('link', { name: /ha\*\*\*er@gmail\.com/ })).toBeVisible()
  await expect(channels).toContainText('openai-main')
  expect(await channels.innerText()).not.toContain('harry.potter@gmail.com')
  expect(await channels.innerHTML()).not.toContain('harry.potter@gmail.com')
  // 只有渠道维度遮：同样的行放进模型排行，label 是模型名，原样
  await showDistribution(page, 'model')
  await expect(page.getByRole('region', { name: '模型消费排行', exact: true })).toContainText('harry.potter@gmail.com')
})

test('Dashboard 站点速览直接呈现资源增量和异常数，停用与无密钥同时展示且摘要口径一致', async ({ page }) => {
  const requests = await prepare(page)
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.route('**/admin/stats/inventory', (route) => {
    requests.push('/admin/stats/inventory')
    return route.fulfill({ json: {
      users: { total: 1258, active: 1100, new_today: 16, new_7d: 56 }, api_keys: { total: 3210, active: 2856, used_7d: 1560 },
      channels: { total: 24, healthy: 20, no_key: 2, auto_disabled: 2 }, models: { total: 136, priced: 132, served: 128 },
    } })
  })
  await page.goto('/admin')
  const inventory = page.getByRole('region', { name: '站点速览', exact: true })
  await inventory.scrollIntoViewIfNeeded()
  for (const text of ['今日 +16', '7 天用过 1,560', '2 停用 · 2 无密钥', '4 未定价']) {
    await expect(inventory.getByText(text, { exact: true })).toBeInViewport({ ratio: 1 })
  }
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  const attention = page.locator('#dashboard-attention')
  await expect(attention.getByRole('link')).toHaveCount(3)
  await expect(attention).toContainText('4 个模型未配置定价')
  const autoDisabled = attention.getByRole('link').filter({ hasText: '2 条已自动停用' })
  const noKey = attention.getByRole('link').filter({ hasText: '2 条启用但无可用 key' })
  await expect(autoDisabled).toHaveAttribute('href', '/admin/channels?issue=auto_disabled')
  await expect(noKey).toHaveAttribute('href', '/admin/channels?issue=no_key')
  await expect(noKey).toContainText('严重')
  expect(requests.filter((url) => url === '/admin/stats/inventory')).toHaveLength(1)
  await page.screenshot({ path: 'test-results/dashboard-resource-summary-1366.png', animations: 'disabled' })
})

test('待办只展示当前管理员可处理的异常数，刷新重新核对可见渠道', async ({ page }) => {
  await prepare(page)
  await page.route('**/api/me', route => route.fulfill({ json: {
    user_id: 3, key_id: 4, role: 10, permissions: ['billing.read', 'channel.read.own'], group: 'default', balance_micro: 0,
  } }))
  const cache: (string | undefined)[] = []
  await page.route('**/admin/stats/inventory', route => {
    cache.push(route.request().headers()['cache-control'])
    return route.fulfill({ json: {
      users: { total: 4 }, api_keys: { total: 5, active: 5 }, models: { total: 1, priced: 1 },
      channels: { total: 12, healthy: 7, no_key: 3, auto_disabled: 2 },
    } })
  })
  let missing = 1
  const hits: string[] = []
  await page.route('**/admin/channels?*', route => {
    const params = new URL(route.request().url()).searchParams
    const issue = params.get('issue')!
    hits.push(issue)
    return route.fulfill({ json: { data: [], total: issue === 'no_key' ? missing : 0 } })
  })
  await page.goto('/admin')
  const issues = page.locator('#dashboard-attention a[href*="issue="]')
  await expect(issues).toHaveCount(1)
  await expect(issues).toContainText('1 条启用但无可用 key')
  await expect(issues).toHaveAttribute('href', '/admin/channels?issue=no_key')
  await expect.poll(() => hits.slice().sort()).toEqual(['auto_disabled', 'no_key'])
  missing = 0
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(issues).toHaveCount(0)
  await expect.poll(() => hits.length).toBe(4)
  expect(cache.at(-1)).toBe('no-cache')
})

test('Dashboard 资源汇总刷新失败后，待办不能把缺失的渠道状态报为正常', async ({ page }) => {
  await prepare(page)
  await page.goto('/admin')
  const attention = page.locator('#dashboard-attention')
  await expect(attention.getByRole('link')).toHaveCount(2)
  await page.route('**/admin/stats/inventory', (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  // 汇总失败：不再列出依赖它的待办，也不显示“没有问题”，只说明检查没做完并给重试
  await expect(attention.getByText('部分检查未完成，暂时无法确认全部状态。')).toBeVisible()
  await expect(page.getByRole('region', { name: '站点速览', exact: true }).getByRole('link')).toHaveCount(0)
  await expect(attention.getByRole('link')).toHaveCount(0)
  await page.route('**/admin/stats/inventory', (route) => route.fulfill({ json: {
    users: { total: 1, active: 1, new_today: 0, new_7d: 0 }, api_keys: { total: 0, active: 0, used_7d: 0 },
    channels: { total: 0, healthy: 0, no_key: 0, auto_disabled: 0 }, models: { total: 0, priced: 0, served: 0 },
  } }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(attention).toHaveCount(0)
  const channels = page.getByRole('region', { name: '站点速览', exact: true }).getByRole('link', { name: /^可用渠道/ })
  await expect(channels).toContainText('暂无可用')
  await expect(channels).not.toContainText('可调用')
})

test('首页排行按全量指标取榜，两个排行独立，详情与返回保留所选指标', async ({ page }) => {
  const requests = await prepare(page)
  await page.route('**/admin/stats/breakdown?*', (route) => {
    const url = new URL(route.request().url())
    const metric = url.searchParams.get('metric')
    if (!metric) return route.fallback()
    requests.push(url.pathname + url.search)
    const channel = url.searchParams.get('by') === 'channel'
    return route.fulfill({ json: { total_requests: 10000, total_tokens: 1000000, total_amount_micro: 10000000, data: [{
      rank: 1, key: channel ? '77' : 'free-high-volume', label: channel ? 'Token intensive channel' : null,
      channel_id: channel ? 77 : undefined, requests: 9000, request_share_bp: 9000, tokens: 700000, token_share_bp: 7000, amount_micro: 0, share_bp: 0,
    }] } })
  })
  await page.goto('/admin?days=30')
  await page.getByRole('combobox', { name: '模型排行指标' }).selectOption('requests')
  const models = page.getByRole('region', { name: '模型请求排行', exact: true })
  await expect(models.getByRole('listitem')).toHaveCount(1)
  await expect(models.getByRole('listitem')).toContainText('90.0%')
  await expect(models.getByRole('listitem').getByRole('link')).toHaveAttribute('href', '/admin/stats?days=30&measure=requests&model=free-high-volume')
  await showDistribution(page, 'channel')
  await expect(page.getByRole('combobox', { name: '渠道排行指标' })).toHaveValue('amount')
  await page.getByRole('combobox', { name: '渠道排行指标' }).selectOption('tokens')
  const channels = page.getByRole('region', { name: '渠道 Token 排行', exact: true })
  await expect(channels).toContainText('70万 Tokens')
  await expect(channels).toContainText('70.0%')
  await showDistribution(page, 'model')
  await models.getByRole('link', { name: '查看全部' }).click()
  await expect(page.getByRole('combobox', { name: '排序指标' })).toHaveValue('requests')
  await expect.poll(() => requests.includes('/admin/stats/breakdown?days=30&by=model&limit=50&metric=requests')).toBe(true)
  await page.goBack()
  await expect(page.getByRole('combobox', { name: '模型排行指标' })).toHaveValue('requests')
  await showDistribution(page, 'channel')
  await expect(page.getByRole('combobox', { name: '渠道排行指标' })).toHaveValue('tokens')
  await showDistribution(page, 'model')
  await page.reload()
  await expect(models).toContainText('free-high-volume')
  const before = requests.filter((url) => url.includes('limit=5&metric=')).length
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => requests.filter((url) => url.includes('limit=5&metric=')).length).toBe(before + 2)
  expect(requests.filter((url) => url.startsWith('/admin/stats/margin'))).toHaveLength(0)
})

test('Token 趋势共用汇总数据，支持小时口径、补零、导出与刷新恢复', async ({ page }) => {
  const requests = await prepare(page)
  await page.route('**/admin/stats/trend?*', (route) => {
    const url = new URL(route.request().url())
    requests.push(url.pathname + url.search)
    return route.fulfill({ json: { days: 1, granularity: 'hour', window: { start_at: '2026-09-26 00:00:00', end_at: '2026-09-26 02:15:00', timezone: 'UTC' }, total: { requests: 3 }, data: [
      { bucket: '2026-09-26 00:00:00', requests: 2, amount_micro: 1000000, tokens: 4000 },
      { bucket: '2026-09-26 02:00:00', requests: 1, amount_micro: 2000000, tokens: 2000 },
    ] } })
  })
  await page.goto('/admin?days=1')
  await expect(page.getByRole('region', { name: '经营概览' })).toContainText('42 次失败')
  await page.getByRole('group', { name: '图表指标' }).getByRole('button', { name: 'Token', exact: true }).click()
  await expect(page.getByText('小时均值').locator('..')).toContainText('2,000')
  await expect(page.getByText('小时峰值').locator('..')).toContainText('4,000 · 09-26 00:00:00')
  const trend = page.getByRole('group', { name: 'Token 用量趋势', exact: true })
  await trend.getByRole('button', { name: '数据表' }).click()
  await expect(trend.locator('tbody tr')).toHaveCount(3)
  await expect(trend.locator('tbody tr').nth(1).locator('td')).toHaveText(['2026-09-26 01:00:00', '0'])
  const download = page.waitForEvent('download')
  await trend.getByRole('button', { name: '导出全部 CSV' }).click()
  expect(await readFile((await (await download).path())!, 'utf8')).toContain('2026-09-26 00:00:00,4000')
  expect(requests.filter(isChart)).toHaveLength(1)
  expect(requests.filter(isUsage)).toHaveLength(1)
  await page.reload()
  await expect(page.getByRole('group', { name: '图表指标' }).getByRole('button', { name: 'Token', exact: true })).toHaveAttribute('aria-pressed', 'true')
})

test('四项待办集中在页头下方的待办条，服务恢复后资源异常仍保留，不再显示重复栏目', async ({ page }) => {
  const requests = await prepare(page)
  await page.route('**/admin/diagnose', (route) => {
    requests.push('/admin/diagnose')
    return route.fulfill({ json: { ...health, redis: false, cooling_keys: 3 } })
  })
  await page.goto('/admin?days=30')
  const actions = page.getByRole('region', { name: '优先处理', exact: true })
  await expect(actions).toBeInViewport({ ratio: 1 })
  await expect(actions.getByRole('link', { name: /Redis/ })).toHaveAttribute('href', '/admin/monitor')
  await expect(actions.getByRole('link', { name: /3 把渠道 key/ })).toHaveAttribute('href', '/admin/channels')
  await expect(actions.getByRole('link', { name: /Redis/ }).getByText('查看监控', { exact: true })).toBeVisible()
  await expect(actions.getByRole('link', { name: /3 把渠道 key/ }).getByText('查看渠道', { exact: true })).toBeVisible()
  await expect(actions.getByRole('link')).toHaveCount(4)
  await expect(actions).toContainText('模型尚未定价')
  await expect(page.getByRole('heading', { name: /^(需要注意|站点规模)$/ })).toHaveCount(0)
  await expect(page.getByRole('region', { name: '站点速览', exact: true })).toHaveCount(1)
  expect(requests.filter((url) => url === '/admin/diagnose')).toHaveLength(1)
  await page.route('**/admin/diagnose', (route) => route.fulfill({ json: health }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(actions.getByRole('link')).toHaveCount(2)
  await expect(actions).not.toContainText('服务连接异常')
  await expect(actions).not.toContainText('3 把渠道 key')
})

for (const width of [1024, 1440]) {
  test(`待办条 ${width}px：成行排列、紧急优先，全部在原位展开并可键盘访问`, async ({ page }) => {
    const requests = await prepare(page)
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.addInitScript((dark) => localStorage.setItem('okapi.theme', dark ? 'dark' : 'light'), width === 1440)
    await page.route('**/admin/diagnose', (route) => route.fulfill({ json: { ...health, redis: false, dlq_depth: 3, outbox_pending: 1000, cooling_keys: 2 } }))
    await page.route('**/admin/pools', (route) => route.fulfill({ json: { data: [{ pool_code: 'empty-pool', channel_count: 0 }] } }))
    await page.route('**/admin/stats/channels?*', (route) => route.fulfill({ json: { data: [{ channel_id: 42, name: 'Primary', error_rate_bp: 700 }] } }))
    await page.route('**/admin/reconciliation', (route) => route.fulfill({ json: { drift_count: 1, drifts: [{ user_id: 2 }] } }))
    await page.goto('/admin?days=30&scope=window')
    const actions = page.getByRole('region', { name: '优先处理', exact: true })
    const links = actions.getByRole('link')
    await expect(links).toHaveCount(4)
    await expect(links.nth(0)).toHaveAccessibleName(/Redis 不可达/)
    await expect(links.nth(0)).toContainText('严重')
    await expect(links.nth(1)).toHaveAccessibleName(/死信队列有 3 条/)
    await expect(links.nth(2)).toHaveAccessibleName(/4 个模型未配置定价/)
    await expect(links.nth(3)).toHaveAccessibleName(/2 条已自动停用/)
    // 一行放得下几项就放几项（至少两项），最多两行；同一行里互不重叠
    const boxes = await links.evaluateAll((nodes) => nodes.map((node) => { const b = node.getBoundingClientRect(); return { x: b.x, y: Math.round(b.y), right: b.right } }))
    const rows = [...new Set(boxes.map((b) => b.y))]
    expect(rows.length).toBeLessThanOrEqual(2)
    expect(boxes.filter((b) => b.y === rows[0]).length).toBeGreaterThanOrEqual(2)
    for (const y of rows) {
      const row = boxes.filter((b) => b.y === y)
      for (let i = 1; i < row.length; i++) expect(row[i].x).toBeGreaterThanOrEqual(row[i - 1].right)
    }
    await expect(actions).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole('heading', { name: /^(需要注意|站点规模)$/ })).toHaveCount(0)
    await expect(page.getByRole('region', { name: '系统连接状态' })).toContainText('Redis: 连接异常')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: `test-results/dashboard-four-alerts-${width}.png`, animations: 'disabled' })
    await links.first().focus()
    await expect(links.first()).toHaveAccessibleName(/付费请求已 fail-closed 拒绝/)
    const before = requests.length
    const all = actions.getByRole('button', { name: '全部 9 项', exact: true })
    await expect(all).toHaveAttribute('aria-expanded', 'false')
    const hiddenCritical = actions.getByText('另有 2 项严重', { exact: true })
    await expect(links.getByText('严重', { exact: true })).toHaveCount(4)
    await expect(hiddenCritical).toBeVisible()
    await expect(all).toHaveAttribute('aria-describedby', /\S+/)
    await expect(all).toHaveAccessibleDescription('另有 2 项严重')
    await all.focus()
    await all.press('Enter')
    await expect(links).toHaveCount(9)
    const less = actions.getByRole('button', { name: '收起', exact: true })
    await expect(less).toHaveAttribute('aria-expanded', 'true')
    await expect(hiddenCritical).toBeHidden()
    await expect(less).toHaveAccessibleDescription('')
    await expect(links.getByText('严重', { exact: true })).toHaveCount(6)
    const listId = await less.getAttribute('aria-controls')
    await expect(page.locator(`[id="${listId}"]`).getByRole('link')).toHaveCount(9)
    await expect(actions.getByRole('link', { name: /渠道错误率 ≥ 5%/ })).toHaveAttribute('href', '/admin/quality?days=30&tab=channels')
    await expect(actions.getByRole('link', { name: /渠道错误率 ≥ 5%/ }).getByText('查看渠道健康', { exact: true })).toBeVisible()
    await expect(actions.getByRole('link', { name: /调度池是空的/ })).toHaveAttribute('href', '/admin/pools')
    // 严重的排在前面，提醒（积压、冷却中的 key、空池）在后
    await expect(actions.getByRole('link', { name: /outbox 积压/ })).toContainText('提醒')
    expect(requests.length).toBe(before)
    await less.press('Enter')
    await expect(links).toHaveCount(4)
    await all.press('Enter')
    await page.getByRole('button', { name: '近 7 天', exact: true }).click()
    await expect(links).toHaveCount(4)
    await expect(all).toHaveAttribute('aria-expanded', 'false')
  })
}

test('待办条仅展示真实的零到四项，不补占位项，没有待办时整条不占位', async ({ page }) => {
  await prepare(page)
  let count = 0
  await page.route('**/admin/diagnose', (route) => route.fulfill({ json: { ...health, redis: count < 1, dlq_depth: count >= 2 ? 1 : 0, outbox_pending: count >= 3 ? 1000 : 0, cooling_keys: count >= 4 ? 1 : 0 } }))
  await page.route('**/admin/stats/inventory', (route) => route.fulfill({ json: {
    users: { total: 1, active: 1, new_today: 0, new_7d: 0 }, api_keys: { total: 1, active: 1, used_7d: 1 },
    channels: { total: 1, healthy: 1, no_key: 0, auto_disabled: 0 }, models: { total: 1, priced: 1, served: 1 },
  } }))
  for (count = 0; count <= 4; count++) {
    await page.goto('/admin')
    const actions = page.locator('#dashboard-attention')
    if (count === 0) {
      // 先等检查都回来，再确认整条确实没有出现
      await expect(page.getByRole('region', { name: '系统连接状态' })).toContainText('服务 4/4 正常')
      await expect(page.getByRole('region', { name: '站点速览', exact: true }).getByRole('link')).toHaveCount(4)
      await expect(actions).toHaveCount(0)
    } else {
      await expect(actions.getByRole('link')).toHaveCount(count)
      await expect(actions.getByRole('button', { name: /全部/ })).toHaveCount(0)
    }
  }
})

for (const width of [1024, 1440]) {
  test(`首页分布 ${width}px：单卡三个视图，最多五项且不足不补数据并与趋势上下对齐`, async ({ page }) => {
    await prepare(page)
    await page.setViewportSize({ width, height: 1000 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.addInitScript((dark) => localStorage.setItem('okapi.theme', dark ? 'dark' : 'light'), width === 1440)
    let count = 1
    await page.route('**/admin/stats/breakdown?*', (route) => {
      const url = new URL(route.request().url()), channel = url.searchParams.get('by') === 'channel'
      expect(url.searchParams.get('limit')).toBe('5')
      return route.fulfill({ json: { total_requests: 17, total_amount_micro: 700, data: Array.from({ length: channel ? count + 1 : count }, (_, i) => ({
        key: channel ? String(i + 1) : `gpt-model-${i + 1}`, label: channel ? `Channel ${i + 1}` : null,
        rank: i + 1, channel_id: i + 1, requests: 17 - i, amount_micro: 700 - i, share_bp: 10000 - i,
      })) } })
    })
    await page.route('**/admin/stats/trend?*', (route) => route.fulfill({ json: {
      days: 7, window: { start_date: '2026-09-21', end_date: '2026-09-27', timezone: 'UTC' },
      data: [{ bucket: '2026-09-27', requests: 17, tokens: 352, amount_micro: 700 }],
      total: { requests: 17, errors: 14, prompt_tokens: 42, completion_tokens: 310, cached_tokens: 0, reasoning_tokens: 0, cache_write_tokens: null, cache_hit_bp: null },
    } }))
    const models = page.getByRole('region', { name: '模型消费排行', exact: true })
    const channels = page.getByRole('region', { name: '渠道消费排行', exact: true })
    const tokens = page.getByRole('region', { name: 'Token 用量构成', exact: true })
    const distribution = page.getByRole('region', { name: '用量分布', exact: true })
    const trend = page.locator('[data-slot="dashboard-trend"]')
    const checkAlignment = async () => {
      const [left, right] = await Promise.all([trend, distribution].map((panel) => panel.boundingBox()))
      expect(Math.abs(right!.y - left!.y)).toBeLessThanOrEqual(1)
      expect(Math.abs(right!.y + right!.height - left!.y - left!.height)).toBeLessThanOrEqual(1)
      await expect(distribution.getByRole('tabpanel')).toHaveCount(1)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    }
    for (count of [1, 2, 3, 5, 6, 0]) {
      await page.goto('/admin')
      await expect(models.getByRole('listitem')).toHaveCount(Math.min(count, 5))
      await expect(models.locator('[data-slot="share-bar"]')).toHaveCount(Math.min(count, 5))
      if (count > 0) await expect(models).toContainText(`前 ${Math.min(count, 5)} 项占比`)
      await expect(models.getByRole('button', { name: /再看|收起/ })).toHaveCount(0)
      await checkAlignment()
      await showDistribution(page, 'channel')
      await expect(channels.getByRole('listitem')).toHaveCount(Math.min(count + 1, 5))
      await checkAlignment()
      await showDistribution(page, 'tokens')
      await expect(tokens).toContainText('缓存数据未完整上报')
      await expect(tokens.locator('[data-slot="token-segments"]')).toBeVisible()
      await checkAlignment()
      if (count === 1 || count === 3) await page.screenshot({ path: test.info().outputPath(`dashboard-distribution-${width}-${count}-rows.png`), fullPage: true, animations: 'disabled' })
      await showDistribution(page, 'model')
    }
    await expect(models.getByText('窗口内还没有调用记录。')).toBeVisible()
    await page.route('**/admin/stats/breakdown?*', (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(models.getByRole('alert')).toBeVisible()
    await expect(models.getByRole('listitem')).toHaveCount(0)
    await checkAlignment()
    await showDistribution(page, 'channel')
    await expect(channels.getByRole('alert')).toBeVisible()
    await checkAlignment()
  })
}

for (const width of [1024, 1280, 1920]) {
  test(`首页趋势图 ${width}px：绘图区撑满趋势卡，右侧更高时图下方只留一行说明`, async ({ page }) => {
    await prepare(page)
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/admin')
    const trend = page.locator('[data-slot="dashboard-trend"]')
    const plot = trend.getByLabel('趋势绘图区')
    await expect(plot).toBeVisible()
    // 今天还没过完：图下那一行是「截至目前」的说明
    const note = trend.getByText('09-26 为今日，数据未完结，以浅色显示。')
    await expect(note).toBeVisible()
    const [card, area, notice, distribution] = await Promise.all([trend.boundingBox(), plot.boundingBox(), note.boundingBox(), page.getByRole('region', { name: '用量分布', exact: true }).boundingBox()])
    // 右侧三个分布共用一卡；两侧保持等高，趋势绘图区随卡片撑满，图与说明之间、说明与卡片底边之间只剩间距与内边距。
    expect(notice!.y - (area!.y + area!.height)).toBeLessThanOrEqual(12)
    expect(card!.y + card!.height - (notice!.y + notice!.height)).toBeLessThanOrEqual(18)
    expect(area!.height).toBeGreaterThanOrEqual(144)
    expect(Math.abs(distribution!.y + distribution!.height - card!.y - card!.height)).toBeLessThanOrEqual(1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

test('首页 768px 平板：四张指标卡 2×2 铺满两行，右缘与第一行对齐', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 768, height: 1024 })
  await page.goto('/admin')
  const cards = page.getByRole('region', { name: '经营概览' }).getByRole('link')
  await expect(cards).toHaveCount(4)
  const [a, b, c, d] = await Promise.all((await cards.all()).map((card) => card.boundingBox()))
  expect(Math.abs(a!.y - b!.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(c!.y - d!.y)).toBeLessThanOrEqual(1)
  expect(c!.y).toBeGreaterThan(a!.y + a!.height)
  expect(Math.abs(c!.x - a!.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(d!.x + d!.width - b!.x - b!.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(a!.x + a!.width + 10 - b!.x)).toBeLessThanOrEqual(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('首页趋势柱顶数值对齐各自日期：中间有空日时不错位', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/admin')
  // 综合视图叠着右轴折线，柱顶不标数值；切到单一的请求数口径才逐柱标注
  await page.getByRole('group', { name: '图表指标' }).getByRole('button', { name: '请求数', exact: true }).click()
  const plot = page.locator('[data-slot="dashboard-trend"]').getByLabel('趋势绘图区')
  await expect(plot).toBeVisible()
  // 09-21、09-22 没有请求（没有柱形）：后面每根柱子顶上的数值仍须是它自己那天的
  const centers = async (selector: string) => (await plot.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect()
    return { x: box.x + box.width / 2, text: node.textContent ?? '' }
  }))).sort((a, b) => a.x - b.x)
  const bars = (await centers('.recharts-bar-rectangle path')).filter((bar) => bar.x > 0)
  const labels = await centers('.recharts-label-list text')
  expect(labels.map((label) => label.text)).toEqual(['2,800', '1,400', '4,200'])
  expect(bars).toHaveLength(3)
  for (const [index, label] of labels.entries()) expect(Math.abs(label.x - bars[index]!.x)).toBeLessThanOrEqual(2)
  await page.screenshot({ path: test.info().outputPath('dashboard-trend.png'), animations: 'disabled' })
})
