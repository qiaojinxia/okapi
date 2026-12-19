import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { buildActivity } from '../src/features/profile/activity'
import type { ActivityResponse } from '../src/features/profile/activity'
import { pickDay } from './calendar'
import { channelCreatePanel, toModelsStep } from './channel-steps'

function profileData(year = 2026, scope: 'key' | 'user' = 'key'): ActivityResponse {
  const row = (day: string, n = 1) => ({ day, model: 'gpt-5', requests: 2 * n,
    prompt_tokens: 1000 * n, completion_tokens: 500 * n, cached_tokens: 400 * n,
    reasoning_tokens: 200 * n, amount_micro: 12500 * n, discount_micro: 0, errors: 0 })
  const data = year === 2024 ? [row('2024-02-28'), row('2024-02-29')]
    : year === 2025 ? [] : [row('2026-01-01'), { ...row('2026-01-01'), model: 'claude-sonnet-4', prompt_tokens: 300,
      completion_tokens: 200, cached_tokens: 100, reasoning_tokens: 100, requests: 3, amount_micro: 2500 }]
  if (year === 2026) {
    for (let i = 2; i <= 246; i++) {
      if (i % 7 === 0 || i % 11 === 0) continue
      const day = new Date(Date.UTC(year, 0, i)).toISOString().slice(0, 10)
      data.push(row(day, (i * 13) % 21 + 1))
    }
    data.push({ ...row('2026-09-04'), prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, requests: 1, amount_micro: 0, errors: 1 })
  }
  return { year, scope, today: '2026-09-04', timezone: 'UTC', first_year: 2024,
    data: scope === 'user' ? data.map((r) => ({ ...r, requests: r.requests * 2 })) : data }
}

/// 个人中心「选择日期」：点开月历弹出框，翻到那个月再点那一天，选完按钮上就是这一天。
async function chooseDay(page: Page, day: string) {
  await page.getByRole('button', { name: /^选择日期/ }).click()
  await pickDay(page.getByRole('dialog', { name: '选择日期' }), day)
  await expect(page.getByRole('dialog', { name: '选择日期' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^选择日期/ })).toHaveText(day)
}

async function prepareProfile(page: Page, language = 'zh-CN') {
  await prepare(page, [], language)
  const queries: string[] = []
  await page.route('**/api/me/stats/activity?*', async (route) => {
    const url = new URL(route.request().url())
    queries.push(url.search)
    await route.fulfill({ json: profileData(Number(url.searchParams.get('year') ?? 2026), url.searchParams.get('scope') === 'user' ? 'user' : 'key') })
  })
  return queries
}

test('年度日历覆盖闰日，按输入加输出汇总，连续天数跨月且不计未来记录', () => {
  const data = profileData(2024)
  data.data.push({ ...data.data[0], day: '2024-03-01' })
  const result = buildActivity(data)
  expect(result.days).toHaveLength(366)
  expect(result.total.tokens).toBe(4500)
  expect(result.total.activeDays).toBe(3)
  expect(result.longestStreak).toBe(3)
  expect(result.lookup.get('2024-02-29')?.tokens).toBe(1500)
  const current = profileData()
  const before = buildActivity(current).total.tokens
  current.data.push({ ...current.data[0], day: '2026-12-31' })
  expect(buildActivity(current).total.tokens).toBe(before)
  expect(buildActivity(current).days).toHaveLength(365)
})

test('底部头像进入个人中心，热力图可点击、键盘切日并切换指标', async ({ page }) => {
  const queries = await prepareProfile(page)
  await page.goto('/portal/keys')
  await expect(page.getByRole('complementary').getByRole('link', { name: '个人中心', exact: true })).toContainText('root #1 · default')
  await page.getByRole('complementary').getByRole('link', { name: '个人中心', exact: true }).click()
  await expect(page).toHaveURL(/\/portal\/profile$/)
  await expect(page.getByRole('main').getByRole('heading', { name: '个人中心', exact: true })).toBeVisible()
  const cells = page.locator('button[data-day]')
  await expect(cells).toHaveCount(247)
  await expect(page.locator('[data-future]')).toHaveCount(118)
  const cellSize = await cells.first().boundingBox()
  expect(cellSize?.width).toBe(cellSize?.height)
  await page.locator('[data-day="2026-01-01"]').click()
  const details = page.getByRole('region', { name: '当天明细', exact: true })
  await expect(details.getByRole('button', { name: /^选择日期/ })).toHaveText('2026-01-01')
  await expect(details.locator('dl')).toContainText('2,000')
  await expect(details.locator('tbody tr')).toHaveCount(2)
  await expect(details.locator('tbody tr').first()).toContainText('1,500')
  await page.locator('[data-day="2026-01-01"]').press('ArrowRight')
  await expect(page.locator('[data-day="2026-01-08"]')).toBeFocused()
  await expect(details.getByRole('button', { name: /^选择日期/ })).toHaveText('2026-01-08')
  await page.locator('[data-day="2026-01-08"]').press('Home')
  await expect(page.locator('[data-day="2026-01-01"]')).toBeFocused()
  await expect(page.locator('[data-day="2026-09-04"]')).toHaveAttribute('data-level', '0')
  await page.getByRole('group', { name: '热力图指标' }).getByRole('button', { name: '请求数', exact: true }).click()
  await expect(page.locator('[data-day="2026-09-04"]')).not.toHaveAttribute('data-level', '0')
  expect(queries).toEqual(['?scope=key'])
  await chooseDay(page, '2026-09-03')
  await page.getByRole('group', { name: '热力图指标' }).getByRole('button', { name: 'Token', exact: true }).click()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: 'test-results/personal-center-desktop.png', fullPage: true, animations: 'disabled' })
})

test('个人中心选择日期：月历只含当年的日子，键盘选定后收起并把焦点还给按钮', async ({ page }) => {
  await prepareProfile(page)
  await page.goto('/portal/profile')
  const trigger = page.getByRole('button', { name: /^选择日期/ })
  await expect(trigger).toHaveText('2026-09-04')
  await trigger.click()
  const panel = page.getByRole('dialog', { name: '选择日期' })
  // 打开后焦点直接落在当前选中的那一天，方向键立刻可用
  await expect(panel.locator('[data-date="2026-09-04"]')).toBeFocused()
  await expect(panel.locator('[data-date="2026-09-05"]'), '今天之后的日子不可选').toHaveAttribute('aria-disabled', 'true')
  // 只含 2026 年：翻到 1 月就到头，不能再往前
  const previous = panel.getByRole('button', { name: '上个月', exact: true })
  while (await previous.isEnabled()) await previous.click()
  await expect(panel.getByRole('grid')).toHaveAttribute('data-month', '2026-01')
  await expect(panel.getByRole('button', { name: '上一年', exact: true })).toBeDisabled()
  await panel.locator('[data-date="2026-01-01"]').focus()
  await page.keyboard.press('ArrowLeft')
  await expect(panel.locator('[data-date="2026-01-01"]'), '越过年初停在 1 月 1 日').toBeFocused()
  await page.keyboard.press('Enter')
  await expect(panel).toHaveCount(0)
  await expect(trigger).toHaveText('2026-01-01')
  await expect(trigger).toBeFocused()
  await expect(page.getByRole('region', { name: '当天明细', exact: true }).locator('dl')).toContainText('2,000')
})

test('年份与账户范围分别查询，空年和空日可辨识', async ({ page }) => {
  const queries = await prepareProfile(page)
  await page.goto('/portal/profile')
  await page.getByLabel('年份', { exact: true }).selectOption('2024')
  await expect(page.locator('button[data-day]')).toHaveCount(366)
  await chooseDay(page, '2024-02-29')
  await expect(page.getByRole('region', { name: '当天明细', exact: true })).toContainText('1,500')
  await page.getByRole('group', { name: '统计范围' }).getByRole('button', { name: '全账户' }).click()
  await expect.poll(() => queries.at(-1)).toBe('?scope=user&year=2024')
  await expect(page.locator('[data-day="2024-02-29"]')).toHaveAttribute('aria-label', /4 次请求/)
  await chooseDay(page, '2024-01-01')
  await expect(page.getByText('当天暂无使用记录', { exact: true })).toBeVisible()
  await page.getByLabel('年份', { exact: true }).selectOption('2025')
  await expect(page.getByText(/该年份和统计范围内暂无使用记录/)).toBeVisible()
  await expect(page.locator('button[data-day]')).toHaveCount(365)
})

test('移动端头像入口关闭菜单，日历不撑宽页面，日期选择与深色模式可用', async ({ page }) => {
  await prepareProfile(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: '打开导航' }).click()
  await expect(page.getByRole('dialog').getByRole('link', { name: '个人中心', exact: true })).toContainText('root #1 · default')
  await page.getByRole('dialog').getByRole('link', { name: '个人中心', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await chooseDay(page, '2026-01-01')
  await expect(page.getByRole('region', { name: '当天明细', exact: true })).toContainText('2,000')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: 'test-results/personal-center-mobile.png', fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.getByRole('button', { name: '收起侧栏' }).click()
  await expect(page.getByRole('complementary').getByRole('link', { name: '个人中心', exact: true })).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: 'test-results/personal-center-dark.png', fullPage: true, animations: 'disabled' })
})

