import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

function report(count = 40) {
  const data = Array.from({ length: count }, (_, i) => ({
    day: '2026-09-26', model: `model-${String(i + 1).padStart(2, '0')}`, requests: count - i,
    prompt_tokens: (count - i) * 1000, cached_tokens: (count - i) * 200, completion_tokens: (count - i) * 500,
    cache_write_tokens: null, reasoning_tokens: (count - i) * 50, amount_micro: (count - i) * 50000,
    discount_micro: 0, errors: 0,
  }))
  const sum = (field: 'prompt_tokens' | 'cached_tokens' | 'completion_tokens' | 'reasoning_tokens' | 'requests' | 'amount_micro') => data.reduce((n, row) => n + row[field], 0)
  return { data, days: 7, scope: 'key', live: null, total: {
    prompt_tokens: sum('prompt_tokens'), cached_tokens: sum('cached_tokens'), completion_tokens: sum('completion_tokens'), reasoning_tokens: sum('reasoning_tokens'),
    tokens: sum('prompt_tokens') + sum('completion_tokens'), requests: sum('requests'), amount_micro: sum('amount_micro'), discount_micro: 0,
    cache_hit_bp: 2000, cache_write_tokens: null, avg_rpm_micro: 1, avg_tpm_micro: 1,
  } }
}

/// 密钥页是门户里唯一的固定首列宽表，横向浏览的用例用它
const KEY_PAGE = 10
const keyRow = (id: number) => ({
  id, name: `key-${String(id).padStart(2, '0')}-production-service`, key_prefix: `sk-okapi-${id}`, copy_status: 'available', status: 1,
  used_micro: 12300, amount_micro: 12300, requests: 20, rpm_limit: null, created_at: '2026-10-06T00:00:00Z', group_override: null, ip_allowlist: null,
})

async function prepare(page: Page) {
  const requests: URL[] = []
  await page.addInitScript(() => { localStorage.setItem('okapi.key', 'table-fixture'); localStorage.setItem('okapi.lang', 'zh-CN') })
  await page.route('**/*', (route) => {
    const request = route.request(), url = new URL(request.url())
    if (request.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()
    expect(request.method()).toBe('GET')
    requests.push(url)
    const offset = Number(url.searchParams.get('offset') ?? 0)
    const limit = Number(url.searchParams.get('limit') ?? 10)
    const json = url.pathname === '/api/me' ? { user_id: 1, key_id: 1, role: 100, permissions: ['*'], balance_micro: 180000000, group: 'default' }
      : url.pathname === '/api/notice' ? { notice: null }
        : url.pathname === '/api/me/keys' ? { total: 40, data: Array.from({ length: Math.max(0, Math.min(limit, 40 - offset)) }, (_, i) => keyRow(offset + i + 1)) }
          : url.pathname === '/api/me/stats/breakdown' ? report()
            : url.pathname === '/admin/groups' ? { total: 40, data: Array.from({ length: Math.max(0, Math.min(limit, 40 - offset)) }, (_, i) => ({ group_code: `group-${String(offset + i + 1).padStart(2, '0')}`, group_ratio: '1.5', description: 'Production group', user_count: 12, channel_count: 20, pools: ['default'], is_default: false, self_select: false })) }
              : { data: [] }
    return route.fulfill({ json })
  })
  return requests
}

for (const width of [768, 1024]) {
  test(`密钥宽表固定首列 ${width}px：翻列前后保留重叠内容，不跳过被固定列遮住的数据`, async ({ page }) => {
    await prepare(page)
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/portal/keys')
    const table = page.getByRole('table', { name: '密钥', exact: true })
    await expect(table.locator('tbody tr')).toHaveCount(KEY_PAGE)
    const viewport = table.locator('..')
    await viewport.evaluate((element) => element.scrollIntoView({ block: 'center' }))
    const forward = page.getByRole('group', { name: '表格横向浏览' }).getByRole('button', { name: '查看右侧列' })
    const before = await table.evaluate((element) => {
      const viewport = element.parentElement!
      const pinnedWidth = element.querySelector('th')!.getBoundingClientRect().width
      return { left: viewport.scrollLeft, visible: viewport.clientWidth - pinnedWidth }
    })
    const box = (await forward.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(before.left)
    const moved = await viewport.evaluate((element) => element.scrollLeft) - before.left
    expect(moved).toBeLessThan(before.visible)
  })
}

test('密钥宽表 768px：键盘翻到最右侧后焦点从滚动区进入行内，按钮不会被遮挡', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 768, height: 844 })
  await page.goto('/portal/keys')
  const viewport = page.getByRole('region', { name: '密钥滚动区域' })
  const row = viewport.locator('tbody tr').first()
  const forward = page.getByRole('group', { name: '表格横向浏览' }).getByRole('button', { name: '查看右侧列' })
  await expect(row).toBeVisible()
  await viewport.evaluate((el) => { el.scrollLeft = el.scrollWidth - el.clientWidth - 20 })
  await forward.press('Enter')
  await expect(forward).toBeDisabled()
  await expect(viewport).toBeFocused()

  // 视口相交比例不计固定首列的遮挡，还要检查实际边界。
  const pinned = row.getByRole('cell').first()
  await expect(pinned).toBeInViewport({ ratio: 1 })
  const first = (await pinned.boundingBox())!
  const expectUncovered = async (target: Locator) => {
    await expect(target).toBeInViewport({ ratio: 1 })
    await expect.poll(async () => (await target.boundingBox())!.x).toBeGreaterThanOrEqual(first.x + first.width - 1)
  }
  await expectUncovered(row.locator('[data-slot=key-usage-sparkline]'))
  await page.keyboard.press('Tab')
  await expect(pinned.getByRole('button')).toBeFocused()
  await page.keyboard.press('Tab')
  const copy = row.getByRole('cell').nth(2).getByRole('button')
  await expect(copy).toBeFocused()
  await expectUncovered(copy)
  await row.getByRole('button', { name: '编辑', exact: true }).focus()
  await expectUncovered(row.getByRole('group', { name: '操作' }))
})

