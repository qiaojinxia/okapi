import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appliedConditions, openAdvanced } from './analysis-filters'

// 固定“现在”：月历里的“今天”、可选的最晚一天才稳定（时区一律按 UTC）。
const NOW = new Date('2026-09-15T12:00:00Z')
const LOGS = '/portal/logs?scope=user&start_date=2026-09-10&end_date=2026-09-13&timezone=UTC'

async function prepare(page: Page, language = 'zh-CN') {
  await page.addInitScript((language) => {
    localStorage.setItem('okapi.key', 'date-fixture')
    localStorage.setItem('okapi.lang', language)
  }, language)
  await page.clock.setFixedTime(NOW)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.route('**/*', (route) => {
    const request = route.request(), url = new URL(request.url())
    if (request.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()
    const json = url.pathname === '/api/me' ? { user_id: 1, key_id: 1, role: 100, permissions: ['*'], balance_micro: 0, group: 'default' }
      : url.pathname === '/api/notice' ? { notice: null }
        : url.pathname === '/admin/stats/trend' ? { days: 7, granularity: 'day', scope: {}, total: {}, previous: {}, data: [] }
          : { data: [], total: 0, has_more: false, next_before: null }
    return route.fulfill({ json })
  })
}

/// 入场动画走完再量位置：刚插进页面的那一帧里浮层还带着 scale / translate。
async function settled(panel: Locator) {
  await expect(panel).toBeVisible()
  await panel.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)))
}

async function openRange(page: Page, name = '2026-09-10 — 2026-09-13') {
  const trigger = page.getByRole('button', { name, exact: true })
  const panel = page.getByRole('dialog', { name: '自定义日期' })
  await trigger.click()
  await settled(panel)
  return { trigger, panel }
}

test('自定义日期在页面上只有一个按钮，点开是浮在页面上方的弹出框，不挤开版面', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/logs?scope=user&timezone=UTC')
  const filters = page.locator('[data-slot="log-filters"]')
  const trigger = filters.getByRole('button', { name: '自定义日期', exact: true })
  await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('input[type=date]')).toHaveCount(0)
  const before = (await filters.boundingBox())!
  await trigger.click()
  const panel = page.getByRole('dialog', { name: '自定义日期' })
  await settled(panel)
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(panel.locator('input[type=date]')).toHaveCount(2)
  await expect(panel.getByRole('grid')).toBeVisible()
  // 浮层挂在 body 上，不在筛选卡片里，卡片高度不变
  await expect(filters.getByRole('dialog')).toHaveCount(0)
  expect((await filters.boundingBox())!.height).toBe(before.height)
  const anchor = (await trigger.boundingBox())!, box = (await panel.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(anchor.y + anchor.height)
  expect(box.y - (anchor.y + anchor.height)).toBeLessThan(16)
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
})