test('统计服务不可用时显示错误与重试，不伪装成零用量', async ({ page }) => {
  await prepareProfile(page, 'en')
  await page.route('**/api/me/stats/activity?*', (route) => route.fulfill({ status: 501, json: { error: { code: 'stats_disabled' } } }))
  await page.goto('/portal/profile')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.locator('[data-day]')).toHaveCount(0)
  await expect(page.getByText('Total tokens', { exact: true })).toHaveCount(0)
  await page.unroute('**/api/me/stats/activity?*')
  await page.route('**/api/me/stats/activity?*', (route) => route.fulfill({ json: profileData() }))
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('group', { name: 'Daily usage heatmap' })).toBeVisible()
})

async function prepare(page: Page, permissions = ['*'], language = 'en') {
  const requests: string[] = []
  await page.addInitScript((lang) => {
    localStorage.setItem('okapi.key', 'interaction-test-key')
    localStorage.setItem('okapi.lang', lang)
  }, language)
  await page.route('**/*', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.isNavigationRequest()) {
      // UI 深链由 SPA 处理，避免 Vite 的 /admin 开发代理转发到真实 console。
      await route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    } else if (/^\/(api|admin|auth|pay)\//.test(path)) {
      requests.push(path)
      expect(request.method(), '交互回归不应提交业务修改').toBe('GET')
      const json = path === '/api/me' ? {
        user_id: 1, username: 'root', key_id: 1, group: 'default', balance_micro: 10000000,
        balance_expires_at: null, role: permissions.length ? 100 : 1, permissions,
      } : path === '/api/notice' ? { notice: null }
        : path.startsWith('/admin/settings/') ? { value: null }
        : { data: [], next_before: null }
      await route.fulfill({ json })
    } else {
      await route.continue()
    }
  })
  return requests
}

async function advancedSettings(page: Page, permissions = ['*']) {
  await prepare(page, permissions, 'zh-CN')
  const values: Record<string, unknown> = {
    aff_percent_bp: 1000,
    epay_key_test: null,
    payment_epay: { gateway_url: 'https://pay.example.test/submit.php', pid: '1001', key: 'test-epay-secret', usd_to_cny_milli: 7000, custom: { preserve: true } },
    payment_stripe: { secret_key: 'test-stripe-secret', webhook_secret: 'test-webhook-secret', api_base: 'https://api.stripe.com' },
    oauth_providers: [{ code: 'github', client_id: 'client-1', client_secret: 'test-oauth-secret', custom: 'keep' }],
    notify_channels: [{ type: 'webhook', url: 'https://example.test/hooks?token=test-notify-secret', events: ['drift'], min_interval_secs: 60 }],
    model_rpm_limits: { 'model-a': 2 },
    mcp_write_enabled: true,
    web_session_limit: 5,
    site_url: 'https://api.example.test',
    playground_presets: [{ name: 'demo', model: 'gpt-demo' }],
    ssrf_policy: { allow_http: true, allow_private: true, custom: 'keep' },
    extension_custom: { retries: 3, nested: { password: 'test-extension-secret' } },
  }
  const writes: { key: string; value: unknown }[] = []
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      writes.push(body)
      values[body.key] = body.value
      await route.fulfill({ json: { ok: true } })
    } else {
      await route.fulfill({ json: { data: Object.entries(values).map(([key, value]) => ({ key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z' })) } })
    }
  })
  await page.goto('/admin/settings')
  await page.getByRole('tab', { name: '高级设置' }).click()
  await expect(page.getByRole('article', { name: '易支付', exact: true })).toBeVisible()
  return { writes, values }
}

async function stubAdminSettings(page: Page, values: Record<string, unknown>, post: 'ok' | '500') {
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      if (post === '500') {
        await route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
        return
      }
      const body = route.request().postDataJSON()
      values[body.key] = body.value
      await route.fulfill({ json: { ok: true } })
      return
    }
    await route.fulfill({
      json: {
        data: Object.entries(values).map(([key, value]) => ({
          key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
        })),
      },
    })
  })
}

async function dismissStatusToasts(page: Page) {
  const close = page.getByRole('status').getByRole('button', { name: '关闭', exact: true })
  while ((await close.count()) > 0) {
    await close.first().click()
  }
}

async function saveSettingsRetry(page: Page, values: Record<string, unknown>, dialog: ReturnType<Page['getByRole']>) {
  await dismissStatusToasts(page)
  await stubAdminSettings(page, values, '500')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await stubAdminSettings(page, values, 'ok')
  await dismissStatusToasts(page)
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await dismissStatusToasts(page)
}

test('高级配置按用途分组，支持中文搜索，列表与悬浮信息不显示敏感值', async ({ page }) => {
  const { values } = await advancedSettings(page)
  const panel = page.getByRole('tabpanel')
  await expect(panel.getByRole('article')).toHaveCount(13)
  await expect(panel.getByRole('article', { name: '充值返利', exact: true })).toContainText('10%')
  for (const secret of ['test-epay-secret', 'test-stripe-secret', 'test-webhook-secret', 'test-oauth-secret', 'test-notify-secret', 'test-extension-secret']) {
    expect(await panel.innerHTML()).not.toContain(secret)
  }
  const search = panel.getByRole('searchbox')
  await search.fill('返利')
  await expect(panel.getByRole('article')).toHaveCount(4)
  await search.fill('模型请求')
  await expect(panel.getByRole('article')).toHaveCount(1)
  await search.fill('no-match')
  await expect(panel.getByRole('article')).toHaveCount(0)
  await expect(panel.getByText('可切换分类或清除筛选查看其他配置。')).toBeVisible()
  await panel.getByRole('button', { name: '清除筛选' }).first().click()
  await panel.getByRole('group', { name: '配置分类' }).getByRole('button', { name: /访问与安全/ }).click()
  await expect(panel.getByRole('article')).toHaveCount(3)
  await panel.getByRole('button', { name: '清除筛选' }).click()
  await page.screenshot({ path: 'test-results/advanced-settings-desktop.png', fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(async () => {
    const tab = await page.getByRole('tab', { name: '高级设置' }).boundingBox()
    const list = await page.getByRole('tablist').boundingBox()
    return !!tab && !!list && tab.x >= list.x && tab.x + tab.width <= list.x + list.width + 1
  }).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: 'test-results/advanced-settings-mobile.png', fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 1280, height: 800 })

  await page.getByRole('article', { name: '支付凭证' }).getByRole('button').click()
  let dialog = page.getByRole('dialog', { name: '支付凭证' })
  await expect(dialog.getByLabel('支付凭证')).toHaveAttribute('type', 'password')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await dialog.getByLabel('支付凭证').fill('rotated-epay-key')
  await saveSettingsRetry(page, values, dialog)
  expect(values.epay_key_test).toBe('rotated-epay-key')
  expect(await page.getByRole('tabpanel').innerHTML()).not.toContain('rotated-epay-key')

  await page.getByRole('article', { name: 'Web 会话数上限' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: 'Web 会话数上限' })
  await expect(dialog.getByLabel('Web 会话数上限')).toHaveValue('5')
  await dialog.getByLabel('Web 会话数上限').fill('abc')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('请输入有效数值')
  await dialog.getByLabel('Web 会话数上限').fill('0')
  await saveSettingsRetry(page, values, dialog)
  expect(values.web_session_limit).toBe(0)

  await page.getByRole('article', { name: '站点地址' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '站点地址' })
  await expect(dialog.getByLabel('站点地址')).toHaveValue('https://api.example.test')
  await dialog.getByLabel('站点地址').fill('https://console.example.test')
  await saveSettingsRetry(page, values, dialog)
  expect(values.site_url).toBe('https://console.example.test')

  await page.getByRole('article', { name: '试用台预设' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '试用台预设' })
  await dialog.locator('textarea').fill('{ broken')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('JSON 格式错误')
  await dialog.locator('textarea').fill(JSON.stringify([
    { name: 'Writer', model: 'gpt-5', system: 'Write clearly.', temperature: 0.5, max_tokens: 256, top_p: 0.9 },
    { name: 'Coder', model: 'gpt-demo' },
  ], null, 2))
  await saveSettingsRetry(page, values, dialog)
  expect(values.playground_presets).toEqual([
    { name: 'Writer', model: 'gpt-5', system: 'Write clearly.', temperature: 0.5, max_tokens: 256, top_p: 0.9 },
    { name: 'Coder', model: 'gpt-demo' },
  ])

  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() !== 'GET') return route.fallback()
    return route.fulfill({ json: { data: [] } })
  })
  await page.reload()
  await page.getByRole('tab', { name: '高级设置' }).click()
  const empty = page.getByRole('tabpanel')
  await expect(empty.getByText('暂无数据')).toBeVisible()
  await expect(empty.getByText('可切换分类或清除筛选查看其他配置。')).toBeVisible()
})