test('横向浏览按钮：键盘聚焦和回退不改变表格原有滚动位置，回到最左侧可继续向右', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 768, height: 844 })
  await page.goto('/portal/keys')
  const table = page.getByRole('table', { name: '密钥', exact: true })
  await expect(table.locator('tbody tr')).toHaveCount(KEY_PAGE)
  const viewport = table.locator('..')
  await viewport.evaluate((element) => {
    element.scrollIntoView({ block: 'center' })
    element.scrollLeft = 180
    element.scrollTop = 240
  })
  const controls = page.getByRole('group', { name: '表格横向浏览' })
  const back = controls.getByRole('button', { name: '查看左侧列' })
  const forward = controls.getByRole('button', { name: '查看右侧列' })
  await expect(back).toBeEnabled()
  const position = await viewport.evaluate((element) => ({ left: element.scrollLeft, top: element.scrollTop, page: scrollY }))
  const expectPosition = async () => {
    const current = await viewport.evaluate((element) => ({ left: element.scrollLeft, top: element.scrollTop, page: scrollY }))
    for (const key of ['left', 'top', 'page'] as const) expect(Math.abs(current[key] - position[key])).toBeLessThanOrEqual(1)
  }
  await forward.focus()
  await expect(forward).toBeFocused()
  await expectPosition()
  await forward.press('Shift+Tab')
  await expect(back).toBeFocused()
  await expectPosition()
  await back.press('Enter')
  await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeLessThan(position.left)
  expect(Math.abs(await viewport.evaluate((element) => element.scrollTop) - position.top)).toBeLessThanOrEqual(1)
  await viewport.evaluate((element) => { element.scrollLeft = 0 })
  await expect(back).toBeDisabled()
  await forward.focus()
  await forward.press('Enter')
  await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
})

