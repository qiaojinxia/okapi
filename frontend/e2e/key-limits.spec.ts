import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

async function prepare(page: Page, supported = true, quota = 10000000) {
  const writes: { method: string; body: Record<string, unknown> }[] = []
  await page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'key-limits-fixture')
    localStorage.setItem('okapi.login-mode', 'account')
    localStorage.setItem('okapi.lang', 'zh-CN')
  })
  await page.route('**/*', (route) => {
    const request = route.request(), path = new URL(request.url()).pathname
    if (request.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (request.method() !== 'GET') {
      writes.push({ method: request.method(), body: request.postDataJSON() })
      return route.fulfill({ json: { ok: true, key_id: 42, api_key: 'sk-fixture-created', copy_available: false } })
    }
    const responses: Record<string, unknown> = {
      '/api/me': { user_id: 7, key_id: 1, has_web_session: true, role: 1, permissions: [], balance_micro: 20000000, group: 'default' },
      '/api/notice': { notice: null },
      '/api/me/groups': { current: 'default', data: [{ code: 'default', ratio: '1', source: 'default' }, { code: 'vip', ratio: '0.8', source: 'assigned' }] },
      '/api/pricing': { groups: [{ code: 'default', is_default: true }, { code: 'vip' }], models: [{ model: 'model-a', display_name: 'Model A', groups: ['default'] }, { model: 'model-b', groups: ['vip'] }] },
      '/api/me/keys': { key_limits_supported: supported, total: 1, data: [{ id: 42, name: 'production', key_prefix: 'sk-fixture', copy_status: 'not_saved', status: 1,
        used_micro: 2000000, amount_micro: 100, requests: 3, quota_mode: 1, quota_micro: quota,
        expires_at: '2030-10-01T12:00:00Z', model_allowlist: ['model-a'], rpm_limit: null,
        created_at: '2026-09-28T00:00:00Z', group_override: null, ip_allowlist: null }] },
    }
    return route.fulfill({ json: responses[path] ?? { data: [] } })
  })
  await page.goto('/portal/keys')
  return writes
}

test('密钥限制：创建、模型建议、精确金额和本地过期时间', async ({ page }) => {
  const writes = await prepare(page)
  await page.getByRole('button', { name: '新建密钥', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '新建密钥' })
  await dialog.getByLabel('名称', { exact: true }).fill('ci')
  await expect(dialog.getByLabel('分组', { exact: true })).toBeVisible()
  await dialog.getByLabel('累计消费上限（USD）').fill('12.345678')
  await dialog.getByLabel('过期时间', { exact: true }).fill('2030-10-01T12:34:56')
  const models = dialog.getByLabel('允许访问的模型', { exact: true })
  await models.fill('model')
  await expect(page.getByRole('option').filter({ hasText: 'model-a' })).toBeVisible()
  await expect(page.getByRole('option').filter({ hasText: 'model-b' })).toHaveCount(0)
  await page.getByRole('option').filter({ hasText: 'model-a' }).click()
  await page.screenshot({ path: 'test-results/key-limits-editor.png', animations: 'disabled' })
  await dialog.getByRole('button', { name: '新建', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  const expectedDate = await page.evaluate(() => new Date('2030-10-01T12:34:56').toISOString())
  expect(writes[0]).toEqual({ method: 'POST', body: { name: 'ci', quota_micro: 12345678, expires_at: expectedDate, model_allowlist: ['model-a'] } })
})

test('密钥限制：编辑回显、权威消费、清空解除三项限制', async ({ page }) => {
  const writes = await prepare(page)
  const row = page.locator('tbody tr')
  await expect(row).toContainText('限定 1 个模型')
  await expect(row).toContainText('US$2.00')
  await expect(row).toContainText('剩余 US$8.00')
  await expect(row.locator('[data-slot=key-quick-quota]')).toHaveAttribute('title', /上限 US\$10.00/)
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '编辑密钥' })
  await expect(dialog.getByLabel('累计消费上限（USD）')).toHaveValue('10')
  await expect(dialog.locator('#key-expires')).not.toHaveValue('')
  await dialog.getByRole('button', { name: '永不过期', exact: true }).click()
  await dialog.getByLabel('累计消费上限（USD）').fill('')
  await dialog.getByLabel('允许访问的模型', { exact: true }).focus()
  await page.keyboard.press('Backspace')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].body).toEqual({ name: 'production', group_code: null, ip_allowlist: null, expires_at: null, quota_micro: null, model_allowlist: null })
})