test('返利与汇率按易读单位编辑，非法数值不能提交，保留密钥和未知字段', async ({ page }) => {
  const { writes, values } = await advancedSettings(page)
  await page.getByRole('article', { name: '充值返利', exact: true }).getByRole('button').click()
  let dialog = page.getByRole('dialog', { name: '充值返利', exact: true })
  const percent = dialog.getByLabel('返利比例')
  await expect(percent).toHaveValue('10')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  for (const invalid of ['', 'abc', '-1', '100.01', '1.234']) {
    await percent.fill(invalid)
    await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  }
  expect(writes).toHaveLength(0)
  await percent.fill('12.35')
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
      return
    }
    await route.fulfill({
      json: {
        data: Object.entries(values).map(([key, value]) => ({
          key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
        })),
      },
    })
  })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      writes.push(body)
      values[body.key] = body.value
      await route.fulfill({ json: { ok: true } })
    } else {
      await route.fulfill({
        json: {
          data: Object.entries(values).map(([key, value]) => ({
            key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
          })),
        },
      })
    }
  })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.aff_percent_bp).toBe(1235)
  await expect(page.getByRole('article', { name: '充值返利', exact: true })).toContainText('12.35%')
  await page.getByRole('article', { name: '易支付', exact: true }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '易支付', exact: true })
  await expect(dialog.getByLabel('商户密钥')).toHaveAttribute('type', 'password')
  await expect(dialog.getByLabel('人民币汇率（1 美元兑换）')).toHaveValue('7')
  await dialog.getByLabel('人民币汇率（1 美元兑换）').fill('7.123')
  await dialog.getByLabel('商户 ID').fill('1002')
  await page.screenshot({ path: 'test-results/advanced-settings-editor.png', animations: 'disabled' })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.payment_epay).toMatchObject({ pid: '1002', key: 'test-epay-secret', usd_to_cny_milli: 7123, custom: { preserve: true } })
})

test('模型规则防重复，零值不限流，访问开关保留扩展字段', async ({ page }) => {
  const { values } = await advancedSettings(page)
  await page.getByRole('article', { name: '模型请求限流' }).getByRole('button').click()
  let dialog = page.getByRole('dialog', { name: '模型请求限流' })
  await dialog.getByRole('button', { name: '添加限流规则' }).click()
  await dialog.getByLabel('模型名称', { exact: true }).last().fill('model-a')
  await dialog.getByLabel('RPM', { exact: true }).last().fill('3')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await dialog.getByLabel('模型名称', { exact: true }).last().fill('model-b')
  await dialog.getByLabel('RPM', { exact: true }).last().fill('0')
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
      return
    }
    await route.fulfill({
      json: {
        data: Object.entries(values).map(([key, value]) => ({
          key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
        })),
      },
    })
  })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      values[body.key] = body.value
      await route.fulfill({ json: { ok: true } })
    } else {
      await route.fulfill({
        json: {
          data: Object.entries(values).map(([key, value]) => ({
            key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
          })),
        },
      })
    }
  })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.model_rpm_limits).toEqual({ 'model-a': 2, 'model-b': 0 })
  await page.getByRole('article', { name: '模型请求限流' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '模型请求限流' })
  await dialog.getByRole('button', { name: '移除第 2 条限流规则' }).click()
  await saveSettingsRetry(page, values, dialog)
  expect(values.model_rpm_limits).toEqual({ 'model-a': 2 })
  await page.getByRole('article', { name: '模型请求限流' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '模型请求限流' })
  await dialog.getByRole('button', { name: '移除第 1 条限流规则' }).click()
  await saveSettingsRetry(page, values, dialog)
  expect(values.model_rpm_limits).toEqual({})
  await page.getByRole('article', { name: '上游访问策略' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '上游访问策略' })
  // 渠道 API 地址缺省就允许 HTTP（没写 allow_http_upstream 也是开）；这里关的是「其它地址」那一档
  await expect(dialog.getByRole('switch', { name: '渠道 API 地址允许 HTTP', exact: true })).toBeChecked()
  await dialog.getByRole('switch', { name: '其它地址允许 HTTP', exact: true }).click()
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
      return
    }
    await route.fulfill({
      json: {
        data: Object.entries(values).map(([key, value]) => ({
          key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
        })),
      },
    })
  })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      values[body.key] = body.value
      await route.fulfill({ json: { ok: true } })
    } else {
      await route.fulfill({
        json: {
          data: Object.entries(values).map(([key, value]) => ({
            key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
          })),
        },
      })
    }
  })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.ssrf_policy).toEqual({ allow_http: false, allow_http_upstream: true, allow_private: true, custom: 'keep' })
  // 再把渠道这一档关掉：两个开关互不牵连，未识别字段照旧保留
  await page.getByRole('article', { name: '上游访问策略' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '上游访问策略' })
  await dialog.getByRole('switch', { name: '渠道 API 地址允许 HTTP', exact: true }).click()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.ssrf_policy).toEqual({ allow_http: false, allow_http_upstream: false, allow_private: true, custom: 'keep' })
  await expect(page.getByRole('article', { name: '上游访问策略' })).toContainText('渠道仅 HTTPS')
})

test('登录服务商保留密钥，扩展 JSON 明确展开并校验，通知入口跳转专用表单', async ({ page }) => {
  const { values } = await advancedSettings(page)
  await page.getByRole('article', { name: '第三方登录' }).getByRole('button').click()
  let dialog = page.getByRole('dialog', { name: '第三方登录' })
  await expect(dialog.getByLabel('客户端密钥')).toHaveAttribute('type', 'password')
  await dialog.getByLabel('客户端 ID').fill('client-new')
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
      return
    }
    await route.fulfill({
      json: {
        data: Object.entries(values).map(([key, value]) => ({
          key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
        })),
      },
    })
  })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      values[body.key] = body.value
      await route.fulfill({ json: { ok: true } })
    } else {
      await route.fulfill({
        json: {
          data: Object.entries(values).map(([key, value]) => ({
            key, value, is_secret: key === 'epay_key_test', configured: true, updated_at: '2026-09-04T09:02:00Z',
          })),
        },
      })
    }
  })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.oauth_providers).toEqual([{ code: 'github', client_id: 'client-new', client_secret: 'test-oauth-secret', custom: 'keep' }])
  await page.getByRole('article', { name: '第三方登录' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '第三方登录' })
  await dialog.getByRole('button', { name: '添加登录服务商' }).click()
  await dialog.getByLabel('服务商标识').last().fill('github')
  await dialog.getByLabel('客户端 ID').last().fill('dup')
  await dialog.getByLabel('客户端密钥').last().fill('dup-secret')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('不能重复')
  await dialog.getByLabel('服务商标识').last().fill('custom-idp')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('自定义服务商需填写授权、令牌和用户信息三个地址')
  await dialog.getByLabel('授权地址').last().fill('https://idp.example.test/authorize')
  await dialog.getByLabel('令牌地址').last().fill('https://idp.example.test/token')
  await dialog.getByLabel('用户信息地址').last().fill('https://idp.example.test/userinfo')
  await saveSettingsRetry(page, values, dialog)
  expect(values.oauth_providers).toEqual([
    { code: 'github', client_id: 'client-new', client_secret: 'test-oauth-secret', custom: 'keep' },
    {
      code: 'custom-idp',
      client_id: 'dup',
      client_secret: 'dup-secret',
      authorize_url: 'https://idp.example.test/authorize',
      token_url: 'https://idp.example.test/token',
      userinfo_url: 'https://idp.example.test/userinfo',
    },
  ])
  await page.getByRole('article', { name: '第三方登录' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '第三方登录' })
  await dialog.getByRole('button', { name: '移除登录服务商 2' }).click()
  await saveSettingsRetry(page, values, dialog)
  expect(values.oauth_providers).toEqual([{ code: 'github', client_id: 'client-new', client_secret: 'test-oauth-secret', custom: 'keep' }])
  await page.getByRole('article', { name: '第三方登录' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '第三方登录' })
  await dialog.getByRole('button', { name: '添加登录服务商' }).click()
  await dialog.getByLabel('服务商标识').last().fill('discord')
  await dialog.getByLabel('客户端 ID').last().fill('discord-id')
  await dialog.getByLabel('客户端密钥').last().fill('discord-secret')
  await dialog.getByText('授权地址与可选字段').last().click()
  await dialog.getByLabel('授权范围').last().fill('identify')
  await saveSettingsRetry(page, values, dialog)
  expect(values.oauth_providers).toEqual([
    { code: 'github', client_id: 'client-new', client_secret: 'test-oauth-secret', custom: 'keep' },
    { code: 'discord', client_id: 'discord-id', client_secret: 'discord-secret', scopes: 'identify' },
  ])
  await page.getByRole('article', { name: '第三方登录' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '第三方登录' })
  await dialog.getByRole('button', { name: '移除登录服务商 2' }).click()
  await dialog.getByRole('button', { name: '移除登录服务商 1' }).click()
  await saveSettingsRetry(page, values, dialog)
  expect(values.oauth_providers).toEqual([])
  await page.getByRole('article', { name: 'Stripe 支付' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: 'Stripe 支付' })
  await expect(dialog.getByLabel('Stripe 收款密钥')).toHaveAttribute('type', 'password')
  await expect(dialog.getByLabel('回调签名密钥')).toHaveAttribute('type', 'password')
  await expect(dialog.getByLabel('API 地址')).toHaveValue('https://api.stripe.com')
  await dialog.getByLabel('API 地址').fill('not-a-url')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('需为有效的 HTTP(S) 地址')
  await dialog.getByLabel('API 地址').fill('https://api.stripe.test')
  await stubAdminSettings(page, values, '500')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await stubAdminSettings(page, values, 'ok')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.payment_stripe).toEqual({
    secret_key: 'test-stripe-secret',
    webhook_secret: 'test-webhook-secret',
    api_base: 'https://api.stripe.test',
  })
  await page.getByRole('article', { name: 'extension_custom' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: 'extension_custom' })
  await expect(dialog.locator('textarea')).toHaveCount(0)
  await dialog.getByRole('button', { name: '显示并编辑敏感配置' }).click()
  await dialog.locator('textarea').fill('{ broken')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('JSON 格式错误')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  const leave = page.getByRole('alertdialog')
  await leave.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog.locator('textarea')).toHaveValue('{ broken')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await leave.getByRole('button', { name: '放弃修改' }).click()
  await expect(dialog).toBeHidden()
  expect(values.extension_custom).toEqual({ retries: 3, nested: { password: 'test-extension-secret' } })
  await page.getByRole('article', { name: 'extension_custom' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: 'extension_custom' })
  await dialog.getByRole('button', { name: '显示并编辑敏感配置' }).click()
  await dialog.locator('textarea').fill(JSON.stringify({ retries: 5, nested: { password: 'test-extension-secret' } }, null, 2))
  await stubAdminSettings(page, values, '500')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await stubAdminSettings(page, values, 'ok')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.extension_custom).toEqual({ retries: 5, nested: { password: 'test-extension-secret' } })
  await page.getByRole('article', { name: '通知多路' }).getByRole('button').click()
  await expect(page.getByRole('tab', { name: '通知多路' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: '通知多路' })).toBeFocused()
})