{
  test('密钥宽表窄屏：左右按钮与键盘可用，首列和表头固定，变宽后收起提示', async ({ page }) => {
    const requests = await prepare(page)
    await page.setViewportSize({ width: 768, height: 844 })
    await page.goto('/portal/keys')
    const table = page.getByRole('table', { name: '密钥', exact: true })
    await expect(table.locator('tbody tr')).toHaveCount(KEY_PAGE)
    const viewport = table.locator('..')
    await viewport.evaluate((element) => element.scrollIntoView({ block: 'center' }))
    const controls = page.getByRole('group', { name: '表格横向浏览' })
    const back = controls.getByRole('button', { name: '查看左侧列' })
    const forward = controls.getByRole('button', { name: '查看右侧列' })
    await expect(back).toBeDisabled()
    await expect(forward).toBeEnabled()
    const before = requests.length
    const pageTop = await page.evaluate(() => scrollY)
    // 保留真实指针点击覆盖；控件已独立于滚动区域，也可正常程序聚焦。
    const clickControl = async (control: Locator) => {
      const box = (await control.boundingBox())!
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    }
    await clickControl(forward)
    await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
    await expect(back).toBeEnabled()
    const containerBox = (await viewport.boundingBox())!
    const controlsBox = (await controls.boundingBox())!
    const nameBox = (await table.locator('tbody tr').first().locator('td').first().boundingBox())!
    expect(Math.abs(controlsBox.x - containerBox.x - 1)).toBeLessThan(2)
    expect(Math.abs(nameBox.x - containerBox.x - 1)).toBeLessThan(2)
    expect(await page.evaluate(() => scrollY)).toBe(pageTop)
    expect(requests.length).toBe(before)
    await clickControl(back)
    await expect(back).toBeDisabled()
    await viewport.focus()
    await viewport.press('ArrowRight')
    await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
    await viewport.evaluate((element) => { element.scrollLeft = element.scrollWidth; element.scrollTop = 280 })
    await expect(forward).toBeDisabled()
    const headerBox = (await table.locator('thead th').first().boundingBox())!
    const pinnedBox = (await controls.boundingBox())!
    expect(Math.abs(headerBox.y - pinnedBox.y - pinnedBox.height)).toBeLessThan(2)
    expect(Math.abs(pinnedBox.x - containerBox.x - 1)).toBeLessThan(2)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: `test-results/table-keys-mobile.png`, fullPage: true, animations: 'disabled' })
    await page.setViewportSize({ width: 1800, height: 1000 })
    await expect(controls).toHaveCount(0)
    await viewport.evaluate((element) => { element.scrollTop = 280 })
    await expect(table.locator('thead th').first()).toBeInViewport({ ratio: 1 })
  })
}

test('价格分组宽表：滚动列不影响翻页，换页复位纵向而保留横向位置', async ({ page }) => {
  const requests = await prepare(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/admin/groups')
  const table = page.getByRole('table'), viewport = table.locator('..')
  await expect(table.locator('tbody tr')).toHaveCount(10)
  await page.getByRole('group', { name: '表格横向浏览' }).getByRole('button', { name: '查看右侧列' }).click()
  await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
  await viewport.evaluate((element) => { element.scrollTop = 240 })
  const left = await viewport.evaluate((element) => element.scrollLeft)
  await page.getByRole('navigation', { name: '分页' }).getByRole('button', { name: '下一页' }).click()
  await expect(table.locator('tbody tr').first()).toContainText('group-11')
  expect(await viewport.evaluate((element) => element.scrollTop)).toBe(0)
  expect(await viewport.evaluate((element) => element.scrollLeft)).toBe(left)
  expect(requests.filter((url) => url.pathname === '/admin/groups').map((url) => url.search)).toEqual(['?limit=10&offset=0', '?limit=10&offset=10'])
  await expect(page.getByRole('navigation', { name: '分页' })).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1)).toBe(true)
})