for (const width of [320, 390]) test(`密钥快改 ${width}px：首屏看名称、可用额度和到期，修改仅提交额度`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 })
  const writes = await prepare(page)
  const row = page.locator('tbody tr').first()
  const amount = row.locator('[data-slot=key-quick-quota]')
  for (const target of [row.getByText('production'), row.locator('time'), amount, row.getByRole('button', { name: '编辑', exact: true })]) {
    await expect(target).toBeInViewport({ ratio: 1 })
  }
  await expect(amount).toContainText('剩余 US$8.00')
  await amount.click()
  const quota = page.locator('#key-quota')
  await expect(quota).toBeFocused()
  await quota.fill('10.00')
  await expect(page.getByRole('dialog').getByRole('button', { name: '保存' })).toBeDisabled()
  await quota.fill('1.8')
  await expect(page.getByRole('dialog')).toContainText('额度不足')
  await quota.fill('4.25')
  await expect(page.getByRole('dialog')).toContainText('调整后剩余 US$2.25')
  await page.getByRole('dialog').getByRole('button', { name: '保存' }).click()
  await expect.poll(() => writes).toEqual([{ method: 'PATCH', body: { quota_micro: 4250000 } }])
})

test('密钥限制：非法金额和过去时间禁止提交，留空不限制', async ({ page }) => {
  const writes = await prepare(page)
  await page.getByRole('button', { name: '新建密钥', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('名称', { exact: true }).fill('unlimited')
  const quota = dialog.getByLabel('累计消费上限（USD）')
  const save = dialog.getByRole('button', { name: '新建', exact: true })
  for (const invalid of ['0', '-1', '1.0000001', 'no', '9007199255']) {
    await quota.fill(invalid)
    await expect(save).toBeDisabled()
    await expect(dialog.getByRole('alert')).toBeVisible()
  }
  await quota.fill('0.000001')
  await expect(save).toBeEnabled()
  await quota.fill('')
  await dialog.getByLabel('过期时间', { exact: true }).fill('2020-01-01T12:00')
  await expect(save).toBeDisabled()
  await dialog.getByRole('button', { name: '永不过期', exact: true }).click()
  await save.click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].body).toEqual({ name: 'unlimited', quota_micro: null })
})

test('密钥快改：受限凭证没有所属账号会话时只展示当前值', async ({ page }) => {
  await prepare(page)
  await page.route('**/api/me', route => route.fulfill({ json: { user_id: 7, key_id: 42, role: 1, permissions: [], group: 'default',
    balance_micro: 0, has_web_session: false, key_limits: { restricted: true } } }))
  await page.reload()
  await expect(page.getByText('修改受限密钥的访问权限', { exact: false })).toBeVisible()
  const limit = page.locator('[data-slot=key-quick-quota]')
  await expect(limit).toContainText('剩余 US$8.00')
  await expect(limit).toBeDisabled()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText('修改受限密钥的访问权限')
  await expect(page.locator('#key-quota')).toHaveCount(0)
  await expect(page.locator('#key-name')).toHaveValue('production')
})

test('密钥限制：旧后端不可静默忽略额度配置', async ({ page }) => {
  await prepare(page, false)
  await page.getByRole('button', { name: '新建密钥', exact: true }).click()
  await expect(page.getByLabel('累计消费上限（USD）')).toBeDisabled()
  await expect(page.getByText('当前后端尚未支持额度限制，升级后可配置。')).toBeVisible()
})