test('只读权限可以浏览高级配置但不会出现编辑入口', async ({ page }) => {
  const { writes } = await advancedSettings(page, ['settings.read'])
  await expect(page.getByRole('tabpanel').getByRole('article')).toHaveCount(13)
  await expect(page.getByRole('tabpanel').getByRole('article').getByRole('button')).toHaveCount(0)
  expect(writes).toHaveLength(0)
})

test('支付宝与微信支付直连配置：回调地址提示、模式切换与脱敏密钥保留', async ({ page }) => {
  const { values } = await advancedSettings(page)
  values.payment_alipay = {
    app_id: '20210001',
    product: 'page',
    private_key: '********',
    alipay_public_key: '********',
    usd_to_cny_milli: 7000,
  }
  values.payment_wechat = {
    mchid: '1900000109',
    appid: 'wx123456',
    serial_no: 'SER01',
    api_v3_key: '********',
    private_key: '********',
    platform_serial: 'PUB_KEY_ID_1',
    platform_public_key: '********',
    usd_to_cny_milli: 7000,
  }
  await stubAdminSettings(page, values)
  await page.reload()
  await page.getByRole('tab', { name: '高级设置' }).click()

  await page.getByRole('article', { name: '支付宝官方直连' }).getByRole('button').click()
  let dialog = page.getByRole('dialog', { name: '支付宝官方直连' })
  await expect(dialog).toContainText('/pay/callback/alipay')
  await expect(dialog.getByLabel('应用 AppID')).toHaveValue('20210001')
  await dialog.getByLabel('支付产品模式').selectOption('f2f')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.payment_alipay).toMatchObject({
    app_id: '20210001',
    product: 'f2f',
    private_key: '********',
    alipay_public_key: '********',
    usd_to_cny_milli: 7000,
  })

  await page.getByRole('article', { name: '微信支付 v3 直连' }).getByRole('button').click()
  dialog = page.getByRole('dialog', { name: '微信支付 v3 直连' })
  await expect(dialog).toContainText('/pay/callback/wechat')
  await expect(dialog.getByLabel('商户号（mchid）')).toHaveValue('1900000109')
  await dialog.getByLabel('微信支付公钥 ID / 平台证书序列号').fill('PUB_KEY_ID_2')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(values.payment_wechat).toMatchObject({
    mchid: '1900000109',
    appid: 'wx123456',
    serial_no: 'SER01',
    platform_serial: 'PUB_KEY_ID_2',
    api_v3_key: '********',
    private_key: '********',
    platform_public_key: '********',
  })
})

test('支付收款独立页签：空库可见全部 4 个收款渠道、支持直配站点地址与清空禁用', async ({ page }) => {
  const writes: Array<{ key: string; value: unknown }> = []
  const store: Record<string, unknown> = {}
  await prepare(page, ['settings.read', 'settings.write'])
  await page.addInitScript(() => localStorage.setItem('okapi.lang', 'zh-CN'))
  await page.route('**/admin/settings', async (route) => {
    if (route.request().method() === 'POST') {
      const body = JSON.parse(route.request().postData() ?? '{}') as { key: string; value: unknown }
      writes.push(body)
      store[body.key] = body.value
      await route.fulfill({ json: { ok: true, requires_publish: false } })
      return
    }
    const data = Object.entries(store).map(([key, value]) => ({
      key,
      value,
      is_secret: false,
      configured: value !== null && value !== '',
      registered: true,
      updated_at: null,
    }))
    await route.fulfill({ json: { data } })
  })

  await page.goto('/admin/settings?tab=payment')
  const panel = page.locator('[data-slot="payment-settings"]')
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('已启用 0 / 4')
  await expect(panel).toContainText('尚未配置站点对外地址')
  await expect(panel.locator('[data-payment-gateway]')).toHaveCount(4)

  // 从空白直接配置站点地址
  await panel.getByRole('button', { name: '立即配置站点地址' }).click()
  let dialog = page.getByRole('dialog', { name: '站点地址' })
  await dialog.getByLabel('站点地址').fill('https://pay.okapi.test')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(panel).toContainText('https://pay.okapi.test/pay/callback/alipay')

  // 从空白直接配置支付宝官方直连
  await panel.locator('[data-payment-gateway="alipay"]').getByRole('button', { name: /配置/ }).click()
  dialog = page.getByRole('dialog', { name: '支付宝官方直连' })
  await expect(dialog).toContainText('https://pay.okapi.test/pay/callback/alipay')
  await dialog.getByLabel('应用 AppID').fill('20219999')
  await dialog.getByLabel('应用私钥（RSA2 PKCS#8）').fill('MOCK_PRIVATE_KEY')
  await dialog.getByLabel('支付宝公钥（RSA2）').fill('MOCK_PUBLIC_KEY')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(panel).toContainText('已启用 1 / 4')
  await expect(panel.locator('[data-payment-gateway="alipay"]')).toContainText('AppID 20219999')

  // 清空禁用支付宝渠道
  await panel.locator('[data-payment-gateway="alipay"]').getByRole('button', { name: '清空禁用' }).click()
  const confirmDialog = page.getByRole('alertdialog')
  await confirmDialog.getByRole('button', { name: '清空禁用' }).click()
  await expect(panel).toContainText('已启用 0 / 4')
  expect(writes.at(-1)).toEqual({ key: 'payment_alipay', value: null })
})