for (const { width, language } of [
  { width: 1024, language: 'zh-CN' }, { width: 1920, language: 'zh-CN' },
  { width: 1440, language: 'en' }, { width: 390, language: 'zh-CN' },
]) {
  test(`价格分组列对齐 ${width}px ${language}：倍率、用户数、渠道数与限流沿表头右侧对齐`, async ({ page }) => {
    await prepare(page)
    await page.addInitScript((language) => {
      localStorage.setItem('okapi.lang', language)
      localStorage.setItem('okapi.theme', language === 'en' ? 'dark' : 'light')
    }, language)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width, height: 1000 })
    const data = [
      { group_code: 'default', group_ratio: '1', user_count: 0, channel_count: 1, rpm_limit: null, rph_limit: null },
      { group_code: 'free', group_ratio: '1.2', user_count: 20, channel_count: 0, rpm_limit: 60, rph_limit: 1000 },
      { group_code: 'vip', group_ratio: '0.85', user_count: 1, channel_count: 12, rpm_limit: null, rph_limit: 10000 },
    ].map((row) => ({ ...row, description: row.group_code, pools: ['default'], is_default: row.group_code === 'default', self_select: false }))
    await page.route('**/admin/groups?*', (route) => route.fulfill({ json: { total: data.length, data } }))
    await page.goto('/admin/groups')
    const table = page.getByRole('table', { name: language === 'en' ? 'Price groups' : '价格分组', exact: true })
    await expect(table.locator('tbody tr')).toHaveCount(3)
    const rightEdge = (cell: Locator) => cell.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      return range.getBoundingClientRect().right
    })
    for (const column of [1, 3, 5, 6]) {
      const header = table.locator('th').nth(column)
      await expect(header).toHaveCSS('text-align', 'right')
      for (const row of await table.locator('tbody tr').all()) {
        const cell = row.locator('td').nth(column)
        await expect(cell).toHaveCSS('text-align', 'right')
        // 检查实际文字边缘，而不仅是单元格边框；覆盖数字、空池徽标和无上限破折号。
        expect(Math.abs(await rightEdge(header) - await rightEdge(cell))).toBeLessThanOrEqual(1)
      }
    }
    const first = table.locator('tbody tr').first()
    await expect(first.locator('td').nth(6)).toHaveText('—')
    await expect(table.locator('tbody tr').nth(1).locator('td').nth(5)).toHaveText(language === 'en' ? 'Empty' : '空池')
    const actions = table.locator('th').last()
    for (const row of await table.locator('tbody tr').all()) {
      const group = (await row.locator('[data-slot="action-group"]').boundingBox())!
      expect(Math.abs(await rightEdge(actions) - group.x - group.width)).toBeLessThanOrEqual(1)
    }
    if (width === 390) await table.locator('..').evaluate((element) => { element.scrollLeft = element.scrollWidth })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: `test-results/group-columns-${width}-${language}.png`, fullPage: true, animations: 'disabled' })
  })
}

test('无输入 Token 时模型排行不显示虚假缓存命中率，也不出现多余的横向浏览控件', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 1800, height: 1000 })
  await page.route('**/api/me/stats/breakdown?*', (route) => {
    const data = report(1)
    Object.assign(data.data[0], { prompt_tokens: 0, cached_tokens: 0, amount_micro: 0 })
    Object.assign(data.total, { prompt_tokens: 0, cached_tokens: 0, amount_micro: 0, cache_hit_bp: 0 })
    return route.fulfill({ json: data })
  })
  await page.goto('/portal')
  const ranking = page.getByRole('region', { name: '模型消费排行', exact: true })
  await expect(ranking.getByRole('listitem')).toHaveCount(1)
  await expect(ranking.getByRole('listitem').first()).toContainText('1 次')
  await expect(ranking).not.toContainText('缓存')
  await expect(ranking.getByRole('listitem').first()).toContainText('—')
  await expect(page.getByRole('group', { name: '表格横向浏览' })).toHaveCount(0)
})