test('Esc 关闭并把焦点还给按钮；点外面、焦点移走也关闭；没应用的草稿不留', async ({ page }) => {
  await prepare(page)
  await page.goto(LOGS)
  const { trigger, panel } = await openRange(page)
  // 打开后焦点落在第一个输入框
  await expect(panel.getByLabel('开始日期')).toBeFocused()
  await panel.getByLabel('开始日期').fill('2026-09-01')
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(page).toHaveURL(/start_date=2026-09-10&end_date=2026-09-13/)
  // 再打开：草稿回到已应用的范围，而不是上次没应用的 09-01
  await trigger.click()
  await expect(panel.getByLabel('开始日期')).toHaveValue('2026-09-10')
  await page.locator('#main-content').getByRole('heading').first().click()
  await expect(panel).toHaveCount(0)
  await trigger.click()
  await expect(panel).toBeVisible()
  await page.getByRole('textbox', { name: '请求 ID', exact: true }).focus()
  await expect(panel).toHaveCount(0)
  // 取消按钮同样收起并还焦点
  await trigger.click()
  await panel.getByRole('button', { name: '取消', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(trigger).toBeFocused()
})

test('下方放不下就翻到按钮上方，整块都在窗口内', async ({ page }) => {
  await prepare(page)
  await page.goto(LOGS)
  const trigger = page.getByRole('button', { name: '2026-09-10 — 2026-09-13', exact: true })
  const anchor = (await trigger.boundingBox())!
  const height = Math.ceil(anchor.y + anchor.height) + 40
  await page.setViewportSize({ width: 1280, height })
  await trigger.click()
  const panel = page.getByRole('dialog', { name: '自定义日期' })
  await settled(panel)
  const above = (await trigger.boundingBox())!, box = (await panel.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(above.y)
  // 放不下的部分在浮层自己里面滚，不是被窗口切掉
  expect(await panel.evaluate((element) => getComputedStyle(element).overflowY)).toBe('auto')
})

test('窗口临时缩得很小、触发器暂时落到窗口外，浮层不收起，恢复后仍在按钮下方', async ({ page }) => {
  await prepare(page)
  await page.goto(LOGS)
  const { trigger, panel } = await openRange(page)
  // 窗口缩放的瞬间（整页截图、最小化再还原都会出现）触发器会整个落到窗口外
  await page.setViewportSize({ width: 1280, height: 60 })
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(panel).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 800 })
  await settled(panel)
  // 重新定位排在 resize 之后的下一帧：轮询到浮层回到按钮正下方，而不是立刻量
  const gap = async () => {
    const anchor = (await trigger.boundingBox())!, box = (await panel.boundingBox())!
    return box.y - (anchor.y + anchor.height)
  }
  await expect.poll(gap).toBeGreaterThanOrEqual(0)
  await expect.poll(gap).toBeLessThan(16)
})

test('月历点选：第一下落起点、第二下落终点，点在起点之前重新当起点；输入框与月历是同一份草稿', async ({ page }) => {
  await prepare(page)
  await page.goto(LOGS)
  const { panel } = await openRange(page)
  const start = panel.getByLabel('开始日期'), end = panel.getByLabel('结束日期')
  const apply = panel.getByRole('button', { name: '应用日期', exact: true })
  await expect(panel.getByRole('grid')).toHaveAttribute('data-month', '2026-09')
  await expect(panel.getByRole('gridcell', { selected: true })).toHaveCount(4)
  await panel.locator('[data-date="2026-09-10"]').click()
  await expect(start).toHaveValue('2026-09-10')
  await expect(end).toHaveValue('')
  await expect(apply).toBeDisabled()
  await panel.locator('[data-date="2026-09-03"]').click()
  await expect(start).toHaveValue('2026-09-03')
  await expect(end).toHaveValue('')
  await panel.locator('[data-date="2026-09-06"]').click()
  await expect(end).toHaveValue('2026-09-06')
  await expect(panel.getByRole('gridcell', { selected: true })).toHaveCount(4)
  await expect(apply).toBeEnabled()
  // 敲输入框，月历的色带跟着变
  await end.fill('2026-09-09')
  await expect(panel.getByRole('gridcell', { selected: true })).toHaveCount(7)
  // 起点敲到别的月份，月历翻到那个月
  await start.fill('2026-07-20')
  await expect(panel.getByRole('grid')).toHaveAttribute('data-month', '2026-07')
  await start.fill('2026-09-03')
  await apply.click()
  await expect(page.getByRole('dialog', { name: '自定义日期' })).toHaveCount(0)
  await expect(page).toHaveURL(/start_date=2026-09-03&end_date=2026-09-09/)
  await expect(page.getByRole('button', { name: '2026-09-03 — 2026-09-09', exact: true })).toBeVisible()
})

test('月历不能选未来的日子，也翻不到未来的月份', async ({ page }) => {
  await prepare(page)
  await page.goto(LOGS)
  const { panel } = await openRange(page)
  await expect(panel.locator('[data-date="2026-09-15"]')).toHaveAttribute('aria-current', 'date')
  await expect(panel.locator('[data-date="2026-09-16"]')).toHaveAttribute('aria-disabled', 'true')
  await panel.locator('[data-date="2026-09-16"]').click({ force: true })
  await expect(panel.getByLabel('结束日期')).toHaveValue('2026-09-13')
  await expect(panel.getByRole('button', { name: '下个月', exact: true })).toBeDisabled()
  await expect(panel.getByRole('button', { name: '下一年', exact: true })).toBeDisabled()
  await expect(panel.getByRole('button', { name: '上个月', exact: true })).toBeEnabled()
  await expect(panel.getByLabel('结束日期')).toHaveAttribute('max', '2026-09-15')
  // 输入框里手敲未来的日子：不能应用
  await panel.getByLabel('结束日期').fill('2026-09-20')
  await expect(panel.getByRole('button', { name: '应用日期', exact: true })).toBeDisabled()
})

test('月历键盘：方向键 / Home / End / PageUp 在日历里移动，Enter 与空格依次选起止', async ({ page }) => {
  await prepare(page)
  await page.goto(LOGS)
  const { panel } = await openRange(page)
  const day = (value: string) => panel.locator(`[data-date="${value}"]`)
  // 只有一个日子在 Tab 序里
  await expect(panel.locator('[data-date][tabindex="0"]')).toHaveCount(1)
  await day('2026-09-10').focus()
  await page.keyboard.press('ArrowRight')
  await expect(day('2026-09-11')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(day('2026-09-15'), '下一周越过今天，停在今天').toBeFocused()
  await page.keyboard.press('Home')
  await expect(day('2026-09-14'), '中文周一起').toBeFocused()
  await page.keyboard.press('PageUp')
  await expect(panel.getByRole('grid')).toHaveAttribute('data-month', '2026-08')
  await expect(day('2026-08-14')).toBeFocused()
  await page.keyboard.press('Shift+PageUp')
  await expect(panel.getByRole('grid')).toHaveAttribute('data-month', '2025-08')
  await expect(day('2025-08-14')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(panel.getByLabel('开始日期')).toHaveValue('2025-08-14')
  await expect(panel.getByLabel('结束日期')).toHaveValue('')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press(' ')
  await expect(panel.getByLabel('结束日期')).toHaveValue('2025-08-15')
  await expect(panel.getByRole('button', { name: '应用日期', exact: true })).toBeEnabled()
})

for (const [language, first, trigger] of [['zh-CN', '星期一', '自定义日期'], ['en', 'Sunday', 'Custom dates']] as const) {
  test(`周起点跟语言走 ${language}：${first} 排第一`, async ({ page }) => {
    await prepare(page, language)
    await page.goto('/portal/logs?scope=user&timezone=UTC')
    await page.getByRole('button', { name: trigger, exact: true }).click()
    const panel = page.getByRole('dialog', { name: trigger })
    await settled(panel)
    await expect(panel.locator('th').first()).toHaveAttribute('abbr', first)
    await expect(panel.locator('th')).toHaveCount(7)
  })
}

test('管理端日志的自定义时间：点开才见输入，Esc 退回原来的区间，应用才生效并收起', async ({ page }) => {
  await prepare(page)
  await page.goto('/admin/logs')
  const range = page.getByRole('region', { name: '时间窗' })
  const trigger = range.getByRole('button', { name: '自定义时间', exact: true })
  const panel = page.getByRole('dialog', { name: '自定义时间' })
  await expect(page.locator('#logs-from')).toHaveCount(0)
  await trigger.click()
  await settled(panel)
  await page.locator('#logs-from').fill('2026-09-10T08:00')
  await page.locator('#logs-to').fill('2026-09-11T08:00')
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(range.getByRole('button', { name: '自定义时间', exact: true })).toBeFocused()
  await expect(page).not.toHaveURL(/from=/)
  await trigger.click()
  await expect(page.locator('#logs-from')).toHaveValue('')
  await page.locator('#logs-from').fill('2026-09-10T08:00')
  await page.locator('#logs-to').fill('2026-09-11T08:00')
  await panel.getByRole('button', { name: '应用区间', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(page).toHaveURL(/from=/)
  await expect(range.locator('button[aria-haspopup=dialog]')).toContainText('2026-09-10 08:00')
  // 月历与精确时间输入双向联动：点月历自动填入起止时间
  await range.locator('button[aria-haspopup=dialog]').click()
  await settled(panel)
  await panel.locator('[data-date="2026-09-08"]').click()
  await expect(page.locator('#logs-from')).toHaveValue('2026-09-08T00:00')
  await expect(page.locator('#logs-to')).toHaveValue('')
  await panel.locator('[data-date="2026-09-10"]').click()
  await expect(page.locator('#logs-to')).toHaveValue('2026-09-10T23:59')
})

test('分析页的起止日期是弹出框字段：确定只写进草稿，不会把外层高级筛选表单一起提交', async ({ page }) => {
  await prepare(page)
  await page.goto('/admin/quality')
  await page.getByText('高级筛选与比较', { exact: true }).click()
  // 草稿里先改一项别的：外层表单若被误提交，这一项会被连带应用到地址里
  await page.getByLabel('时间粒度').selectOption('hour')
  const field = page.getByRole('button', { name: /^起止日期/ })
  await expect(field).toContainText('选择起止日期')
  await expect(page.locator('input[type=date]')).toHaveCount(0)
  await field.click()
  const panel = page.getByRole('dialog', { name: '起止日期' })
  await settled(panel)
  await panel.locator('[data-date="2026-09-03"]').click()
  await panel.locator('[data-date="2026-09-09"]').click()
  await panel.getByRole('button', { name: '确定', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(field).toContainText('2026-09-03 — 2026-09-09')
  await expect(field).toBeFocused()
  // 浮层里表单的 submit 没有冒泡到外层表单：粒度没被连带应用，地址没变，也没有报错
  await page.waitForTimeout(300)
  expect(page.url()).not.toMatch(/granularity|start_date/)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.getByRole('button', { name: '应用分析条件' }).click()
  await expect(page).toHaveURL(/granularity=hour/)
  await expect(page).toHaveURL(/start_date=2026-09-03&end_date=2026-09-09/)
  // 应用后抽屉收起，生效的日期显示成入口旁的标签
  await expect(appliedConditions(page)).toContainText('2026-09-03 — 2026-09-09')
  // 重新打开有「清空」：清掉后两端都空，只写进草稿，仍要应用才生效
  await openAdvanced(page)
  await field.click()
  await panel.getByRole('button', { name: '清空', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(field).toContainText('选择起止日期')
  await expect(page).toHaveURL(/start_date=2026-09-03/)
  await page.getByRole('button', { name: '应用分析条件' }).click()
  await expect(page).not.toHaveURL(/start_date/)
})

test('审计日志的自定义时间复用统一时间窗弹出框：页面无裸日期输入，Esc 丢弃草稿，应用与清空生效', async ({ page }) => {
  await prepare(page)
  await page.goto('/admin/audit')
  const range = page.getByRole('region', { name: '时间窗' })
  const trigger = range.getByRole('button', { name: '自定义时间', exact: true })
  const panel = page.getByRole('dialog', { name: '自定义时间' })
  await expect(page.locator('#au-from')).toHaveCount(0)
  await expect(page.locator('input[type="datetime-local"]')).toHaveCount(0)
  await trigger.click()
  await settled(panel)
  await page.locator('#au-from').fill('2026-09-10T08:00')
  await page.locator('#au-to').fill('2026-09-11T08:00')
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(page).not.toHaveURL(/from=/)
  await trigger.click()
  await expect(page.locator('#au-from')).toHaveValue('')
  await page.locator('#au-from').fill('2026-09-10T08:00')
  await page.locator('#au-to').fill('2026-09-11T08:00')
  await panel.getByRole('button', { name: '应用区间', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(page).toHaveURL(/from=/)
  const activeTrigger = range.locator('button[aria-haspopup=dialog]')
  await expect(activeTrigger).toContainText('2026-09-10 08:00')
  await activeTrigger.click()
  await settled(panel)
  await panel.getByRole('button', { name: '清空', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(page).not.toHaveURL(/from=/)
  await expect(range.getByRole('button', { name: '自定义时间', exact: true })).toBeVisible()
})

test('用量分析页头提供统一自定义日期弹出框，应用后与高级筛选标签同步且可一键清空', async ({ page }) => {
  await prepare(page)
  await page.goto('/admin/stats')
  const trigger = page.getByRole('button', { name: '自定义日期', exact: true })
  await trigger.click()
  const panel = page.getByRole('dialog', { name: '自定义日期' })
  await settled(panel)
  await panel.getByLabel('开始日期').fill('2026-09-03')
  await panel.getByLabel('结束日期').fill('2026-09-09')
  await panel.getByRole('button', { name: '应用日期', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(page).toHaveURL(/start_date=2026-09-03&end_date=2026-09-09/)
  await expect(appliedConditions(page)).toContainText('2026-09-03 — 2026-09-09')
  const activeTrigger = page.locator('[data-slot="date-filter-bar"]').getByRole('button', { name: '2026-09-03 — 2026-09-09', exact: true })
  await activeTrigger.click()
  await settled(panel)
  await panel.getByRole('button', { name: '清空', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(page).not.toHaveURL(/start_date=/)
  await expect(page.getByRole('button', { name: '自定义日期', exact: true })).toBeVisible()
})

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

const periods = [
  ['/admin', '/admin/stats/overview'],
  ['/portal', '/api/me/stats/breakdown'],
  ['/admin/stats', '/admin/stats/trend'],
] as const

async function preparePeriods(page: Page) {
  await prepare(page)
  const queries: URL[] = []
  await page.route('**/api/me/keys?*', route => route.fulfill({ json: { total: 1, data: [{ requests: 1 }] } }))
  await page.route('**/admin/stats/inventory', route => route.fulfill({ json: {
    users: { total: 2, active: 2, new_today: 0, new_7d: 0 }, api_keys: { total: 1, active: 1, used_7d: 1 },
    channels: { total: 1, healthy: 1, no_key: 0, auto_disabled: 0 }, models: { total: 1, priced: 1 },
  } }))
  await page.route(url => periods.some(([, endpoint]) => url.pathname === endpoint), route => {
    const url = new URL(route.request().url())
    queries.push(url)
    const params = url.searchParams, today = NOW.toISOString().slice(0, 10)
    const end = params.get('end_date') ?? today
    const start = params.get('start_date') ?? new Date(Date.parse(end) - (Number(params.get('days')) - 1) * 86400_000).toISOString().slice(0, 10)
    const days = (Date.parse(end) - Date.parse(start)) / 86400_000 + 1
    const calendar = { start_date: start, end_date: end, today, timezone: 'UTC' }
    const requests = days === 30 ? (end === today ? 36000 : 12000) : (end === today ? 8400 : 4200)
    const total = { requests, tokens: requests * 2, prompt_tokens: requests, completion_tokens: requests, amount_micro: requests * 1000, discount_micro: 0, cached_tokens: 0, errors: 2, error_rate_bp: 1 }
    const window = { ...calendar, start_at: `${start} 00:00:00`, end_at: `${end} 23:59:59` }
    const data = [{ ...total, day: start, model: 'model-a', bucket: start }]
    const json = url.pathname === '/admin/stats/overview' ? { days, calendar, today: total, yesterday: total, window: total }
      : url.pathname === '/api/me/stats/breakdown' ? { days, window, total, data, scope: params.get('scope'), live: null }
        : { days, window, total, data, scope: {}, previous: {}, granularity: 'day' }
    return route.fulfill({ json })
  })
  return queries
}

test('运营自定义日期下钻：带上原来的近 30 天，分析仍按 4 天取数，清空恢复 30 天', async ({ page }) => {
  const queries = await preparePeriods(page)
  await page.goto('/admin?days=30&start_date=2026-09-10&end_date=2026-09-13')
  const links = page.locator('main a[href^="/admin/stats?"]')
  await expect(page.getByRole('region', { name: '经营概览' }).getByRole('link')).toHaveCount(4)
  for (const href of await links.evaluateAll(nodes => nodes.map(node => (node as HTMLAnchorElement).href))) {
    const params = new URL(href).searchParams
    expect([params.get('days'), params.get('start_date'), params.get('end_date')]).toEqual(['30', '2026-09-10', '2026-09-13'])
  }
  queries.length = 0
  await page.getByRole('link', { name: '详细分析', exact: true }).click()
  await expect(page).toHaveURL(/\/admin\/stats\?days=30&start_date=2026-09-10/)
  await expect.poll(() => queries.some(q => q.pathname === '/admin/stats/trend' && q.searchParams.get('days') === '4')).toBe(true)
  await page.locator('[data-slot=date-filter-bar]').getByRole('button', { name: '2026-09-10 — 2026-09-13' }).click()
  await page.getByRole('dialog').getByRole('button', { name: '清空', exact: true }).click()
  await expect(page.getByRole('button', { name: '近 30 天', exact: true })).toHaveAttribute('aria-pressed', 'true')
})

for (const [path, endpoint] of periods) for (const width of [390, 1280]) {
  test(`页头日期 ${path} ${width}px：刷新后清空自定义恢复近 30 天，直接打开无预设的日期回近 7 天`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    const queries = await preparePeriods(page)
    const bar = page.locator('[data-slot="date-filter-bar"]')
    const preset = (days: number) => bar.getByRole('button', { name: `近 ${days} 天`, exact: true })
    const selected = bar.getByRole('button', { name: '2026-09-10 — 2026-09-13', exact: true })
    const panel = page.getByRole('dialog', { name: '自定义日期' })
    const clear = async (days: number) => {
      await selected.click()
      await panel.getByRole('button', { name: '清空', exact: true }).click()
      await expect(preset(days)).toHaveAttribute('aria-pressed', 'true')
      await expect(page).toHaveURL(url => !url.searchParams.has('start_date') && !url.searchParams.has('end_date') && Number(url.searchParams.get('days') ?? 7) === days)
      await expect.poll(() => queries.some(q => q.pathname === endpoint && !q.searchParams.has('start_date') && q.searchParams.get('days') === String(days))).toBe(true)
    }
    await page.goto(path)
    await preset(30).click()
    await expect(preset(30)).toHaveAttribute('aria-pressed', 'true')
    await bar.getByRole('button', { name: '自定义日期', exact: true }).click()
    await panel.getByLabel('开始日期').fill('2026-09-10')
    await panel.getByLabel('结束日期').fill('2026-09-13')
    await panel.getByRole('button', { name: '应用日期', exact: true }).click()
    await expect(selected).toBeVisible()
    await expect(preset(30)).toHaveAttribute('aria-pressed', 'false')
    await expect(page).toHaveURL(/start_date=2026-09-10&end_date=2026-09-13/)
    await expect.poll(() => queries.some(q => q.pathname === endpoint && q.searchParams.get('start_date') === '2026-09-10' && q.searchParams.get('end_date') === '2026-09-13' && q.searchParams.get('days') === '4')).toBe(true)
    queries.length = 0
    await page.reload()
    await clear(30)
    queries.length = 0
    await page.goto(`${path}?${path === '/admin/stats' ? 'days=4&' : ''}start_date=2026-09-10&end_date=2026-09-13`)
    await clear(7)
  })
}

for (const width of [320, 390]) {
  test(`运营页头 ${width}px：Tab 顺着刷新、分析、时段和日期向下移动，方向键只移动焦点`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await preparePeriods(page)
    await page.goto('/admin')
    const header = page.locator('[data-slot="dashboard-header"]')
    const button = (name: string) => header.getByRole('button', { name, exact: true })
    const analysis = header.getByRole('link', { name: '详细分析', exact: true })
    await expect(analysis).toHaveAttribute('href', /days=7/)
    await button('刷新').focus()
    let top = (await button('刷新').boundingBox())!.y
    for (const control of [analysis, button('近 7 天'), button('概览口径'), button('自定义日期')]) {
      await page.keyboard.press('Tab')
      await expect(control).toBeFocused()
      const y = (await control.boundingBox())!.y
      expect(y).toBeGreaterThanOrEqual(top - 3)
      top = y
    }
    await button('近 7 天').press('ArrowRight')
    await expect(button('近 30 天')).toBeFocused()
    await expect(button('近 7 天')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Enter')
    await expect(button('近 30 天')).toHaveAttribute('aria-pressed', 'true')
    await expect(button('近 30 天')).toBeFocused()
  })
}

for (const [path, endpoint] of periods.slice(0, 2)) {
  test(`时段切换 ${path}：本期失败不展示旧值，上期失败只重试对照`, async ({ page }) => {
    await preparePeriods(page)
    await page.goto(path)
    const summary = page.getByRole('region', { name: path === '/admin' ? '经营概览' : '用量概览', exact: true })
    await expect(summary).toContainText('▲ 100%')
    let current = 0, previous = 0
    await page.route(url => url.pathname === endpoint, route => {
      const isPrevious = new URL(route.request().url()).searchParams.has('start_date')
      if ((isPrevious ? ++previous : ++current) === 1) return route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
      return route.fallback()
    })
    await page.getByRole('button', { name: '近 30 天', exact: true }).click()
    const retry = page.getByRole('alert').getByRole('button', { name: '重试', exact: true })
    await expect(retry).toBeVisible()
    await expect(summary).not.toContainText(/8,400|36,000|▲|▼/)
    expect(previous).toBe(0)
    await retry.click()
    await expect(summary.getByTitle('36,000', { exact: true })).toBeVisible()
    await expect(page.getByRole('alert')).toContainText('较前 30 天')
    await expect(summary).not.toContainText(/▲|▼/)
    await retry.click()
    await expect(summary).toContainText('▲ 200%')
    expect([current, previous]).toEqual([2, 2])
  })

  test(`时段切换 ${path}：主汇总、上期、小趋势分批返回不混用，同窗刷新保留明细`, async ({ page }) => {
    await preparePeriods(page)
    await page.goto(path)
    const admin = path === '/admin'
    const summary = page.getByRole('region', { name: admin ? '经营概览' : '用量概览', exact: true })
    const busy = admin ? summary.locator('[aria-busy]') : summary
    const details = page.getByRole('link', { name: admin ? '详细分析' : '调用明细', exact: true })
    const sparks = summary.locator('[data-slot=sparkline]')
    await expect(summary.getByTitle('8,400', { exact: true })).toBeVisible()
    await expect(summary).toContainText('▲ 100%')
    await expect(sparks.first()).toBeAttached()
    const current = gate(), previous = gate(), chart = gate(), refresh = gate()
    const prevDates: string[] = []
    let fetches = 0
    await page.route(url => url.pathname === endpoint, async route => {
      const params = new URL(route.request().url()).searchParams
      if (params.has('start_date')) {
        prevDates.push(`${params.get('start_date')} — ${params.get('end_date')}`)
        await previous.ready
      } else {
        fetches++
        await (fetches === 1 ? current : refresh).ready
      }
      return route.fallback()
    })
    if (admin) await page.route('**/admin/stats/trend?*', async route => { await chart.ready; return route.fallback() })
    try {
      await page.getByRole('button', { name: '近 30 天', exact: true }).click()
      await expect(page.getByText('正在更新到近 30 天…', { exact: true })).toBeVisible()
      await expect(busy).toHaveAttribute('aria-busy', 'true')
      await expect(details).toHaveAttribute('aria-disabled', 'true')
      await expect(summary).not.toContainText(/8,400|36,000|▲|▼/)
      await expect(summary.locator('a[href^="/admin/stats"], a[href^="/portal/logs"], a[href="#portal-models"]')).toHaveCount(0)
      await expect(sparks).toHaveCount(0)
      expect(prevDates).toEqual([])
      current.release()
      await expect(summary.getByTitle('36,000', { exact: true })).toBeVisible()
      await expect.poll(() => prevDates).toEqual(['2026-07-18 — 2026-08-16'])
      await expect(summary).not.toContainText(/▲|▼/)
      await expect(details).toHaveAttribute('href', admin ? /days=30/ : /start_date=2026-08-17&end_date=2026-09-15/)
      if (admin) {
        await expect(sparks).toHaveCount(0)
        await expect(page.getByRole('region', { name: '费用与调用质量' }).locator('a[href]')).toHaveCount(0)
      }
      chart.release()
      await expect(sparks.first()).toBeAttached()
      previous.release()
      await expect(summary).toContainText('▲ 200%')
      await page.getByRole('button', { name: '刷新', exact: true }).click()
      await expect.poll(() => fetches).toBe(2)
      await expect(busy).toHaveAttribute('aria-busy', 'false')
      await expect(summary.getByTitle('36,000', { exact: true })).toBeVisible()
      await expect(details).toBeEnabled()
    } finally {
      current.release(); previous.release(); chart.release(); refresh.release()
    }
  })
}

test('筛选里的日期输入只出现在弹出框的内容里，页面上不再直接铺日期输入', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url))
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.tsx')) files.push(path)
    }
  }
  walk(root)
  const hits = files.filter((file) => /type=["'](date|datetime-local|time|month|week)["']/.test(readFileSync(file, 'utf8'))).map((file) => relative(root, file).replaceAll('\\', '/')).sort()
  // 所有筛选类日期 / 时间输入统一收口在 components/ui/date-range.tsx 的 Popover 内
  expect(hits).toEqual([
    'components/ui/date-range.tsx',
    // 表单里的单个到期时间 / 日期（点输入框本身弹原生选择器），不是筛选里的“自定义日期”
    'features/codes/GenerateDrawer.tsx',
    'features/portal-keys/KeyLimitsFields.tsx',
    'features/users/BalanceSection.tsx',
  ])
})