test('门户按任务分组，侧栏直接展示功能，键盘可进入密钥页', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/ledger')
  const nav = page.getByRole('navigation', { name: 'Navigation', exact: true })
  const usage = nav.locator('div').filter({ has: page.getByText('API & usage', { exact: true }) })
  await expect(usage.getByRole('link')).toHaveCount(4)
  expect(await usage.locator('a').evaluateAll((links) => links.map((link) => link.getAttribute('href'))))
    .toEqual(['/portal/keys', '/portal/models', '/portal/playground', '/portal/logs'])
  const sidebar = page.locator('#app-navigation')
  await expect(sidebar.locator('input, [role=search], kbd, .lucide-search')).toHaveCount(0)
  await expect(nav.getByRole('link')).toHaveCount(11)
  await sidebar.locator('a').first().focus()
  await page.keyboard.press('Tab')
  await expect(nav.getByRole('link').first()).toBeFocused()
  await nav.locator('a[href="/portal/keys"]').press('Enter')
  await expect(page).toHaveURL(/\/portal\/keys$/)
  await expect(nav.locator('[aria-current=page]')).toHaveAttribute('href', '/portal/keys')
})

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  const behavior = reducedMotion === 'reduce' ? '减效下正文不移动' : '正文上移淡入，搜索不重播，连点以最后一页为准'
  test(`侧栏切页：${behavior}`, async ({ page }) => {
    await prepare(page, ['*'], 'zh-CN')
    await page.emulateMedia({ reducedMotion })
    await page.goto('/admin/roles')
    const nav = page.getByRole('complementary')
    const title = page.getByRole('main').getByRole('heading', { level: 1 })
    await expect(title).toHaveText('角色与权限')
    const shell = await page.getByRole('banner').evaluateHandle((bar) => [bar, document.getElementById('app-navigation')])
    const entries = await title.evaluateHandle((initial) => {
      const log: { duration: number; frames: { opacity: number; y: number }[] }[] = []
      window.addEventListener('animationstart', ({ animationName, target }) => {
        if (animationName !== 'page-enter' || !(target instanceof Element) || !target.closest('main') || target.contains(initial)) return
        const effect = target.getAnimations().find((a) => a instanceof CSSAnimation && a.animationName === animationName)?.effect
        if (!(effect instanceof KeyframeEffect)) return
        const frames = effect.getKeyframes().map(({ opacity, transform, translate }) => ({
          opacity: Number(opacity),
          y: new DOMMatrixReadOnly(String(transform ?? 'none')).m42 + parseFloat(String(translate).split(' ')[1] ?? '0'),
        }))
        log.push({ duration: Number(effect.getTiming().duration), frames })
      })
      return log
    })
    const afterPaint = () => entries.evaluate(async (log) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return log
    })

    await nav.getByRole('link', { name: '用户', exact: true }).click()
    await expect(title).toHaveText('用户列表')
    const first = await afterPaint()
    expect(await shell.evaluate((nodes) => nodes.every((node) => node?.isConnected))).toBe(true)
    if (reducedMotion === 'reduce') {
      expect(first.flatMap(({ frames }) => frames).filter(({ y }) => y !== 0)).toEqual([])
      return
    }
    expect(first).toHaveLength(1)
    const [{ duration, frames }] = first
    expect(duration).toBeGreaterThanOrEqual(150)
    expect(frames[0].opacity).toBeGreaterThanOrEqual(0.2)
    expect(frames[0].opacity).toBeLessThanOrEqual(0.6)
    expect(frames[0].y).toBeGreaterThan(0)
    expect(frames.at(-1)).toEqual({ opacity: 1, y: 0 })

    const search = page.getByLabel('搜索用户名 / 邮箱（回车）')
    await search.fill('nobody')
    await search.press('Enter')
    await expect(page).toHaveURL(/\/admin\/users\?q=nobody$/)
    await expect(page.getByText('没有匹配的结果', { exact: true })).toBeVisible()
    expect(await afterPaint()).toHaveLength(1)

    await nav.getByRole('link', { name: '角色与权限' }).click()
    await nav.getByRole('link', { name: '令牌', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/keys$/)
    await expect(title).toHaveText('令牌')
    await expect(nav.locator('[aria-current=page]')).toHaveAttribute('href', '/admin/keys')
  })
}

test('无管理权限不显示工作区入口，访问受限地址回门户', async ({ page }) => {
  await prepare(page, [])
  await page.goto('/portal/ledger')
  const sidebar = page.getByRole('complementary')
  await expect(sidebar.locator('nav a[href="/portal/ledger"]')).toBeVisible()
  await expect(sidebar.locator('a[href^="/admin"]')).toHaveCount(0)
  await page.goto('/admin/settings')
  await expect(page).toHaveURL(/\/portal$/)
  await expect(sidebar.locator('nav a[href="/portal"]')).toHaveAttribute('aria-current', 'page')
  await expect(sidebar.locator('a[href^="/admin"]')).toHaveCount(0)
})

for (const theme of ['light', 'dark'] as const) {
  test(`侧栏配色 ${theme}：导航与工作区有轻微色差，品牌栏与顶栏同色，收起后保留层次及当前页标记`, async ({ page }) => {
    await prepare(page)
    await page.addInitScript(value => localStorage.setItem('okapi.theme', value), theme)
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.goto('/admin/roles')
    const sidebar = page.locator('#app-navigation')
    const current = sidebar.locator('nav [aria-current=page]')
    await expect(current).toHaveAttribute('href', '/admin/roles')
    const bar = page.getByRole('banner')
    const { background, panel, card } = await sidebar.evaluate(n => {
      const sample = document.createElement('div')
      n.appendChild(sample)
      const color = (token: string) => {
        sample.style.backgroundColor = `var(${token})`
        return getComputedStyle(sample).backgroundColor
      }
      const values = { background: getComputedStyle(n.parentElement!).backgroundColor, panel: color('--color-sidebar-panel'), card: color('--card') }
      sample.remove()
      return values
    })
    expect(new Set([background, panel, card]).size).toBe(3)
    await expect(bar).toHaveCSS('background-color', background)
    await expect(sidebar).toHaveCSS('background-color', panel)
    const brand = sidebar.locator(':scope > :first-child')
    await expect(brand).toHaveCSS('background-color', background)
    await expect(brand).toHaveCSS('height', await bar.evaluate(n => getComputedStyle(n).height))
    await expect(current).toHaveCSS('background-color', card)
    await expect(current.locator('[data-slot=nav-indicator]')).toBeInViewport({ ratio: 1 })
    await bar.getByRole('button', { name: 'Collapse sidebar' }).click()
    await expect(bar.getByRole('button', { name: 'Expand sidebar' })).toBeVisible()
    await expect(sidebar).toHaveCSS('background-color', panel)
    await expect(current.locator('[data-slot=nav-indicator]')).toBeInViewport({ ratio: 1 })
  })
}

test('图标侧栏保留可访问名称和折叠偏好，不再拦截搜索快捷键', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/ledger')
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await expect(page.getByRole('navigation').locator('a[href="/portal/keys"]')).toHaveAccessibleName(/.+/)
  await page.reload()
  const expand = page.getByRole('button', { name: 'Expand sidebar' })
  await expect(expand).toBeVisible()
  const keys = page.getByRole('navigation').locator('a[href="/portal/keys"]')
  await keys.focus()
  const tip = page.getByRole('tooltip')
  await expect(tip).toHaveText((await keys.getAttribute('aria-label'))!)
  await expect.poll(async () => (await tip.boundingBox())!.x - (await keys.boundingBox())!.x - (await keys.boundingBox())!.width).toBeGreaterThan(0)
  await page.keyboard.press('Escape')
  await expect(tip).toHaveCount(0)
  await expect(keys).toBeFocused()
  await expect(page.locator('#app-navigation .lucide-search')).toHaveCount(0)
  const unhandled = await keys.evaluate(node => [{ key: '/' }, { key: 'k', ctrlKey: true }, { key: 'k', metaKey: true }]
    .map(event => node.dispatchEvent(new KeyboardEvent('keydown', { ...event, bubbles: true, cancelable: true }))))
  expect(unhandled).toEqual([true, true, true])
  await expect(keys).toBeFocused()
  await expand.click()
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible()
  await expect(page.locator('#app-navigation input')).toHaveCount(0)
})

test('手机导航锁定背景、循环焦点，Esc 和当前页链接均能关闭并恢复焦点', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/portal/ledger')
  const opener = page.getByRole('button', { name: 'Open navigation' })
  await expect(page.locator('#app-navigation')).toHaveAttribute('inert', '')
  await opener.click()
  const dialog = page.getByRole('dialog', { name: 'Navigation', exact: true })
  await expect(dialog).toBeVisible()
  await expect(page.locator('main').locator('..')).toHaveAttribute('inert', '')
  await expect(page.locator('html')).toHaveCSS('overflow-y', 'hidden')
  const first = dialog.locator('a').first()
  await expect(first).toBeFocused()
  await page.screenshot({ path: 'test-results/interaction-mobile-nav.png', animations: 'disabled' })
  const signOut = dialog.getByRole('button', { name: 'Sign out', exact: true })
  await expect(signOut).toBeVisible()
  await first.press('Shift+Tab')
  await expect(signOut).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(dialog.locator('a').last()).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(signOut).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(first).toBeFocused()
  await expect(dialog.locator('input, [role=search], .lucide-search')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(opener).toBeFocused()
  await expect(page.locator('html')).not.toHaveCSS('overflow-y', 'hidden')
  await opener.click()
  await dialog.locator('a[href="/portal/ledger"]').click()
  await expect(dialog).toHaveCount(0)
  await expect(opener).toBeFocused()
})