for (const { width, language, unpriced } of [
  { width: 1024, language: 'zh-CN', unpriced: 0 },
  { width: 1440, language: 'zh-CN', unpriced: 0 },
  { width: 1920, language: 'zh-CN', unpriced: 0 },
  { width: 1024, language: 'zh-CN', unpriced: 2 },
  { width: 1440, language: 'en', unpriced: 2 },
  { width: 390, language: 'zh-CN', unpriced: 2 },
]) {
  test(`模型定价排版 ${width}px ${language} 未定价${unpriced}：搜索与条数居中，发布区独立，数字列对齐`, async ({ page }) => {
    await prepare(page)
    await page.addInitScript(({ language }) => {
      localStorage.setItem('okapi.lang', language)
      localStorage.setItem('okapi.theme', language === 'en' ? 'dark' : 'light')
    }, { language })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width, height: 1000 })
    const data = ['claude-sonnet-4-5', 'gemini-2.5-pro', 'gpt-4o', 'gpt-4o-audio-preview', 'gpt-4o-mini', 'gpt-6-astra'].map((model_name, i) => ({
      model_name, vendor: ['Anthropic', 'Google', 'OpenAI', 'OpenAI', 'OpenAI', 'OpenAI'][i],
      pricing_mode: i < unpriced ? null : 'ratio', model_ratio: i < unpriced ? null : '1.25', completion_ratio: i < unpriced ? null : '4',
      cache_ratio: '0.5', cache_write_ratio: '1.25', audio_ratio: '1', audio_completion_ratio: '1', image_ratio: '1',
    }))
    await page.route(/\/admin\/models(?:\?|$)/, (route) => route.fulfill({ json: { data, total: data.length, unpriced } }))
    await page.route('**/admin/channels', (route) => route.fulfill({ json: { data: [{ status: 1, models: data.map((row) => row.model_name) }] } }))
    await page.goto('/admin/pricing')
    const toolbar = page.locator('[data-slot="toolbar"]')
    const input = page.locator('#m-search')
    const count = toolbar.getByRole('status')
    const search = toolbar.getByRole('button', { name: language === 'en' ? 'Search' : '搜索', exact: true })
    const publish = toolbar.getByRole('button', { name: language === 'en' ? 'Publish pricing' : '发布定价', exact: true })
    const table = page.getByRole('table', { name: language === 'en' ? 'Model pricing' : '模型定价', exact: true })
    await expect(table.locator('tbody tr')).toHaveCount(6)
    await expect(count).toHaveText(language === 'en' ? '6 items' : '6 条')
    await expect(publish).toBeVisible()
    const inputBox = (await input.boundingBox())!, searchBox = (await search.boundingBox())!
    const countBox = (await count.boundingBox())!, publishBox = (await publish.boundingBox())!
    const centerY = (box: { y: number; height: number }) => box.y + box.height / 2
    expect(Math.abs(centerY(inputBox) - centerY(searchBox))).toBeLessThanOrEqual(1)
    expect(Math.abs(inputBox.height - publishBox.height)).toBeLessThanOrEqual(1)
    expect(inputBox.width).toBeLessThanOrEqual(400)
    expect(inputBox.width).toBeGreaterThanOrEqual(180)
    const controls = await toolbar.locator('input, button, [role="status"]').all()
    const boxes = await Promise.all(controls.map(async (control) => (await control.boundingBox())!))
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
      expect(overlapX > 1 && overlapY > 1, '工具栏控件不能相互遮挡').toBe(false)
    }
    if (width >= 1024) {
      expect(Math.abs(centerY(countBox) - centerY(searchBox))).toBeLessThanOrEqual(1)
      expect(Math.abs(centerY(publishBox) - centerY(searchBox))).toBeLessThanOrEqual(1)
      expect(countBox.x).toBeGreaterThanOrEqual(searchBox.x + searchBox.width)
      expect(publishBox.x).toBeGreaterThan(countBox.x + countBox.width)
      await expect(page.getByRole('navigation', { name: language === 'en' ? 'Pagination' : '分页' })).toBeInViewport({ ratio: 1 })
    }
    const first = table.locator('tbody tr').first()
    if (width >= 768) {
      for (const index of [2, 3]) {
        await expect(table.locator('th').nth(index)).toHaveCSS('text-align', 'right')
        await expect(first.locator('td').nth(index)).toHaveCSS('text-align', 'right')
      }
      for (const row of await table.locator('tbody tr').all()) expect(Math.abs((await row.boundingBox())!.height - 56)).toBeLessThanOrEqual(1)
    } else {
      await expect(first.locator('[data-slot=model-price]')).toBeInViewport({ ratio: 1 })
      await expect(first.locator('[data-slot=model-channels]')).toBeInViewport({ ratio: 1 })
      expect(await table.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: `test-results/pricing-layout-${width}-${language}-${unpriced}.png`, fullPage: true, animations: 'disabled' })
  })
}