test('抽屉入场的焦点定时器不抢已经落在层内的焦点，否则随后敲的字会进错字段', async ({ page }) => {
  // 入场时把焦点送进第一个输入框的定时器是 30ms：手快的人（或自动填充、测试驱动）在它触发前就点进了别的字段，
  // 它再把焦点拽回来，接下来的输入就落到名称框里。用暂停的时钟让这个时序确定
  await page.clock.install({ time: new Date('2026-10-01T08:00:00') })
  await prepare(page)
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await page.clock.pauseAt(new Date('2026-10-01T09:00:00'))
  await page.getByRole('button', { name: '新建密钥', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '新建密钥' })
  const quota = dialog.getByLabel('累计消费上限（USD）')
  await quota.focus()
  await page.clock.runFor(100)
  await expect(quota).toBeFocused()
  await quota.fill('5')
  await expect(dialog.getByLabel('名称', { exact: true })).toHaveValue('')
})

test('抽屉入场时焦点还在层外：定时器照旧把焦点送进第一个输入框', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-01T08:00:00') })
  await prepare(page)
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await page.clock.pauseAt(new Date('2026-10-01T09:00:00'))
  await page.getByRole('button', { name: '新建密钥', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '新建密钥' })
  await expect(dialog).toBeVisible()
  await page.clock.runFor(100)
  await expect(dialog.getByLabel('名称', { exact: true })).toBeFocused()
})

test('密钥搜索：结果跨页、改词回首页，查询只传公开前缀', async ({ page }) => {
  await prepare(page)
  const requests: URL[] = []
  const all = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: i === 10 ? '美术工作室' : `project-${i}`, key_prefix: `sk-okapi-123456${i}`, status: 1,
    group_override: i === 10 ? 'Design' : null, used_micro: 0, requests: 0, amount_micro: 0, usage_trend: null, created_at: '2026-01-02T00:00:00Z' }))
  await page.route('**/api/me/keys?*', route => {
    const url = new URL(route.request().url())
    requests.push(url)
    const q = (url.searchParams.get('q') || '').toLowerCase()
    const offset = Number(url.searchParams.get('offset'))
    const matches = all.filter(k => [k.name, k.group_override, k.key_prefix].some(s => s?.toLowerCase().includes(q)))
    return route.fulfill({ json: { total: matches.length, data: matches.slice(offset, offset + 10) } })
  })
  await page.goto('/portal/keys')
  const search = page.getByRole('searchbox', { name: /搜索密钥/ })
  await expect(page.locator('tbody tr')).toHaveCount(10)
  await search.fill('美术工作室')
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await expect(page.locator('tbody')).toContainText('美术工作室')
  await expect(page.getByRole('navigation', { name: '分页' })).toContainText('共 1')
  await search.clear()
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(page.locator('tbody tr')).toHaveCount(2)
  await search.fill('design')
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await expect(page).toHaveURL(/\/portal\/keys$/)
  expect(requests.filter(u => u.searchParams.get('q') === 'design').map(u => u.searchParams.get('offset'))).toEqual(['0'])
  await search.fill('no-such-key')
  await expect(page.getByText('没有匹配的结果', { exact: true })).toBeVisible()
  await search.fill('sk-okapi-1234567' + 'secret-never-send')
  await expect(search).toHaveValue('sk-okapi-1234567')
  await expect(page.locator('tbody')).toContainText('project-7')
  expect(requests.some(u => u.href.includes('secret-never-send'))).toBe(false)
})

test('密钥限制：最大金额编辑回显不丢失微美元精度', async ({ page }) => {
  const writes = await prepare(page, true, 9007199254740991)
  await page.locator('tbody tr').getByRole('button', { name: '编辑', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('累计消费上限（USD）')).toHaveValue('9007199254.740991')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].body.quota_micro).toBe(9007199254740991)
})

test('密钥作用域：新建时勾选作用域随请求提交，未选时省略', async ({ page }) => {
  const writes = await prepare(page)
  await page.getByRole('button', { name: '新建密钥' }).click()
  const dialog = page.getByRole('dialog', { name: '新建密钥' })
  await dialog.getByLabel('名称').fill('scoped-bot')
  const scopesBox = dialog.locator('[data-slot="key-scopes"]')
  await scopesBox.getByRole('button', { name: 'chat', exact: true }).click()
  await scopesBox.getByRole('button', { name: 'models', exact: true }).click()
  await expect(scopesBox.getByRole('button', { name: 'chat', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByRole('button', { name: '新建', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0]).toEqual({ method: 'POST', body: { name: 'scoped-bot', quota_micro: null, scopes: ['chat', 'models'] } })
})