test('菜单支持方向键、首尾、确认、Esc、Tab 和外点退出', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/ledger')
  const trigger = page.getByRole('button', { name: 'Theme', exact: true })
  await trigger.focus()
  await expect(page.getByRole('tooltip')).toHaveText('Theme')
  await trigger.press('ArrowUp')
  const menu = page.getByRole('menu', { name: 'Theme', exact: true })
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await expect(menu.getByRole('menuitem').last()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem').first()).toBeFocused()
  await page.keyboard.press('End')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await trigger.press('ArrowDown')
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await trigger.click()
  await page.keyboard.press('Tab')
  await expect(menu).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeFocused()
  await trigger.click()
  await page.keyboard.press('Shift+Tab')
  await expect(trigger).toBeFocused()
  await expect(menu).toHaveCount(0)
  await trigger.click()
  await page.getByRole('main').click({ position: { x: 10, y: 10 } })
  await expect(menu).toHaveCount(0)
})

test('页签方向键只移动焦点，确认后才请求数据；离开后从选中项重入', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/portal/ledger')
  const tabs = page.getByRole('tab')
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
  await tabs.first().focus()
  const before = requests.filter((path) => path.includes('orders')).length
  await tabs.first().press('ArrowRight')
  await expect(tabs.last()).toBeFocused()
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
  expect(requests.filter((path) => path.includes('orders'))).toHaveLength(before)
  await page.keyboard.press('Enter')
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => requests.filter((path) => path.includes('orders')).length).toBeGreaterThan(before)
  await page.keyboard.press('Home')
  await expect(tabs.first()).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(tabs.last()).toBeFocused()
  await page.getByRole('button', { name: 'Theme', exact: true }).focus()
  await expect(tabs.last()).toHaveAttribute('tabindex', '0')
  await expect(tabs.first()).toHaveAttribute('tabindex', '-1')
})

test('设置常用表单优先，高级区延迟加载，切签保留未保存内容', async ({ page }) => {
  const requests = await prepare(page)
  await page.goto('/admin/settings')
  const tabs = page.getByRole('tablist')
  await expect(tabs.getByRole('tab').first()).toHaveAccessibleName('Registration & risk')
  await expect(tabs.getByRole('tab').last()).toHaveAccessibleName('Advanced settings')
  await expect(tabs.getByRole('tab')).toHaveCount(12)
  await expect(tabs.locator('[data-slot=tab-group]')).toHaveText(['Account & safety', 'Messages & mail', 'Billing & display', 'Services & advanced'])
  await tabs.getByRole('tab').first().press('ArrowRight')
  await expect(tabs.getByRole('tab', { name: 'Site notices' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(tabs.getByRole('tab').nth(4)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(tabs.getByRole('tab', { name: 'Site notices' })).toBeFocused()
  await expect(page.getByRole('tabpanel', { name: 'Registration & risk' })).toBeVisible()
  const nav = page.getByRole('navigation', { name: 'Navigation', exact: true })
  const current = nav.locator('[aria-current=page]')
  await expect.poll(async () => {
    const bounds = await nav.boundingBox()
    const rect = await current.boundingBox()
    return !!bounds && !!rect && rect.y >= bounds.y && rect.y + rect.height <= bounds.y + bounds.height + 1
  }).toBe(true)
  await page.screenshot({ path: 'test-results/interaction-desktop.png', animations: 'disabled' })
  await page.locator('#reg-gift').fill('12.5')
  expect(requests).not.toContain('/admin/settings')
  await tabs.getByRole('tab', { name: 'Site notices' }).click()
  await expect(page.getByRole('tabpanel', { name: 'Site notices' }).getByRole('button', { name: 'New notice', exact: true })).toBeVisible()
  await tabs.getByRole('tab', { name: 'Registration & risk' }).click()
  await expect(page.locator('#reg-gift')).toHaveValue('12.5')
  await tabs.getByRole('tab', { name: 'Advanced settings' }).click()
  await expect.poll(() => requests.includes('/admin/settings')).toBe(true)
  await expect(page.getByRole('tabpanel')).toHaveCount(1)
})

test('高级配置跳转专用表单，保存后刷新摘要并保留后续草稿', async ({ page }) => {
  await prepare(page)
  let credit = 0
  let listReads = 0
  // 此例的写操作也完全在内存接口桩中完成。
  await page.route('**/admin/settings/registration_policy', (route) => route.fulfill({
    json: { value: { new_user_credit_micro: credit } },
  }))
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'POST') {
      credit = route.request().postDataJSON().value.new_user_credit_micro
      await route.fulfill({ json: { ok: true } })
    } else {
      listReads++
      await route.fulfill({ json: { data: [{ key: 'registration_policy', value: { new_user_credit_micro: credit }, is_secret: false, updated_at: null }] } })
    }
  })
  await page.goto('/admin/settings')
  await page.getByRole('tab', { name: 'Advanced settings' }).click()
  await page.getByRole('article', { name: 'Registration & risk' }).getByRole('button').click()
  await expect(page.getByRole('tab', { name: 'Registration & risk' })).toHaveAttribute('aria-selected', 'true')
  const initialReads = listReads
  await page.locator('#reg-gift').fill('12.5')
  await page.getByRole('tabpanel').getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => credit).toBe(12500000)
  await expect(page.locator('#reg-gift')).toHaveValue('12.5')
  await expect.poll(() => listReads).toBeGreaterThan(initialReads)
  await page.locator('#reg-gift').fill('25')
  await page.getByRole('tab', { name: 'Advanced settings' }).click()
  await page.getByRole('article', { name: 'Registration & risk' }).getByRole('button').click()
  await expect(page.locator('#reg-gift')).toHaveValue('25')
})

test('窄屏导航直接显示当前设置入口，页签可定位且页面不横向溢出', async ({ page }) => {
  await prepare(page, ['*'], 'zh-CN')
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto('/admin/settings')
  await page.getByRole('button', { name: '打开导航' }).click()
  const dialog = page.getByRole('dialog')
  const current = dialog.locator('nav [aria-current=page]')
  await expect(current).toHaveAttribute('href', '/admin/settings')
  await expect(current).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole('searchbox')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  const tabs = page.getByRole('tablist')
  await tabs.getByRole('tab').first().focus()
  await page.keyboard.press('End')
  await expect(tabs.getByRole('tab').last()).toBeFocused()
  const last = await tabs.getByRole('tab').last().boundingBox()
  const list = await tabs.boundingBox()
  expect(last!.x + last!.width).toBeLessThanOrEqual(list!.x + list!.width + 1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: 'test-results/interaction-mobile.png', fullPage: true, animations: 'disabled' })
})