// 尺寸契约：各列表共用字级、表头 / 行高、外框和底部分页，不依赖真实账号数据。
async function prepareListStyles(page: Page, count = 20) {
  await prepare(page)
  const rows = (factory: (id: number) => object) => ({ total: count, data: Array.from({ length: count }, (_, i) => factory(i + 1)) })
  const fixtures: Record<string, unknown> = {
    '/admin/groups': rows((id) => ({ group_code: `group-${id}`, group_ratio: '1.5', description: 'Production group', user_count: 12, channel_count: 20, pools: ['default'], is_default: false, self_select: false })),
    '/admin/roles': rows((id) => ({ id, role_code: `role-${id}`, display_name: `运营角色 ${id}`, permissions: ['channels.read'] })),
    '/admin/pools': rows((id) => ({ pool_code: `pool-${id}`, routing_strategy: 'priority_weighted', description: '标准渠道池', channel_count: 2, group_count: 1, key_count: 0, builtin: false })),
    '/admin/users': rows((id) => ({ id, username: `user-${id}`, email: `user${id}@example.test`, role: 1, admin_role_id: null, status: 1, balance_micro: 12000000, price_multiplier: '1' })),
    '/api/me/keys': rows((id) => ({ id, name: `应用密钥 ${id}`, key_prefix: `sk-fixture-${id}`, status: 1, used_micro: 12300, amount_micro: 12300, requests: 20, rpm_limit: null, group_override: null, ip_allowlist: null, created_at: '2026-09-26T12:00:00Z' })),
    '/api/teams': rows((id) => ({ team_id: id, name: `团队 ${id}`, role: 'owner', member_count: 2, balance_micro: 12000000, monthly_spend_limit_micro: null })),
    '/api/me/ledger': { ...rows((id) => ({ event_id: id, event_type: 'recharge', delta_micro: 2000000, balance_after_micro: 12000000, pool: 0, source: 'payment', tags: [], request_id: null, created_at: '2026-09-26T12:00:00Z' })), next_before: null },
  }
  await page.route('**/*', (route) => {
    const request = route.request(), json = fixtures[new URL(request.url()).pathname]
    if (request.isNavigationRequest() || json === undefined) return route.fallback()
    expect(request.method()).toBe('GET')
    return route.fulfill({ json })
  })
}

for (const width of [1440, 390]) {
  test(`管理与门户列表 ${width}px：字级、表头、行高、分页位置一致`, async ({ page }) => {
    await prepareListStyles(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width, height: 1000 })
    const footerBottoms: number[] = []
    for (const path of ['/admin/groups', '/admin/roles', '/admin/pools', '/admin/users', '/portal/keys', '/portal/teams', '/portal/ledger']) {
      await page.goto(path)
      const table = page.getByRole('table')
      await expect(table.locator('tbody tr')).toHaveCount(20)
      await expect(page.locator('[data-slot="page-header"] h1')).toHaveCSS('font-size', '20px')
      const summary = width < 768 && ['/admin/pools', '/admin/users', '/portal/keys', '/portal/ledger'].includes(path)
      if (!summary) await expect(table.locator('th').first()).toHaveCSS('font-size', '12px')
      await expect(table.locator('td').first()).toHaveCSS('font-size', '13px')
      await expect(table.locator('td').first()).toHaveCSS('line-height', '20px')
      await expect(page.locator('[data-slot="table-frame"]')).toHaveCSS('border-radius', '14px')
      const row = (await table.locator('tbody tr').first().boundingBox())!
      if (summary) {
        expect(row.height).toBeLessThan(220)
        expect(await table.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true)
        if (path === '/portal/ledger') {
          const first = table.locator('tbody tr').first()
          await expect(first.getByText('充值到账', { exact: true })).toBeInViewport({ ratio: 1 })
          await expect(first.getByText('+US$2.00', { exact: true })).toBeInViewport({ ratio: 1 })
          await expect(first.getByText(/变动后余额.*12\.00/)).toBeInViewport({ ratio: 1 })
        } else {
          const control = path === '/admin/pools' ? 'button[aria-label^="成员渠道"]' : path === '/admin/users' ? '[data-slot=user-quick-balance]' : '[aria-label="编辑"]'
          await expect(table.locator(control).first()).toBeInViewport({ ratio: 1 })
        }
      } else {
        const header = (await table.locator('thead tr').boundingBox())!
        expect(Math.abs(header.height - 40), path).toBeLessThanOrEqual(1)
        expect(Math.abs(row.height - 56), path).toBeLessThanOrEqual(1)
      }
      const viewport = table.locator('..')
      expect(await viewport.evaluate((element) => element.scrollHeight > element.clientHeight), path).toBe(true)
      const footer = page.getByRole('navigation', { name: '分页' })
      if (path !== '/portal/ledger') {
        await expect(footer).toBeInViewport({ ratio: 1 })
        const box = (await footer.boundingBox())!
        footerBottoms.push(box.y + box.height)
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path).toBe(true)
      expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1), path).toBe(true)
      await page.screenshot({ path: `test-results/style-${path.split('/').slice(1).join('-')}-${width}.png`, fullPage: true, animations: 'disabled' })
    }
    expect(Math.max(...footerBottoms) - Math.min(...footerBottoms)).toBeLessThanOrEqual(1)
  })
}

test('短列表、加载与空态使用同一剩余高度；长名称自动增高，小视口不裁切分页', async ({ page }) => {
  await prepareListStyles(page, 1)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/admin/roles')
  const frame = page.locator('[data-slot="table-frame"]')
  await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(1)
  expect((await frame.boundingBox())!.height).toBeGreaterThan(400)
  await page.route('**/admin/roles?*', (route) => route.fulfill({ json: { total: 0, data: [] } }))
  await page.reload()
  const empty = page.locator('[data-slot="empty-state"]')
  await expect(empty).toBeVisible()
  const emptyHeight = (await empty.boundingBox())!.height
  expect(emptyHeight).toBeGreaterThan(400)

  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/admin/roles?*', async (route) => {
    await gate
    await route.fulfill({ json: { total: 1, data: [{ id: 1, role_code: 'long-role', display_name: '长名称自动换行，不裁切重要文字。'.repeat(30), permissions: [] }] } })
  })
  await page.reload()
  const skeleton = page.locator('[data-slot="table-skeleton"]')
  await expect(skeleton).toBeVisible()
  expect(Math.abs((await skeleton.boundingBox())!.height - emptyHeight)).toBeLessThanOrEqual(1)
  release()
  await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(1)
  expect((await page.getByRole('table').locator('tbody tr').boundingBox())!.height).toBeGreaterThan(56)
  await page.setViewportSize({ width: 320, height: 568 })
  const footer = page.getByRole('navigation', { name: '分页' })
  await footer.scrollIntoViewIfNeeded()
  await expect(footer).toBeInViewport({ ratio: 1 })
  expect((await frame.boundingBox())!.height).toBeGreaterThanOrEqual(160)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('英文与深色主题沿用表格尺寸，窄屏下可完整访问操作和分页', async ({ page }) => {
  await prepareListStyles(page, 2)
  await page.addInitScript(() => {
    localStorage.setItem('okapi.lang', 'en')
    localStorage.setItem('okapi.theme', 'dark')
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/admin/roles')
  await expect(page.locator('html')).toHaveClass(/dark/)
  const table = page.getByRole('table')
  await expect(table.locator('tbody tr')).toHaveCount(2)
  await expect(table.locator('td').first()).toHaveCSS('font-size', '13px')
  await expect(table.locator('th').first()).toHaveCSS('height', '40px')
  const viewport = table.locator('..')
  await viewport.evaluate((element) => { element.scrollLeft = element.scrollWidth })
  await expect(table.locator('tbody tr').first().getByRole('button').last()).toBeInViewport({ ratio: 1 })
  await page.locator('[data-slot="pagination"]').scrollIntoViewIfNeeded()
  await expect(page.locator('[data-slot="pagination"]')).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: 'test-results/style-roles-dark-en.png', fullPage: true, animations: 'disabled' })
})