test('已有模型可搜索、联想和勾选，筛选保留已选项，中文确认不误加标签', async ({ page }) => {
  await prepare(page, ['*'], 'zh-CN')
  await page.route('**/admin/models', (route) => route.fulfill({ json: { data: [
    { model_name: 'gpt-demo', vendor: 'OpenAI', pricing_mode: 'ratio' },
    { model_name: 'claude-demo', vendor: 'Anthropic', pricing_mode: 'ratio' },
  ] } }))
  await page.goto('/admin/channels')
  await page.getByRole('button', { name: '路由诊断', exact: true }).click()
  const model = page.locator('#diag-model')
  await expect(page.locator('#diag-ingress')).toBeFocused()
  await model.fill('gpt')
  await expect(page.getByRole('listbox').getByRole('option')).toHaveCount(1)
  await expect(page.getByRole('listbox').getByRole('option')).toContainText('gpt-demo')
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).last().click()
  await page.getByRole('button', { name: '新建渠道', exact: true }).first().click()
  const create = channelCreatePanel(page)
  await toModelsStep(create)
  const search = page.getByRole('searchbox', { name: '从已配定价的模型中选择' })
  await search.fill('openai')
  await page.getByRole('checkbox', { name: 'gpt-demo', exact: true }).check()
  await expect(page.getByRole('checkbox', { name: 'claude-demo', exact: true })).toHaveCount(0)
  await search.fill('anthropic')
  await page.getByRole('checkbox', { name: 'claude-demo', exact: true }).check()
  await search.fill('')
  await expect(page.getByRole('checkbox', { name: 'gpt-demo', exact: true })).toBeChecked()
  const manual = page.locator('#d-models')
  await manual.fill('自定义')
  await manual.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true })
  await expect(manual).toHaveValue('自定义')
  await expect(page.getByRole('button', { name: '移除 自定义', exact: true })).toHaveCount(0)
  await manual.fill('custom-a，custom-b')
  await manual.press('Enter')
  await expect(manual).toHaveValue('')
  await expect(create).toContainText('custom-a')
  await expect(create).toContainText('custom-b')
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  const queries: string[] = []
  await page.route('**/admin/models?*', (route) => {
    queries.push(new URL(route.request().url()).search)
    return route.fulfill({ json: { data: [], total: 0, unpriced: 0 } })
  })
  await page.goto('/admin/pricing')
  const modelSearch = page.locator('#m-search')
  await modelSearch.fill('anthropic')
  await expect(page.getByRole('listbox').getByRole('option')).toHaveCount(1)
  await expect(page.getByRole('listbox').getByRole('option')).toContainText('claude-demo')
  await modelSearch.fill('claude-demo')
  await modelSearch.press('Enter')
  await expect.poll(() => queries.at(-1)).toContain('q=claude-demo')
  await modelSearch.fill('')
  await expect.poll(() => queries.at(-1)).toBe('?limit=10&offset=0')
})

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
  test(`价格分组${viewport.width}：默认每页10条，真实总数与分页常驻，表格内部滚动`, async ({ page }) => {
    await prepare(page, ['*'], 'zh-CN')
    await page.setViewportSize(viewport)
    const hits: string[] = []
    await page.route('**/admin/groups?*', async (route) => {
      const url = new URL(route.request().url())
      hits.push(url.search)
      const offset = Number(url.searchParams.get('offset'))
      const limit = Number(url.searchParams.get('limit'))
      const data = Array.from({ length: Math.min(limit, 45 - offset) }, (_, i) => ({
        group_code: `group-${offset + i + 1}`, group_ratio: '1.5', description: 'group fixture',
        user_count: 0, channel_count: 2, pools: ['default'], is_default: false, self_select: false,
      }))
      await route.fulfill({ json: { data, total: 45 } })
    })
    await page.goto('/admin/groups')
    const rows = page.locator('tbody tr')
    const pager = page.getByRole('navigation', { name: '分页' })
    await expect(rows).toHaveCount(10)
    await expect(page.getByRole('main').getByText('共 45 条', { exact: true })).toBeVisible()
    await expect(pager).toContainText('1–10 / 共 45')
    await expect(pager).toBeInViewport({ ratio: 1 })
    expect(hits).toEqual(['?limit=10&offset=0'])
    const table = page.getByRole('table')
    expect(await table.evaluate((el) => el.parentElement!.scrollHeight > el.parentElement!.clientHeight)).toBe(true)
    await table.evaluate((el) => { el.parentElement!.scrollTop = 300 })
    await expect(page.getByRole('columnheader', { name: '分组码' })).toBeInViewport({ ratio: 1 })
    await expect(pager).toBeInViewport({ ratio: 1 })
    await pager.getByRole('button', { name: '下一页' }).click()
    await expect(rows.first()).toContainText('group-11')
    expect(hits.at(-1)).toBe('?limit=10&offset=10')
    expect(await table.evaluate((el) => el.parentElement!.scrollTop)).toBe(0)
    await pager.getByRole('button', { name: '5', exact: true }).click()
    await expect(rows).toHaveCount(5)
    await expect(pager).toContainText('41–45 / 共 45')
    await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled()
    await expect(pager).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight + 1)).toBe(true)
    await pager.getByRole('button', { name: '1', exact: true }).click()
    await expect(rows).toHaveCount(10)
    await page.screenshot({ path: `test-results/groups-pagination-${viewport.width}.png`, animations: 'disabled' })
  })
}

test('列表分页：服务端按 limit/offset 与筛选取页，页宽切换保留选择，筛选复位并只勾本页', async ({ page }) => {
  await prepare(page, ['*'], 'zh-CN')
  const channel = (i: number) => ({
    id: i + 1, name: `ch-${i + 1}`, provider: i % 3 === 0 ? 'anthropic' : 'openai', api_base: null, status: 1, priority: 1,
    models: ['gpt-5'], keys: [], settings: null, pools: ['default'], pool_members: [], cost_milli: 1000, last_test: null,
  })
  const channels = Array.from({ length: 45 }, (_, i) => channel(i))
  const channelHits: string[] = []
  // 接口桩按真实契约：q / provider 过滤后再按 limit/offset 切片，total / enabled 为过滤集计数
  await page.route('**/admin/channels?*', (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    const url = new URL(route.request().url())
    channelHits.push(url.search)
    const q = url.searchParams.get('q')?.toLowerCase() ?? ''
    const provider = url.searchParams.get('provider')
    const hit = channels.filter((c) => (q === '' || c.name.includes(q)) && (!provider || c.provider === provider))
    const offset = Number(url.searchParams.get('offset') ?? 0)
    const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : hit.length
    return route.fulfill({ json: { data: hit.slice(offset, offset + limit), total: hit.length, enabled: hit.filter((c) => c.status === 1).length } })
  })
  await page.goto('/admin/channels')
  const rows = page.locator('tbody tr')
  const pager = page.getByRole('navigation', { name: '分页' })
  await expect(rows).toHaveCount(10)
  await expect(pager).toContainText('1–10 / 共 45')
  await expect(page.getByRole('main')).toContainText('共 45 条 · 45 启用')
  expect(channelHits.at(-1)).toBe('?limit=10&offset=0')
  await page.screenshot({ path: 'test-results/pagination-channels.png', fullPage: true, animations: 'disabled' })
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect(rows.first()).toContainText('ch-11')
  expect(channelHits.at(-1)).toBe('?limit=10&offset=10')
  await pager.getByRole('button', { name: '5', exact: true }).click()
  await expect(rows).toHaveCount(5)
  await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled()
  // 表头全选只勾本页；换页宽后选择保留，正在看的行仍在视野内
  await page.getByRole('checkbox', { name: '全选本页' }).check()
  await expect(page.getByRole('toolbar', { name: '已选 5 项' })).toBeVisible()
  await pager.getByLabel('每页条数').selectOption('50')
  await expect(rows).toHaveCount(45)
  await expect(pager.getByRole('button', { name: '1', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('toolbar', { name: '已选 5 项' })).toBeVisible()
  // 筛选一变回到第一页并带到接口
  await pager.getByLabel('每页条数').selectOption('20')
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect(pager).toContainText('21–40 / 共 45')
  await page.locator('#ch-provider').selectOption('openai')
  await expect(pager).toContainText('1–20 / 共 30')
  expect(channelHits.at(-1)).toBe('?limit=20&offset=0&provider=openai')
  // 结果不满一页：分页条仍在（页宽切换器是"每页看多少"的唯一入口），只是翻不动
  await page.locator('#ch-provider').selectOption('anthropic')
  await expect(rows).toHaveCount(15)
  await expect(pager).toContainText('1–15 / 共 15')
  await expect(pager.getByLabel('每页条数')).toBeVisible()
  await expect(pager.getByRole('button', { name: '上一页' })).toBeDisabled()
  await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled()
  // 搜索回车才提交：q 一起带到接口，关键词与协议过滤组合
  await page.getByPlaceholder('按名称或地址搜索').fill('ch-4')
  await page.getByPlaceholder('按名称或地址搜索').press('Enter')
  await expect(rows).toHaveCount(3)
  expect(channelHits.at(-1)).toBe('?limit=20&offset=0&q=ch-4&provider=anthropic')
  await page.getByRole('button', { name: '清空筛选' }).first().click()
  await expect(rows).toHaveCount(20)

  const hits: string[] = []
  await page.route('**/admin/users?*', (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    const url = new URL(route.request().url())
    hits.push(url.search)
    const offset = Number(url.searchParams.get('offset'))
    const limit = Number(url.searchParams.get('limit'))
    const total = url.searchParams.get('q') ? 3 : 53
    const data = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({
      id: offset + i + 1, username: `user-${offset + i + 1}`, email: null, role: 1, status: 1, balance_micro: 0, admin_role_id: null, price_multiplier: '1',
    }))
    return route.fulfill({ json: { total, data } })
  })
  await page.goto('/admin/users')
  await expect(rows).toHaveCount(10)
  await expect(pager).toContainText('1–10 / 共 53')
  await pager.getByRole('button', { name: '5', exact: true }).click()
  await expect(rows).toHaveCount(10)
  await expect(rows.first()).toContainText('user-41')
  expect(hits.at(-1)).toBe('?limit=10&offset=40')
  // 换页宽对齐到新页宽：第 41 行仍在 1–50 里
  await pager.getByLabel('每页条数').selectOption('50')
  await expect(rows).toHaveCount(50)
  await expect(pager).toContainText('1–50 / 共 53')
  expect(hits.at(-1)).toBe('?limit=50&offset=0')
  // 一页 50 行：超出的部分在表格内滚动，分页条不被推出视口
  const overflow = await page.locator('table').evaluate((el) => {
    const wrap = el.parentElement as HTMLElement
    return wrap.scrollHeight - wrap.clientHeight
  })
  expect(overflow).toBeGreaterThan(0)
  await expect(pager).toBeInViewport()
  await expect(page.getByRole('columnheader', { name: '用户名' })).toBeInViewport()
  await page.screenshot({ path: 'test-results/pagination-scroll.png', animations: 'disabled' })
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect(rows).toHaveCount(3)
  expect(hits.at(-1)).toBe('?limit=50&offset=50')
  // 搜索词一变回到第一页
  await page.getByLabel('搜索用户名 / 邮箱（回车）').fill('user')
  await page.getByLabel('搜索用户名 / 邮箱（回车）').press('Enter')
  await expect(rows).toHaveCount(3)
  await expect.poll(() => hits.at(-1)).toBe('?limit=50&offset=0&q=user')
  await expect(pager).toContainText('1–3 / 共 3')
  // 空结果由空态占位，这时才不画分页条
  await page.route('**/admin/users?*', (route) => route.request().isNavigationRequest()
    ? route.fallback()
    : route.fulfill({ json: { total: 0, data: [] } }))
  await page.getByLabel('搜索用户名 / 邮箱（回车）').fill('nobody')
  await page.getByLabel('搜索用户名 / 邮箱（回车）').press('Enter')
  await expect(page.getByText('没有匹配的结果')).toBeVisible()
  await expect(pager).toHaveCount(0)
})

test('分页与筛选在地址里：刷新、深链、后退都回到原来那一页，翻页不堆历史', async ({ page }) => {
  await prepare(page, ['*'], 'zh-CN')
  const hits: string[] = []
  await page.route('**/admin/users?*', (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    const url = new URL(route.request().url())
    hits.push(url.search)
    const offset = Number(url.searchParams.get('offset'))
    const limit = Number(url.searchParams.get('limit'))
    const q = url.searchParams.get('q')
    const total = q ? 3 : 53
    const data = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({
      id: offset + i + 1, username: `${q ?? 'user'}-${offset + i + 1}`, email: null, role: 1, status: 1, balance_micro: 0, admin_role_id: null, price_multiplier: '1',
    }))
    return route.fulfill({ json: { total, data } })
  })
  const rows = page.locator('tbody tr')
  const pager = page.getByRole('navigation', { name: '分页' })
  const input = page.getByLabel('搜索用户名 / 邮箱（回车）')
  // 地址栏里的 search（不关心参数顺序）
  const address = () => Object.fromEntries(new URL(page.url()).searchParams)

  // 深链直达第三页：只发一次请求，且就是第三页的
  await page.goto('/admin/users?page=3')
  await expect(rows.first()).toContainText('user-21')
  expect(hits).toEqual(['?limit=10&offset=20'])
  // 刷新仍在第三页
  await page.reload()
  await expect(rows.first()).toContainText('user-21')
  expect(hits.at(-1)).toBe('?limit=10&offset=20')
  // 换页宽写进地址并对齐页码（第 21 行落在 1–50 里 → 第一页，page 不写）
  await pager.getByLabel('每页条数').selectOption('50')
  await expect(rows).toHaveCount(50)
  await expect.poll(address).toEqual({ limit: '50' })
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect(rows).toHaveCount(3)
  await expect.poll(address).toEqual({ limit: '50', page: '2' })
  // 搜索：q 与 page 同一次导航更新——只按"新词 + 第一页"请求一次；输入框显示提交的词
  const before = hits.length
  await input.fill('abc')
  await input.press('Enter')
  await expect(rows.first()).toContainText('abc-1')
  expect(hits.slice(before)).toEqual(['?limit=50&offset=0&q=abc'])
  await expect.poll(address).toEqual({ limit: '50', q: 'abc' })
  await expect(input).toHaveValue('abc')
  // 翻页是 replace、筛选是 push：后退一步越过所有翻页，直接回到筛选前的最后状态，输入框跟着地址清空
  await page.goBack()
  await expect.poll(address).toEqual({ limit: '50', page: '2' })
  await expect(rows.first()).toContainText('user-51')
  await expect(input).toHaveValue('')
  // 地址里乱写的页宽不在档位内 → 当没写，按缺省 10 请求
  await page.goto('/admin/users?limit=37&page=2')
  await expect(rows.first()).toContainText('user-11')
  expect(hits.at(-1)).toBe('?limit=10&offset=10')
  // 原先显式选择的 20 条仍有效；切回默认 10 条会移除 limit，保留当前起始行。
  await page.goto('/admin/users?limit=20&page=2')
  await expect(rows).toHaveCount(20)
  await expect(rows.first()).toContainText('user-21')
  await page.reload()
  await expect(pager.getByLabel('每页条数')).toHaveValue('20')
  await pager.getByLabel('每页条数').selectOption('10')
  await expect(rows).toHaveCount(10)
  await expect(rows.first()).toContainText('user-21')
  await expect.poll(address).toEqual({ page: '3' })
})