test('所有列表页同一副面孔：页头无图标方块、统计是朴素文字，筛选不套卡片，表头与表体同是纸白，分页没有外框', async ({ page }) => {
  await prepareListStyles(page, 12)
  await page.setViewportSize({ width: 1440, height: 1000 })
  for (const path of ['/admin/groups', '/admin/roles', '/admin/pools', '/admin/users', '/portal/keys', '/portal/teams']) {
    await page.goto(path)
    const header = page.locator('[data-slot="page-header"]')
    await expect(header, path).toBeVisible()
    await expect(page.getByRole('table').locator('tbody tr').first(), path).toBeVisible()
    // 页头：没有图标方块（以前是主色淡底的 h-9 w-9 方块）；统计若有，是标题后面的朴素文字而不是徽章
    await expect(header.locator('.bg-primary\\/10, .bg-primary-soft'), path).toHaveCount(0)
    await expect(header.locator('h1 ~ span [class*="rounded-full"]'), path).toHaveCount(0)
    // 表头与表体同色，不再给表头铺一条灰带；表头字重是 medium，不是 semibold。
    // 粘性表头会在表格上给 thead / th 再盖一层 bg-card，所以除了看实际生效的颜色，
    // 还要看 THead 自己的类——非粘性的表只靠它
    const look = await page.evaluate(() => {
      const frame = document.querySelector('[data-slot="table-frame"]') as HTMLElement
      const th = document.querySelector('table th') as HTMLElement
      const effective = (start: Element | null) => {
        for (let el = start; el; el = el.parentElement) {
          const color = getComputedStyle(el).backgroundColor
          if (color !== 'rgba(0, 0, 0, 0)') return color
        }
        return ''
      }
      return { header: effective(th), frame: getComputedStyle(frame).backgroundColor, weight: getComputedStyle(th).fontWeight }
    })
    expect(look.header, path).toBe(look.frame)
    expect(look.weight, path).toBe('500')
    await expect(page.locator('table thead').first(), path).toHaveClass(/bg-card/)
    // 筛选直接放在页面底色上，不再包卡片
    const toolbar = page.locator('[data-slot="toolbar"]')
    if ((await toolbar.count()) > 0) {
      await expect(toolbar.first(), path).toHaveCSS('border-top-width', '0px')
      await expect(toolbar.first(), path).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    }
    // 分页：没有外框，当前页是淡色胶囊而不是实心主色
    const pager = page.locator('[data-slot="pagination"]')
    if ((await pager.count()) > 0) {
      await expect(pager, path).toHaveCSS('border-top-width', '0px')
      const current = pager.locator('[aria-current="page"]')
      await expect(current, path).toHaveClass(/bg-muted/)
      await expect(current, path).not.toHaveClass(/bg-primary/)
    }
  }
})

test('纸质感色板：页底暖一点、卡片纸白（比页底亮），次级文字在两种底上都 ≥4.5:1', async ({ page }) => {
  await prepareListStyles(page, 1)
  await page.goto('/admin/roles')
  const palette = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    const rgb = (css: string) => {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = '#000'
      ctx.fillStyle = css.trim()
      ctx.fillRect(0, 0, 1, 1)
      const data = ctx.getImageData(0, 0, 1, 1).data
      return [data[0], data[1], data[2]]
    }
    const luminance = ([r, g, b]: number[]) => {
      const channel = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
    }
    const contrast = (a: number[], b: number[]) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
      return (hi + 0.05) / (lo + 0.05)
    }
    const root = getComputedStyle(document.documentElement)
    const token = (name: string) => rgb(root.getPropertyValue(name))
    const [bg, card, fg, muted] = [token('--bg'), token('--card'), token('--fg'), token('--muted-fg')]
    return {
      warm: bg[0] - bg[2],
      layer: luminance(card) - luminance(bg),
      mutedOnBg: contrast(muted, bg),
      mutedOnCard: contrast(muted, card),
      fgOnBg: contrast(fg, bg),
    }
  })
  // 暖：红通道比蓝通道高几级——看得出是纸而不是灰蓝，又不至于发黄
  expect(palette.warm).toBeGreaterThanOrEqual(3)
  expect(palette.warm).toBeLessThanOrEqual(14)
  // 纸白卡片比页底亮：层次靠明度差，不靠阴影和粗边
  expect(palette.layer).toBeGreaterThan(0.02)
  expect(palette.mutedOnBg).toBeGreaterThanOrEqual(4.5)
  expect(palette.mutedOnCard).toBeGreaterThanOrEqual(4.5)
  expect(palette.fgOnBg).toBeGreaterThanOrEqual(12)
})