for (const [path, endpoint] of [
  ['/admin/users', '/admin/users'], ['/admin/keys', '/admin/keys'],
  ['/admin/channels', '/admin/channels'], ['/admin/pricing', '/admin/models'],
  ['/admin/groups', '/admin/groups'], ['/admin/pools', '/admin/pools'],
  ['/admin/roles', '/admin/roles'], ['/admin/rules', '/admin/pricing/rules'],
  ['/admin/plans', '/admin/plans'], ['/admin/codes', '/admin/redemptions'],
  ['/portal/keys', '/api/me/keys'], ['/portal/teams', '/api/teams'],
  ['/admin/logs', '/admin/logs'], ['/admin/audit', '/admin/audit'],
  ['/portal/ledger', '/api/me/ledger'],
] as const) {
  test(`列表默认每页10条：${path}`, async ({ page }) => {
    await prepare(page, ['*'], 'zh-CN')
    const hits: URL[] = []
    await page.route(`**${endpoint}?*`, (route) => {
      hits.push(new URL(route.request().url()))
      return route.fulfill({ json: { data: [], total: 0, enabled: 0, unpriced: 0, has_more: false, next_before: null } })
    })
    await page.goto(path)
    await expect.poll(() => hits.length).toBeGreaterThan(0)
    expect(hits[0].searchParams.get('limit')).toBe('10')
    expect(Number(hits[0].searchParams.get('offset') ?? 0)).toBe(0)
    await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0)
  })
}

test('长页面向下滚动后打开抽屉，粘性侧栏与厂商栏不脱锚截断且背景滚动锁定', async ({ page }) => {
  await prepare(page, ['*'], 'zh-CN')
  await page.setViewportSize({ width: 1440, height: 900 })
  const models = Array.from({ length: 12 }, (_, i) => ({
    model: `claude-demo-${i + 1}`,
    display_name: `Claude Demo ${i + 1}`,
    vendor: 'Anthropic',
    mode: 'ratio',
    model_ratio: '1.5',
    completion_ratio: '5',
    cache_ratio: '0.1',
    cache_write_ratio: '1.25',
    audio_ratio: '1',
    audio_completion_ratio: '1',
    image_ratio: '1',
    per_call_price_micro: null,
    groups: ['default'],
    capabilities: { tools: true, reasoning: true },
    context_window: 200_000,
    max_output: 8192,
  }))
  const groups = [{ code: 'default', name: '默认分组', ratio: '1', is_default: true }]
  await page.route('**/api/pricing/stats*', (route) => route.fulfill({
    json: {
      total: models.length,
      capabilities: ['tools', 'reasoning'],
      has_context: true,
      vendors: [{ vendor: 'anthropic', count: models.length }],
      vendors_page: { total: 1, limit: 20, offset: 0, has_more: false, next_offset: null },
      pricing_epoch: 4,
    },
  }))
  await page.route(/\/api\/pricing(?:\?|$)/, (route) => route.fulfill({
    json: {
      models,
      groups,
      total: models.length,
      limit: 24,
      offset: 0,
      has_more: false,
      next_offset: null,
      groups_page: { total: 1, limit: 20, offset: 0, has_more: false, next_offset: null },
      pricing_epoch: 4,
    },
  }))
  await page.route('**/api/me/groups*', (route) => route.fulfill({ json: { current: 'default', data: [{ code: 'default' }] } }))
  await page.goto('/portal/models')
  await expect(page.locator('article[data-model]')).toHaveCount(12)
  await page.evaluate(() => window.scrollTo(0, 400))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(350)
  await page.locator('article[data-model]').nth(5).getByRole('button', { name: '调用示例' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  const lockedScrollY = await page.evaluate(() => window.scrollY)
  expect(lockedScrollY).toBeGreaterThanOrEqual(350)
  const sidebarRect = await page.locator('#app-navigation').evaluate((el) => el.getBoundingClientRect().toJSON())
  expect(sidebarRect.top).toBe(0)
  expect(Math.abs(sidebarRect.bottom - 900)).toBeLessThanOrEqual(1)
  const vendorRect = await page.getByRole('navigation', { name: '模型厂商' }).evaluate((el) => el.getBoundingClientRect().toJSON())
  expect(vendorRect.top).toBeGreaterThan(0)
  expect(vendorRect.top).toBeLessThan(200)
  await page.mouse.move(400, 450)
  await page.mouse.wheel(0, 300)
  await page.waitForTimeout(100)
  expect(await page.evaluate(() => window.scrollY)).toBe(lockedScrollY)
  await page.screenshot({ path: 'test-results/drawer-sticky-sidebar.png', animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveCSS('overflow-y', 'hidden')
})
