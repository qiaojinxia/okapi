import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { channelCreatePanel, gotoStep, nextStep, previousStep, toModelsStep } from './channel-steps'

type Json = Record<string, unknown>
const usage = { timezone: 'America/Los_Angeles', usage: {
  window_start: '2026-10-01T07:00:00Z', window_end: '2026-10-02T07:00:00Z',
  requests: 12, tokens: 456, cost_micro: 1_234_567, unknown_cost_requests: 0,
}, token_usage: { tokens: 456, window_start: null, window_end: null },
  cost_usage: { cost_micro: 1_234_567, window_start: null, window_end: null }, quotas: [] }
const channel = { id: 42, name: 'controlled-channel', provider: 'openai', api_base: 'https://api.openai.com/v1',
  status: 1, priority: 0, models: ['mock-model'], keys: [], pools: ['default'], pool_members: [],
  cost_milli: 1000, last_test: null, last_balance: null,
  settings: { extensions: {}, proxy_url: 'http://proxy.example:3128', account_control: {
    usage: { period: 'day', requests: 20, tokens: 10000, cost_micro: 1_234_567 },
  } },
}
const providerMetadata = { data: [
  { id: 'openai', default_base: 'https://api.openai.com/v1', account: { quota: false, refresh: false, subscription: null } },
  { id: 'openai_compat', default_base: 'https://api.openai.com/v1', account: { quota: false, refresh: false, subscription: null } },
  { id: 'anthropic', default_base: 'https://api.anthropic.com/v1', account: { quota: false, refresh: false, subscription: null } },
  { id: 'azure', account: { quota: false, refresh: false, subscription: null } },
  { id: 'gemini', default_base: 'https://generativelanguage.googleapis.com/v1beta', account: { quota: false, refresh: false, subscription: null } },
  { id: 'bedrock', account: { quota: false, refresh: false, subscription: null } },
  { id: 'vertex', account: { quota: false, refresh: false, subscription: null } },
  { id: 'custom_pass', account: { quota: false, refresh: false, subscription: null } },
  { id: 'anthropic_max', default_base: 'https://api.anthropic.com/v1', account: { authorization: { code_format: 'code_state', access_token_prefix: 'sk-ant-oat', account_id_required: false, import_profile: { name: 'claude-code', mode: 'mimic', revision: '2.1.290' } }, quota: true, refresh: true, subscription: { quota_scope: 'session', window_secs: 18000, quota_windows: [18000, 604800] } } },
  { id: 'codex', default_base: 'https://chatgpt.com/backend-api/codex', account: { authorization: { code_format: 'callback_url', access_token_prefix: null, account_id_required: true }, quota: true, refresh: true, subscription: { quota_scope: 'total', window_secs: null, quota_windows: [18000, 604800] } } },
] }
async function prepare(page: Page, rows: Json[] = []) {
  await page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'controls-ui-fixture')
    localStorage.setItem('okapi.lang', 'zh-CN')
  })
  await page.route('**/*', async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname
    if (request.isNavigationRequest()) return route.fulfill({
      path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html',
    })
    if (/^\/(api|admin|auth)\//.test(path)) {
      expect(request.method(), `unmocked write: ${path}`).toBe('GET')
      return route.fulfill({ json: path === '/api/me' ? {
        user_id: 1, key_id: 1, group: 'default', balance_micro: 10_000_000, role: 100, permissions: ['*'],
      } : path === '/api/notice' ? { notice: null }
        : path === '/admin/channels/providers' ? providerMetadata
        : path === '/admin/channels' ? { data: rows, total: rows.length, enabled: rows.length }
        : path === '/admin/pools' ? { data: [poolRow('default')], total: 1 }
        : path === '/admin/channels/42/usage' ? usage
        : path.startsWith('/admin/settings/') ? { value: null } : { data: [] } })
    }
    return route.continue()
  })
  await page.goto('/admin/channels')
}
async function newChannel(page: Page, provider = 'openai', expandLimits = true) {
  await prepare(page)
  await page.getByRole('button', { name: '新建渠道', exact: true }).first().click()
  const drawer = channelCreatePanel(page)
  await expect(drawer.locator(':focus')).toHaveCount(1)
  await drawer.locator('#d-name').fill('new-controlled-channel')
  await drawer.locator('#d-provider').selectOption(provider)
  // 第一步：API key 渠道在这里填凭证；订阅账号走浏览器登录，没有凭证可填（登录是最后一步）
  if (!['anthropic_max', 'codex'].includes(provider)) await drawer.locator('#d-cred').fill('mock-api-key')
  await nextStep(drawer)
  await drawer.locator('#d-models').fill('mock-model')
  await drawer.locator('#d-models').press('Enter')
  if (expandLimits) await drawer.locator('#channel-limits > summary').click()
  return drawer
}

test('API channels have usage caps and common controls but no subscription fields, and submit validated concurrency and pause settings', async ({ page }) => {
  const drawer = await newChannel(page)
  let saved: Json | undefined
  await page.route('**/admin/channels', async (route) => {
    if (route.request().method() === 'GET') return route.fallback()
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { channel_id: 42, channel_key_id: 7 } })
  })
  await expect(drawer.locator('#d-provider option[value="anthropic_max"]')).toHaveText('Claude Code（订阅）')
  await expect(drawer.locator('#d-provider option[value="codex"]')).toHaveText('Codex（订阅）')
  // 额度上限任何渠道都有（成本 / Token）；上游窗口百分比和授权续期只属于订阅渠道，已停用的旧字段不再出现
  for (const id of ['channel-quota-limits', 'channel-limit-cost', 'channel-cost-period', 'channel-limit-tokens', 'channel-token-period']) {
    await expect(drawer.locator(`#${id}`)).toHaveCount(1)
  }
  for (const id of ['channel-quota-18000', 'channel-quota-604800', 'channel-authorization-options', 'channel-quota-threshold', 'channel-limit-requests', 'channel-usage-period']) {
    await expect(drawer.locator(`#${id}`)).toHaveCount(0)
  }
  await expect(drawer.locator('[data-slot="channel-upstream-limits"]')).toHaveCount(0)
  const submit = drawer.getByRole('button', { name: '新建', exact: true })
  await drawer.locator('#d-concurrency').fill('2147483648')
  await expect(submit).toBeDisabled()
  await drawer.locator('#d-concurrency').fill('2')
  for (const bad of ['0', '1.5', '21', '']) {
    await drawer.locator('#channel-failure_threshold').fill(bad)
    await expect(submit).toBeDisabled()
    await expect(drawer.locator('#channel-failure_threshold')).toHaveAttribute('aria-invalid', 'true')
  }
  await drawer.locator('#channel-failure_threshold').fill('4')
  await drawer.locator('#channel-rate_limit_cooldown_secs').fill('300')
  await drawer.locator('#channel-failure_cooldown_secs').fill('90')
  await submit.click()
  await expect.poll(() => saved).toMatchObject({ max_concurrency: 2, settings: { account_control: {
    failure_threshold: 4, rate_limit_cooldown_secs: 300, failure_cooldown_secs: 90,
  } } })
  expect((saved!.settings as Json).account_control).not.toHaveProperty('usage')
})

test('any channel can cap its recorded cost and tokens, each with its own period', async ({ page }) => {
  const drawer = await newChannel(page, 'openai', false)
  let saved: Json | undefined
  await page.route('**/admin/channels', async (route) => {
    if (route.request().method() === 'GET') return route.fallback()
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { channel_id: 42, channel_key_id: 7 } })
  })
  const summary = drawer.locator('#channel-quota-limits > summary')
  await expect(summary).toContainText('额度上限')
  await expect(summary).toContainText('未设上限')
  await summary.click()
  const submit = drawer.getByRole('button', { name: '新建', exact: true })
  await expect(submit).toBeEnabled()
  // 金额不四舍五入：0、负数、超过 6 位小数、超出安全整数的都拒绝
  for (const bad of ['0', '-1', 'abc', '1.2345678', '9007199254.740993']) {
    await drawer.locator('#channel-limit-cost').fill(bad)
    await expect(drawer.locator('#channel-limit-cost')).toHaveAttribute('aria-invalid', 'true')
    await expect(submit).toBeDisabled()
  }
  // 折起来错误仍然看得见
  await summary.click()
  await expect(drawer.getByRole('alert')).toContainText('成本上限请输入')
  await summary.click()
  await drawer.locator('#channel-limit-cost').fill('12.5')
  await expect(drawer.getByRole('alert')).toHaveCount(0)
  await drawer.locator('#channel-cost-period').selectOption('month')
  await drawer.locator('#channel-limit-tokens').fill('2000000')
  await drawer.locator('#channel-token-period').selectOption('day')
  await expect(summary).toContainText('成本 ≤ $12.5（每月） · Token ≤ 2000000（每日）')
  // 新建时还没有账单，不显示已记录的用量
  await expect(drawer.locator('[data-slot="channel-cost-used"]')).toHaveCount(0)
  await submit.click()
  await expect.poll(() => saved).toMatchObject({ settings: { account_control: {
    local_cost: { cap_micro: 12_500_000, period: 'month' }, local_tokens: { cap: 2_000_000, period: 'day' },
  } } })
})

test('a capped channel shows used against cap in its list row and in the drawer, and emptying the field removes the cap', async ({ page }) => {
  const account_control = { local_cost: { cap_micro: 5_000_000, period: 'month' }, local_tokens: { cap: 1000, period: 'total' } }
  await prepare(page, [{ ...channel, settings: { account_control } }])
  const asked: string[] = []
  await page.route('**/admin/channels/42/usage*', (route) => {
    asked.push(new URL(route.request().url()).search)
    return route.fulfill({ json: { timezone: usage.timezone, quotas: [],
      token_usage: { tokens: 456, window_start: null, window_end: null },
      cost_usage: { cost_micro: 1_234_567, window_start: '2026-11-01T07:00:00Z', window_end: '2099-12-01T08:00:00Z' } } })
  })
  let saved: Json | undefined
  await page.route('**/admin/channels/42', async (route) => {
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  // 列表行：各按自己的周期查一次，画成「已用 / 上限」
  const row = page.getByRole('row').filter({ hasText: channel.name })
  await expect(row.getByRole('progressbar', { name: '成本 · 每月上限用量' })).toHaveAttribute('aria-valuenow', '24')
  await expect(row.getByRole('progressbar', { name: 'Token · 累计上限用量' })).toHaveAttribute('aria-valuenow', '45')
  await expect(row.locator('[data-slot="cap-meter"]')).toHaveCount(2)
  await expect(row.locator('[data-slot="cap-meter"]').first()).toContainText('$1.23 / $5.00')
  await expect(row.locator('[data-slot="cap-meter"]').nth(1)).toContainText('456 / 1000')
  expect(asked[0]).toBe('?token_period=total&cost_period=month')
  const drawer = await openScheduling(page)
  const summary = drawer.locator('#channel-quota-limits > summary')
  await expect(summary).toContainText('成本 ≤ $5（每月） · Token ≤ 1000（累计）')
  await summary.click()
  await expect(drawer.locator('#channel-limit-cost')).toHaveValue('5')
  await expect(drawer.locator('#channel-cost-period')).toHaveValue('month')
  await expect(drawer.locator('[data-slot="channel-cost-used"]')).toHaveText('该周期已记录 US$1.23')
  await expect(drawer.locator('[data-slot="channel-tokens-used"]')).toHaveText('该周期已记录 456 Token')
  // 换个周期预览：按新周期重新查
  await drawer.locator('#channel-cost-period').selectOption('day')
  await expect.poll(() => asked.at(-1)).toBe('?token_period=total&cost_period=day')
  await drawer.locator('#channel-limit-cost').fill('')
  await drawer.getByRole('button', { name: '保存', exact: true }).last().click()
  await expect.poll(() => saved).toMatchObject({ settings: { account_control: { local_cost: null, local_tokens: { cap: 1000, period: 'total' } } } })
})

test('a channel that has reached its cost cap says so in the list row, with when it comes back', async ({ page }) => {
  const account_control = { local_cost: { cap_micro: 5_000_000, period: 'day' } }
  await prepare(page, [{ ...channel, settings: { account_control } }])
  await page.route('**/admin/channels/42/usage*', (route) => route.fulfill({ json: { timezone: usage.timezone, quotas: [],
    token_usage: { tokens: 456, window_start: null, window_end: null },
    cost_usage: { cost_micro: 5_000_001, window_start: new Date(Date.now() - 3_600_000).toISOString(),
      window_end: new Date(Date.now() + 3 * 3_600_000 + 30 * 60_000).toISOString() } } }))
  const row = page.getByRole('row').filter({ hasText: channel.name })
  const meter = row.locator('[data-slot="cap-meter"]')
  await expect(meter).toHaveCount(1)
  await expect(row.getByRole('progressbar', { name: '成本 · 每日上限用量' })).toHaveAttribute('aria-valuenow', '100')
  await expect(meter).toContainText(/已满，3小时\d+分后恢复/)
})

test('the row menu opens a channel straight at its usage caps, already expanded', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: {} }])
  const row = page.getByRole('row').filter({ hasText: channel.name })
  await row.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '额度上限', exact: true }).click()
  const quick = page.getByRole('dialog')
  await expect(quick.getByRole('button', { name: '转到完整配置' })).toBeVisible()
  await expect(quick.locator('#channel-quota-limits')).toHaveAttribute('open', '')
  await expect(quick.locator('#channel-limit-cost')).toBeVisible()
  await expect(quick.locator('[data-slot="channel-cost-used"]')).toHaveText('该周期已记录 US$1.23')
  await quick.getByRole('button', { name: '取消', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  // 普通的「编辑」照旧从接入信息开始，额度上限是折着的
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(drawer.getByRole('tab', { name: '接入信息', exact: true })).toHaveAttribute('aria-selected', 'true')
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await expect(drawer.locator('#channel-quota-limits')).not.toHaveAttribute('open')
})

test('渠道工作区：额度快改只提交变化的本地上限，转页签保留未通过校验的输入', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: { account_control: { failure_threshold: 8, local_cost: { cap_micro: 2_000_000, period: 'day' } } } }])
  const saved: Json[] = []
  await page.route('**/admin/channels/42', route => {
    saved.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  const row = page.getByRole('row').filter({ hasText: channel.name })
  const open = async () => {
    await row.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '额度上限', exact: true }).click()
    return page.getByRole('dialog')
  }
  const quick = await open()
  await quick.locator('#channel-limit-cost').fill('4.2')
  await quick.getByRole('button', { name: '保存', exact: true }).click()
  await expect(quick).toHaveCount(0)
  expect(saved).toEqual([{ settings_patch: { account_control: { local_cost: { cap_micro: 4_200_000, period: 'day' } } } }])
  await open()
  await quick.locator('#channel-limit-cost').fill('bad')
  await quick.getByRole('button', { name: '转到完整配置' }).click()
  const full = page.locator('[data-slot="channel-edit-workspace"]')
  await expect(full.locator('#channel-limit-cost')).toHaveValue('bad')
  await expect(full.locator('footer').getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  expect(saved).toHaveLength(1)
})

test('subscription rows mark the configured percentage cap on the meter of that window only', async ({ page }) => {
  const nowSec = Math.floor(Date.now() / 1000)
  await prepare(page, [{ ...channel, provider: 'anthropic_max', settings: { account_control: { quota_limits: { '18000': 85 } } },
    keys: [{ ...keyRow(7), credential_kind: 1 }] }])
  await page.route('**/admin/channels/42/usage*', (route) => route.fulfill({ json: { timezone: usage.timezone, quotas: [{ key_id: 7, quota: {
    observed_at: nowSec, windows: [
      { name: 'five_hour', used_percent: 20, window_secs: 18000, resets_at: nowSec + 3600 },
      { name: 'seven_day', used_percent: 41, window_secs: 604800, resets_at: nowSec + 3 * 86400 },
    ] } }] } }))
  const row = page.getByRole('row').filter({ hasText: channel.name })
  await expect(row.locator('[data-slot="quota-meter"]')).toHaveCount(2)
  await expect(row.getByTitle('上限 85%')).toHaveCount(1)
  await expect(row.locator('[data-slot="quota-meter"]').first().getByTitle('上限 85%')).toHaveCount(1)
  // 没设成本 / Token 上限的渠道不多画仪表
  await expect(row.locator('[data-slot="cap-meter"]')).toHaveCount(0)
})

function poolRow(code: string) {
  return { pool_code: code, description: null, routing_strategy: 'priority_weighted',
    builtin: code === 'default', channel_count: 0, group_count: 0, key_count: 0 }
}
const keyRow = (id: number) => ({ id, status: 1, weight: 1, max_concurrency: null,
  cooldown_until: null, failed_count: 0, credential_kind: 0 })

async function openScheduling(page: Page) {
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await expect(drawer.locator(':focus')).toHaveCount(1)
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  return drawer
}

// 渠道池决定谁能调用这些模型，与模型同在一个页签
async function openPools(page: Page) {
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await expect(drawer.locator(':focus')).toHaveCount(1)
  await showPools(drawer)
  return drawer
}

async function showPools(drawer: ReturnType<Page['getByRole']>) {
  await drawer.getByRole('tab', { name: '模型与调度池', exact: true }).click()
  const section = drawer.locator('#channel-pools')
  if ((await section.getAttribute('open')) === null) {
    await section.locator('> summary').click()
  }
}

test('渠道调度纠错：逐项提示、跨页定位，名称必填，恢复原值后不重复提交', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(2)] }])
  const editor = await openScheduling(page)
  const footer = editor.locator('footer')
  const save = footer.getByRole('button', { name: '保存', exact: true })
  const fix = footer.getByRole('button', { name: '去修正' })
  const section = editor.locator('#channel-schedule-options > summary')
  const priority = editor.locator('#d-priority')
  const cost = editor.locator('#d-cost')
  const connection = editor.getByRole('tab', { name: '接入信息' })
  await expect(save).toBeDisabled()
  await section.click()
  await cost.fill('101')
  await expect(cost).toHaveAccessibleDescription('相对成本须为 0 至 100 的数字。')
  await expect(editor.getByRole('alert')).toHaveCount(1)
  await priority.fill('1.2')
  await expect(priority).toHaveAccessibleDescription('请输入有效的整数优先级。')
  await expect(editor.getByRole('alert')).toHaveCount(2)
  await section.click()
  await expect(section).toHaveAttribute('aria-expanded', 'false')
  await expect(editor.getByRole('alert')).toHaveCount(1)
  await connection.click()
  await expect(save).toBeDisabled()
  await expect(footer).toContainText('优先级需要修正')
  await fix.press('Enter')
  await expect(priority).toBeFocused()
  await priority.fill('0')
  await expect(footer).toContainText('相对成本需要修正')
  await cost.fill('1')
  await expect(fix).toHaveCount(0)
  await expect(save).toBeDisabled()
  await connection.click()
  const input = editor.locator('#d-name')
  await input.fill('  ')
  await expect(input).toHaveAccessibleDescription('请输入渠道名。')
  await editor.getByRole('tab', { name: '调度', exact: true }).click()
  await fix.click()
  await expect(input).toBeFocused()
  await input.fill(channel.name)
  await expect(save).toBeDisabled()
})

test('渠道重试成功替换旧错误，不遮挡保存操作；改名后显示新标题', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const rows = [{ ...channel, settings: {}, keys: [keyRow(2)] }]
  await prepare(page, rows)
  let attempts = 0
  await page.route('**/admin/channels/42', route => {
    if (++attempts === 1) return route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
    rows[0].name = route.request().postDataJSON().name
    return route.fulfill({ json: { ok: true } })
  })
  const editor = await openScheduling(page)
  await editor.getByRole('tab', { name: '接入信息' }).click()
  await editor.locator('#d-name').fill('new-channel-name')
  const save = editor.locator('footer').getByRole('button', { name: '保存', exact: true })
  const toasts = page.locator('[data-slot=toaster]')
  await save.click()
  await expect(toasts.getByRole('alert')).toContainText('服务内部错误')
  await expect(save).toBeEnabled()
  await save.click()
  await expect(toasts.getByRole('status')).toContainText('渠道设置已保存')
  await expect(toasts.getByRole('alert')).toHaveCount(0)
  await expect(page.locator('#channels-tabs-edit')).toContainText('new-channel-name')
  expect(attempts).toBe(2)
})

test('调度纠错定位到确实越界的额度窗口', async ({ page }) => {
  await prepare(page, [{ ...channel, provider: 'codex', settings: {}, keys: [{ ...keyRow(7), credential_kind: 1 }] }])
  const editor = await openScheduling(page)
  const section = editor.locator('#channel-quota-limits > summary')
  await section.click()
  const weekly = editor.locator('#channel-quota-604800')
  await weekly.fill('101')
  await expect(weekly).toHaveAttribute('aria-invalid', 'true')
  await expect(editor.locator('#channel-quota-18000')).toHaveAttribute('aria-invalid', 'false')
  await section.click()
  await editor.getByRole('tab', { name: '接入信息' }).click()
  await editor.getByRole('button', { name: '去修正' }).click()
  await expect(weekly).toBeFocused()
  await weekly.fill('75')
  await expect(editor.getByRole('button', { name: '去修正' })).toHaveCount(0)
})

for (const width of [320, 1440]) test(`编辑接入 ${width}px：名称优先、协议可复制，轮换操作与输入对齐`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 })
  const provider = width === 320 ? 'third_party_provider_with_a_long_unbroken_protocol_name' : channel.provider
  await prepare(page, [{ ...channel, provider, settings: {}, keys: [keyRow(2)] }])
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const panel = page.locator('[data-slot=channel-edit-workspace]').getByRole('tabpanel', { name: '接入信息' })
  await expect(panel.getByRole('heading', { name: '接入信息', exact: true })).toHaveCount(1)
  const name = panel.locator('#d-name')
  await expect(name).toBeEditable()
  expect(await name.evaluate(n => n.getBoundingClientRect().top - n.closest('[role=tabpanel]')!.getBoundingClientRect().top)).toBeLessThan(32)
  const protocol = panel.locator('input#d-provider[readonly]')
  await expect(protocol).toHaveAccessibleName('协议')
  await expect(protocol).toHaveAccessibleDescription('创建后不可更改')
  await expect(protocol).toHaveValue(provider)
  const value = panel.getByText(provider, { exact: true })
  await expect(value).toBeVisible()
  expect(await value.evaluate(n => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
  expect(await panel.evaluate(n => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
  await name.press('Tab')
  await expect(protocol).toBeFocused()
  expect(await protocol.evaluate((n: HTMLInputElement) => n.value.slice(n.selectionStart!, n.selectionEnd!))).toBe(provider)
  const credential = panel.getByLabel('轮换凭证', { exact: true })
  const rotate = panel.getByRole('button', { name: '轮换', exact: true })
  await expect(rotate).toBeDisabled()
  expect((await credential.boundingBox())!.y).toBeCloseTo((await rotate.boundingBox())!.y, 0)
  const options = panel.locator('#channel-connection-options')
  await expect(options).not.toHaveAttribute('open')
  await options.locator('summary').click()
  for (const control of [name, panel.locator('#d-base'), credential, rotate]) {
    await expect(control).toHaveCSS('height', width === 320 ? '44px' : '36px')
  }
})

test('渠道轮换期间输入只读，失败可改、重试成功清空', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(2)] }])
  const editor = await openScheduling(page)
  await editor.getByRole('tab', { name: '接入信息' }).click()
  const field = editor.locator('#d-cred')
  const rotate = editor.getByRole('button', { name: '轮换', exact: true })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const sent: string[] = []
  await page.route('**/admin/channels/42/credential', async route => {
    sent.push(route.request().postDataJSON().credential)
    await gate
    await route.fulfill(sent.length === 1 ? { status: 500, json: { error: { code: 'internal_error' } } } : { json: { ok: true } })
  })
  await field.fill('fixture-A')
  await rotate.click()
  await expect(field).not.toBeEditable()
  await expect(editor.getByRole('button', { name: '轮换中…' })).toBeDisabled()
  await field.press('b')
  await expect(field).toHaveValue('fixture-A')
  release()
  const failed = page.getByRole('alert').filter({ hasText: '服务内部错误' })
  await expect(failed).toBeVisible()
  await expect(field).toBeEditable()
  await expect(field).toHaveValue('fixture-A')
  await failed.getByRole('button', { name: '关闭' }).click()
  await field.fill('fixture-B')
  await rotate.click()
  await expect(field).toHaveValue('')
  expect(sent).toEqual(['fixture-A', 'fixture-B'])
})

for (const width of [320, 1440]) test(`渠道保存范围 ${width}px：主设置、独立草稿与提示互不遮挡`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 320 ? 720 : 900 })
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(2)] }])
  const requests: Json[] = []
  await page.route(/\/admin\/channels\/42(?:\/keys\/2)?$/, route => {
    requests.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  const editor = await openScheduling(page)
  const footer = editor.locator('footer')
  const close = footer.getByRole('button', { name: '关闭编辑' })
  const jump = footer.getByRole('button', { name: '去保存' })
  await editor.locator('#channel-schedule-options > summary').click()
  await editor.locator('#d-priority').fill('9')
  const options = editor.locator('#channel-key-options-2')
  await options.locator('summary').click()
  await editor.locator('#kw-2').fill('7')
  await options.locator('summary').click()
  await expect(options).not.toHaveAttribute('open')
  await editor.getByRole('tab', { name: '接入信息' }).click()
  const save = footer.getByRole('button', { name: '保存渠道设置' })
  await save.click()
  const receipt = page.getByRole('status').filter({ hasText: '渠道设置已保存' })
  await expect(receipt).toBeVisible()
  await expect(save).toBeDisabled()
  await expect(footer).toContainText('并发与权重尚未保存')
  await expect(editor.locator('aside')).not.toContainText('尚未保存')
  await expect.poll(async () => {
    const message = (await receipt.boundingBox())!
    const inset = width === 320 ? 12 : 20
    return Math.abs(width - message.x - message.width - inset) < 1 && Math.abs(message.y - inset) < 1
      && message.x >= inset && message.y + message.height <= (await footer.boundingBox())!.y
  }).toBe(true)
  await close.click({ trial: true })
  await jump.click()
  const localSave = options.getByRole('button', { name: '保存并发与权重' })
  await expect(localSave).toBeFocused()
  await expect(editor.locator('#kw-2')).toHaveValue('7')
  expect(requests).toHaveLength(1)
  expect(requests[0].priority).toBe(9)
  expect(requests[0]).not.toHaveProperty('weight')
  await localSave.press('Enter')
  await expect(jump).toHaveCount(0)
  expect(requests[1]).toEqual({ weight: 7 })
  const messages = page.locator('[data-slot=toaster]').getByRole('status')
  await expect(messages).toHaveCount(1)
  await expect(messages).toContainText('已保存：渠道设置、并发与权重')
  const dismiss = messages.getByRole('button', { name: '关闭', exact: true })
  await expect(dismiss).toHaveAccessibleDescription(/渠道设置.*并发与权重/)
  const back = page.getByRole('button', { name: '返回列表' })
  await back.focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  await expect(back).toBeFocused()
  await back.click({ trial: true })
  await dismiss.click()
  await expect(messages).toHaveCount(0)
  await expect(footer.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
})

test('渠道调度还原：恢复默认阈值、清空刚填的限额后不夹带账号控制', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(2)] }])
  const editor = await openScheduling(page)
  const save = editor.locator('footer').getByRole('button', { name: '保存', exact: true })
  const dirty = editor.locator('[data-slot=tab-dirty]')
  await editor.locator('#channel-limits > summary').click()
  const threshold = editor.locator('#channel-failure_threshold')
  await expect(threshold).toHaveValue('3')
  await threshold.fill('4')
  await expect(dirty).toBeVisible()
  await threshold.fill('3')
  await expect(save).toBeDisabled()
  await editor.locator('#channel-quota-limits > summary').click()
  const tokens = editor.locator('#channel-limit-tokens')
  await tokens.fill('2000')
  await expect(save).toBeEnabled()
  await tokens.fill('')
  await expect(dirty).toHaveCount(0)
  await editor.getByRole('tab', { name: '接入信息' }).click()
  await editor.locator('#d-name').fill('other')
  const url = '**/admin/channels/42'
  await page.route(url, route => route.fulfill({ json: { ok: true } }))
  const request = page.waitForRequest(url)
  await save.click()
  expect((await request).postDataJSON().settings).not.toHaveProperty('account_control')
  await expect(dirty).toHaveCount(0)
})

test('密钥参数 320px：上限不截断，双错逐项提示，折叠后先修权重', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  await prepare(page, [{ ...channel, settings: {}, keys: [{ ...keyRow(2), failed_count: 2 }] }])
  const editor = await openScheduling(page)
  const summary = editor.locator('#channel-key-options-2 > summary')
  const concurrency = editor.locator('#kc-2')
  const weight = editor.locator('#kw-2')
  const save = editor.locator('[data-channel-save=keys]')
  await summary.click()
  await expect(summary.locator('[data-slot=optional-summary]')).toHaveText('连续失败 2 次')
  await concurrency.fill('2147483647')
  await concurrency.press('Tab')
  await expect(weight).toBeFocused()
  await weight.fill('2147483647')
  await weight.press('Tab')
  await expect(save).toBeFocused()
  const [left, right, button] = await editor.locator('#kc-2, #kw-2, [data-channel-save=keys]').evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect()
    return { x, y, width, height, overflow: node.scrollWidth - node.clientWidth }
  }))
  expect(Math.max(left.overflow, right.overflow)).toBeLessThanOrEqual(1)
  expect(left.width).toBeCloseTo(right.width)
  expect([left.height, right.height, button.height]).toEqual([44, 44, 44])
  expect(button.y).toBeGreaterThanOrEqual(left.y + left.height)
  expect(button.width).toBeCloseTo(right.x + right.width - left.x)
  await concurrency.fill('0')
  await weight.fill('0')
  await expect(save).toBeDisabled()
  await expect(concurrency).toHaveAccessibleDescription('并发填正整数或留空。')
  await expect(weight).toHaveAccessibleDescription('权重请输入正整数。')
  await expect(editor.getByRole('alert')).toHaveCount(2)
  await summary.click()
  await expect(editor.getByRole('alert')).toHaveCount(1)
  await expect(editor.getByRole('alert')).toContainText(/权重请输入.*并发填正整数/)
  await editor.locator('footer').getByRole('button', { name: '去修正' }).click()
  await expect(weight).toBeFocused()
})

test('密钥参数：等值不提交，慢保存去重且保留新草稿，清空并发提交 null', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(2)] }])
  const editor = await openScheduling(page)
  await editor.locator('#channel-key-options-2 > summary').click()
  const concurrency = editor.locator('#kc-2')
  const weight = editor.locator('#kw-2')
  const save = editor.locator('[data-channel-save=keys]')
  const sent: Json[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/admin/channels/42/keys/2', async route => {
    expect(route.request().method()).toBe('PATCH')
    sent.push(route.request().postDataJSON())
    await gate
    await route.fulfill({ json: { ok: true } })
  })
  const row = editor.locator('[data-slot=channel-key-row]')
  await weight.fill('001')
  await concurrency.fill('0')
  await expect(row).toHaveAttribute('data-dirty', 'true')
  await concurrency.fill(' ')
  await expect(save).toBeDisabled()
  await expect(row).not.toHaveAttribute('data-dirty')
  await concurrency.fill('6')
  await expect(save).toBeEnabled()
  await save.evaluate(button => { button.click(); button.click() })
  await expect(save).toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  await weight.fill('9')
  release()
  await expect(save).toBeEnabled()
  await expect(weight).toHaveValue('9')
  expect(sent).toEqual([{ max_concurrency: 6 }])
  await concurrency.fill('006')
  await save.click()
  await expect(row).not.toHaveAttribute('data-dirty')
  await concurrency.fill('')
  await save.click()
  await expect(row).not.toHaveAttribute('data-dirty')
  expect(sent).toEqual([{ max_concurrency: 6 }, { weight: 9 }, { max_concurrency: null }])
})

test('多密钥分别保存：错误优先定位，不串号，重试去掉自己的错误', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(501), keyRow(502)] }])
  const editor = await openScheduling(page)
  const foot = editor.locator('footer')
  const live = page.locator('[data-slot=toaster]')
  const local = (id: number) => editor.locator(`#channel-key-options-${id} [data-channel-save=keys]`)
  const sent: [number, number][] = []
  let fail = true
  await page.route('**/admin/channels/42/keys/*', route => {
    sent.push([Number(route.request().url().split('/').at(-1)), route.request().postDataJSON().weight])
    return route.fulfill(fail ? { status: 500, json: { error: { code: 'internal_error' } } } : { json: { ok: true } })
  })
  for (const id of [501, 502]) {
    await editor.locator(`#channel-key-options-${id} > summary`).click()
    await editor.locator(`#kw-${id}`).fill(id === 501 ? '7' : '0')
  }
  await editor.getByRole('tab', { name: '接入信息' }).click()
  await expect(foot).toContainText('#502 权重需要修正')
  await foot.getByRole('button', { name: '去修正' }).press('Enter')
  await expect(editor.locator('#kw-502')).toBeFocused()
  await expect(local(502)).toBeDisabled()
  await editor.locator('#kw-502').fill('8')
  await local(501).click()
  await expect(live.getByRole('alert')).toContainText('#501 权重保存失败')
  await expect(local(501)).toHaveAccessibleDescription(/#501 权重保存失败/)
  await editor.locator('#kw-501').fill('1')
  await expect(local(501)).toBeDisabled()
  await expect(local(501)).not.toHaveAttribute('aria-describedby')
  await expect(editor.locator('#key-save-error-501')).toHaveCount(0)
  await editor.locator('#kw-501').fill('7')
  await local(502).click()
  await expect(live.getByRole('alert')).toHaveCount(1)
  await expect(live.getByRole('alert')).toContainText('#502 权重保存失败')
  await live.getByRole('button', { name: '查看全部 2 条提示' }).click()
  await expect(live.getByRole('alert')).toHaveCount(2)
  await live.getByRole('button', { name: '收起提示' }).click()
  fail = false
  await local(502).click()
  await expect(live.getByRole('status')).toContainText('#502 权重已保存')
  await live.getByRole('button', { name: '查看全部 2 条提示' }).click()
  await expect(live.getByRole('alert')).toHaveCount(1)
  await expect(live.getByRole('alert')).toContainText('#501 权重保存失败')
  await expect(foot).toContainText('#501 并发与权重尚未保存')
  await local(501).click()
  await expect(live.getByRole('alert')).toHaveCount(0)
  await expect(foot).not.toContainText('尚未保存')
  expect(sent).toEqual([[501, 7], [502, 8], [502, 8], [501, 7]])
})

test('渠道调度池：未改和已保存禁用，失败可重试且成功清理旧错误', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(1)], pool_members: [{ pool_code: 'default', weight_override: null, priority_override: null, role: 'primary', enabled: true, tags: [], model_filter: null }] }])
  const drawer = await openScheduling(page)
  await showPools(drawer)
  const save = drawer.locator('[data-channel-save=pools]')
  const check = drawer.getByRole('checkbox', { name: 'default（内置默认池）' })
  await expect(save).toBeDisabled()
  await check.uncheck()
  await expect(save).toBeEnabled()
  await check.check()
  await expect(save).toBeDisabled()
  await check.uncheck()
  const attempts: Json[] = []
  await page.route('**/admin/channels/42/pools', route => {
    attempts.push(route.request().postDataJSON())
    return route.fulfill(attempts.length === 1 ? { status: 500, json: { error: { code: 'internal_error' } } } : { json: { ok: true, orphan: true } })
  })
  const live = page.locator('[data-slot=toaster]')
  await save.click()
  await expect(live.getByRole('alert')).toContainText('服务内部错误')
  await expect(save).toBeEnabled()
  await save.evaluate(button => { button.click(); button.click() })
  await expect(live.getByRole('status')).toContainText('对所有人不可达')
  await expect(live.getByRole('alert')).toHaveCount(0)
  await expect(save).toBeDisabled()
  expect(attempts).toEqual([{ pools: [] }, { pools: [] }])
})

test.describe('渠道密钥恢复', () => {
  test.use({ timezoneId: 'Asia/Shanghai' })

  test('失效的订阅密钥只提示重新授权，不显示恢复按钮或过期的冷却时间', async ({ page }) => {
    await prepare(page, [{ ...channel, provider: 'codex', settings: {}, keys: [{ ...keyRow(2), credential_kind: 1, status: 6, cooldown_until: '2026-12-19T03:17:56Z' }] }])
    const recovery = (await openScheduling(page)).locator('[data-slot=key-recovery]')
    await expect(recovery).toContainText('请在「接入信息」中重新授权')
    await expect(recovery.getByRole('button')).toHaveCount(0)
    await expect(recovery.locator('time')).toHaveCount(0)
  })

  test('启用中的密钥不显示过期的冷却截止时间，失败计数不丢失', async ({ page }) => {
    await prepare(page, [{ ...channel, settings: {}, keys: [{ ...keyRow(2), failed_count: 2, cooldown_until: '2020-12-19T03:17:56.732251Z' }] }])
    const drawer = await openScheduling(page)
    await expect(drawer.locator('[data-slot=key-recovery]')).toHaveCount(0)
    await expect(drawer).not.toContainText('2020-12-19')
    await expect(drawer).toContainText('连续失败 2 次')
    await expect(drawer.getByRole('button', { name: '重新启用' })).toHaveCount(0)
  })

  for (const width of [320, 1440]) test(`单密钥冷却 ${width}px：状态在调度页顶部，按本地时间显示，恢复不提交参数`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await page.clock.setFixedTime(new Date('2026-12-19T03:05:00Z'))
    const until = '2026-12-19T03:17:56.732251Z'
    const key = keyRow(2)
    let restored = false
    const calls: Json[] = []
    const row = () => ({ ...channel, settings: {}, keys: [restored ? key : { ...key, status: 2, cooldown_until: until, failed_count: 1 }] })
    await prepare(page, [row()])
    await page.route('**/admin/channels?*', route => route.fulfill({ json: { data: [row()], total: 1, enabled: 1 } }))
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    await page.route('**/admin/channels/42/keys/2', async route => {
      expect(route.request().method()).toBe('PATCH')
      calls.push(route.request().postDataJSON())
      await wait
      restored = true
      await route.fulfill({ json: { ok: true } })
    })
    const drawer = await openScheduling(page)
    const recovery = drawer.locator('[data-slot=key-recovery]')
    const enable = recovery.getByRole('button', { name: '重新启用' })
    await expect(recovery).toContainText('密钥冷却中')
    await expect(recovery).toContainText('连续失败 1 次')
    await expect(recovery).not.toContainText('#2')
    await expect(recovery.locator('time')).toHaveAttribute('datetime', until)
    await expect(recovery.locator('time')).toContainText('11:17:56')
    await expect(recovery).not.toContainText('T03:17')
    const bounds = (await recovery.boundingBox())!
    const settings = (await drawer.locator('#channel-schedule-options').boundingBox())!
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(settings.y)
    expect(await recovery.evaluate(n => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
    await drawer.locator('#channel-key-options-2 > summary').click()
    await drawer.locator('#kw-2').fill('7')
    await enable.press('Enter')
    await expect(enable).toHaveAttribute('aria-busy', 'true')
    await expect(enable).toBeDisabled()
    await enable.evaluate(n => n.click())
    release()
    await expect(recovery).toHaveCount(0)
    await expect(drawer.locator('#kw-2')).toHaveValue('7')
    expect(calls).toEqual([{ status: 1 }])
  })
})

for (const width of [390, 1440]) test(`单钥并发快改 ${width}px：一次进入，保存只影响对应密钥`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 })
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(2)] }])
  const calls: Json[] = []
  await page.route('**/admin/channels/42/keys/2', route => {
    expect(route.request().method()).toBe('PATCH')
    calls.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  await page.locator('[data-slot=channel-concurrency]').click()
  const drawer = page.getByRole('dialog')
  await expect(drawer.locator('#kc-2')).toBeVisible()
  const save = drawer.getByRole('button', { name: '保存并发与权重', exact: true })
  await expect(save).toBeDisabled()
  await drawer.locator('#kc-2').fill('8')
  const [fieldTop, buttonTop] = await drawer.locator('#kw-2, [data-channel-save=keys]').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top))
  if (width === 1440) expect(buttonTop).toBeCloseTo(fieldTop, 0)
  else expect(buttonTop).toBeGreaterThan(fieldTop)
  await expect(drawer.getByRole('button', { name: '保存', exact: true })).toHaveCount(0)
  await save.click()
  await expect.poll(() => calls).toEqual([{ max_concurrency: 8 }])
  await expect(save).toBeDisabled()
})

test('a single credential hides its internal id and creates a selected pool without losing channel edits', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(2)],
    pool_members: [{ pool_code: 'default', priority_override: null, weight_override: null }] }])
  const pools = [poolRow('default')]
  const calls: { path: string; body: Json }[] = []
  await page.route('**/admin/pools', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { data: pools, total: pools.length } })
    const body = route.request().postDataJSON()
    calls.push({ path: '/admin/pools', body })
    pools.push(poolRow(body.pool_code))
    return route.fulfill({ json: { ok: true } })
  })
  const drawer = await openScheduling(page)
  await expect(drawer.getByText('#2', { exact: true })).toHaveCount(0)
  await expect(drawer.getByRole('heading', { name: /密钥调度|渠道 key 参数/i })).toHaveCount(0)
  await drawer.locator('#channel-schedule-options > summary').click()
  await drawer.locator('#d-priority').fill('9')
  await drawer.locator('#channel-key-options-2 > summary').click()
  await drawer.locator('#kw-2').fill('0')
  await drawer.locator('#channel-key-options-2 > summary').click()
  await expect(drawer.getByRole('alert')).toContainText('权重请输入')
  await drawer.locator('#channel-key-options-2 > summary').click()
  await drawer.locator('#kw-2').fill('1')
  await drawer.locator('#kc-2').fill('3')
  await expect(drawer.locator('footer')).toContainText('并发与权重尚未保存')
  await expect(drawer.locator('footer').getByRole('button', { name: '去保存' })).toBeVisible()
  await page.route('**/admin/channels/42/keys/2', async (route) => {
    calls.push({ path: '/admin/channels/42/keys/2', body: route.request().postDataJSON() })
    return route.fulfill({ json: { ok: true } })
  })
  await expect(drawer.locator('footer').getByRole('button', { name: '保存渠道设置' })).toBeEnabled()
  await drawer.locator('#channel-key-options-2').getByRole('button', { name: '保存并发与权重', exact: true }).click()
  await expect.poll(() => calls[0]).toEqual({ path: '/admin/channels/42/keys/2', body: { max_concurrency: 3 } })
  await showPools(drawer)
  await drawer.getByRole('button', { name: '新建调度池', exact: true }).click()
  await drawer.getByRole('textbox', { name: '池代码', exact: true }).fill(' fast ')
  await drawer.getByRole('button', { name: '创建并选中', exact: true }).click()
  await expect(drawer.getByRole('checkbox', { name: 'fast', exact: true })).toBeChecked()
  await expect(drawer).toHaveCount(1)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(() => calls[1]).toEqual({ path: '/admin/pools', body: {
    pool_code: 'fast', description: '', routing_strategy: 'priority_weighted',
  } })
  await page.route('**/admin/channels/42/pools', async (route) => {
    calls.push({ path: '/admin/channels/42/pools', body: route.request().postDataJSON() })
    return route.fulfill({ json: { ok: true, orphan: false } })
  })
  await drawer.getByRole('button', { name: '保存池成员关系', exact: true }).click()
  await expect.poll(() => calls[2]).toEqual({ path: '/admin/channels/42/pools', body: { pools: [
    { pool_code: 'default', priority_override: null, weight_override: null },
    { pool_code: 'fast', priority_override: null, weight_override: null },
  ] } })
  // 切页签与建池都不丢渠道表单里尚未保存的修改
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await drawer.locator('#channel-schedule-options > summary').click()
  await expect(drawer.locator('#d-priority')).toHaveValue('9')
})

test('inline pool creation rejects existing codes, preserves failed drafts and joins a new channel', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const drawer = await newChannel(page, 'openai', false)
  const pools = [poolRow('default')]
  let fail = true, failCatalog = false, posts = 0, saved: Json | undefined
  await page.route('**/admin/pools', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill(failCatalog
      ? { status: 500, json: { error: { code: 'internal_error' } } }
      : { json: { data: pools, total: pools.length } })
    posts++
    if (fail) return route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
    pools.push(poolRow(route.request().postDataJSON().pool_code))
    return route.fulfill({ json: { ok: true } })
  })
  await drawer.locator('#channel-pools > summary').click()
  await drawer.getByRole('button', { name: '新建调度池', exact: true }).click()
  const input = drawer.getByRole('textbox', { name: '池代码', exact: true })
  await input.fill('default')
  await expect(drawer.getByRole('alert').filter({ hasText: '此调度池已存在' })).toBeVisible()
  await expect(drawer.getByRole('button', { name: '创建并选中', exact: true })).toBeDisabled()
  expect(posts).toBe(0)
  await input.fill('stable')
  failCatalog = true
  await drawer.getByRole('button', { name: '创建并选中', exact: true }).click()
  await expect(drawer.getByRole('form', { name: '新建调度池' }).getByRole('alert')).toContainText('服务内部错误')
  await expect(input).toHaveValue('stable')
  expect(posts).toBe(0)
  failCatalog = false
  await drawer.getByRole('button', { name: '创建并选中', exact: true }).click()
  await expect.poll(() => posts).toBe(1)
  await expect(drawer.getByRole('form', { name: '新建调度池' }).getByRole('alert')).toContainText('服务内部错误')
  await expect(input).toHaveValue('stable')
  await expect(drawer.locator('#d-name')).toHaveValue('new-controlled-channel')
  expect(await drawer.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await page.screenshot({ path: '/tmp/okapi-channel-pool-inline-mobile.png' })
  fail = false
  await drawer.getByRole('button', { name: '创建并选中', exact: true }).click()
  await expect(drawer.getByRole('checkbox', { name: 'stable', exact: true })).toBeChecked()
  await page.route('**/admin/channels', async (route) => {
    if (route.request().method() === 'GET') return route.fallback()
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { channel_id: 42, channel_key_id: 2 } })
  })
  await drawer.getByRole('button', { name: '新建', exact: true }).click()
  await expect.poll(() => saved).toMatchObject({ name: 'new-controlled-channel', pools: [
    { pool_code: 'default', priority_override: null, weight_override: null },
    { pool_code: 'stable', priority_override: null, weight_override: null },
  ] })
})

test('pool selectors load all pages and retained multi-credential channels keep distinguishable ids', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: {}, keys: [keyRow(2), keyRow(3)] }])
  const paths: string[] = []
  const all = [poolRow('default'), ...Array.from({ length: 20 }, (_, i) => poolRow(`pool-${i + 1}`))]
  await page.route('**/admin/pools**', (route) => {
    expect(route.request().method()).toBe('GET')
    paths.push(new URL(route.request().url()).search)
    const offset = Number(new URL(route.request().url()).searchParams.get('offset') ?? 0)
    return route.fulfill({ json: { data: all.slice(offset, offset === 0 ? 20 : all.length), total: all.length } })
  })
  const drawer = await openPools(page)
  await expect(drawer.getByRole('checkbox', { name: 'pool-20', exact: true })).toBeVisible()
  expect(paths).toEqual(['', '?limit=200&offset=20'])
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await expect(drawer.getByText('#2', { exact: true })).toBeVisible()
  await expect(drawer.getByText('#3', { exact: true })).toBeVisible()
  await showPools(drawer)
  await drawer.getByRole('button', { name: '新建调度池', exact: true }).click()
  await drawer.getByRole('textbox', { name: '池代码', exact: true }).fill('pool-20')
  await expect(drawer.getByRole('button', { name: '创建并选中', exact: true })).toBeDisabled()
  await drawer.locator('form').getByRole('button', { name: '取消', exact: true }).click()
  await expect(drawer.getByRole('checkbox', { name: 'pool-20', exact: true })).not.toBeChecked()
})

test('pool loading errors offer retry', async ({ page }) => {
  await prepare(page, [{ ...channel, keys: [keyRow(2)], settings: {} }])
  let failed = true
  await page.route('**/admin/pools', (route) => route.fulfill(failed
    ? { status: 500, json: { error: { code: 'internal_error' } } }
    : { json: { data: [poolRow('default')], total: 1 } }))
  await page.reload()
  const drawer = await openPools(page)
  await expect(drawer.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  failed = false
  await drawer.getByRole('button', { name: '重试', exact: true }).click()
  await expect(drawer.getByRole('checkbox', { name: 'default（内置默认池）' })).toBeVisible()
})

// 入池只有全站 channel.write 能做（后端 pools_require_all_scope）：own 范围看不到池编辑器、新建时也不发 pools
test('users without global channel write cannot change pool membership', async ({ page }) => {
  await prepare(page, [{ ...channel, keys: [keyRow(2)], settings: {} }])
  await page.route('**/api/me', (route) => route.fulfill({ json: {
    user_id: 1, key_id: 1, group: 'default', balance_micro: 10000000, role: 10,
    permissions: ['channel.read', 'channel.write.own'],
  } }))
  await page.reload()
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '模型与调度池', exact: true }).click()
  await expect(drawer.getByRole('note').filter({ hasText: '联系管理员审核' })).toBeVisible()
  await expect(drawer.locator('#channel-pools')).toHaveCount(0)
  await expect(drawer.getByRole('checkbox', { name: 'default（内置默认池）' })).toHaveCount(0)
})

test('editing removes retired local budgets and the retired proxy_url, preserving unrelated extension settings', async ({ page }) => {
  await prepare(page, [channel])
  let saved: Json | undefined
  await page.route('**/admin/channels/42', async (route) => {
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await expect(drawer.getByRole('note')).toContainText('原有本地累计额度限制已停用')
  await expect(drawer.locator('[data-slot="channel-upstream-limits"]')).toHaveCount(0)
  const save = drawer.getByRole('button', { name: '保存', exact: true })
  await expect(drawer.locator('footer')).toContainText('保存后将移除已停用的旧配置')
  await save.click()
  await expect.poll(() => saved).toMatchObject({ settings: { extensions: {} } })
  await expect(drawer.locator('footer')).not.toContainText('保存后将移除')
  await expect(save).toBeDisabled()
  expect((saved!.settings as Json).account_control).not.toHaveProperty('usage')
  // settings.proxy_url 已退役（出口绑定取代），残留值不能被整体回写——后端会以 400 拒绝
  expect(saved!.settings as Json).not.toHaveProperty('proxy_url')
})

test('OAuth creation separates upstream percentage and authorization from common controls', async ({ page }) => {
  const drawer = await newChannel(page, 'anthropic_max')
  let exchanged: Json | undefined
  await page.route('**/admin/channels/oauth/start', (route) => route.fulfill({ json: {
    state: 'mock-state', authorize_url: 'about:blank', redirect_uri: 'http://localhost/callback',
  } }))
  await page.route('**/admin/channels/oauth/exchange', async (route) => {
    exchanged = route.request().postDataJSON()
    return route.fulfill({ json: { channel_id: 42, channel_key_id: 7, expires_at: 2000000000 } })
  })
  await drawer.locator('#channel-schedule-options > summary').click()
  await drawer.locator('#d-priority').fill('17')
  await drawer.locator('#d-cost').fill('0.25')
  await drawer.locator('#channel-quota-limits > summary').click()
  await expect(drawer.getByLabel('5小时额度使用上限（%）', { exact: true })).toBeVisible()
  await drawer.locator('#channel-quota-18000').fill('85')
  await drawer.locator('#channel-quota-604800').fill('70')
  await drawer.locator('#channel-authorization-options > summary').click()
  await drawer.getByRole('switch', { name: '自动续期', exact: true }).uncheck()
  await expect(drawer.locator('#channel-refresh-margin')).toHaveCount(0)
  await drawer.locator('#channel-failure_threshold').fill('4')
  await drawer.locator('#d-concurrency').fill('3')
  // 最后一步才是登录授权；换码按钮就是抽屉底部的主按钮，没有另外的「新建」
  await nextStep(drawer)
  await expect(drawer.getByRole('button', { name: '新建', exact: true })).toHaveCount(0)
  await drawer.getByRole('button', { name: '打开登录页', exact: true }).click()
  await drawer.getByLabel('把浏览器里的 code 贴回来').fill('mock-code')
  await drawer.getByRole('button', { name: '换取凭证并创建渠道', exact: true }).click()
  await expect.poll(() => exchanged).toMatchObject({ name: 'new-controlled-channel', max_concurrency: 3,
    priority: 17, cost_milli: 250, api_base: '', pools: [{ pool_code: 'default', priority_override: null, weight_override: null }],
    settings: { account_control: { quota_aware: false, quota_limits: { '18000': 85, '604800': 70 }, refresh_mode: 'external', failure_threshold: 4 } },
  })
  expect((exchanged!.settings as Json).account_control).not.toHaveProperty('usage')
})

test('editing a subscription reauthorizes its original credential', async ({ page }) => {
  await prepare(page, [{ ...channel, provider: 'codex', settings: {}, keys: [{ id: 7, status: 1, weight: 10,
    max_concurrency: 2, cooldown_until: null, failed_count: 0, credential_kind: 1, oauth_refreshable: true }] }])
  const calls: unknown[] = []
  await page.route('**/admin/channels/oauth/start', async (route) => {
    calls.push(route.request().postDataJSON())
    return route.fulfill({ json: { state: 'bound-state', authorize_url: 'about:blank', redirect_uri: 'http://localhost/callback' } })
  })
  await page.route('**/admin/channels/oauth/exchange', async (route) => {
    calls.push(route.request().postDataJSON())
    return route.fulfill({ json: { channel_id: 42, channel_key_id: 7, expires_at: 2000000000 } })
  })
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('button', { name: '打开登录页', exact: true }).click()
  await drawer.getByLabel('把浏览器里的 code 贴回来').fill('replacement-code')
  await drawer.getByRole('button', { name: '换取凭证并更新此 key', exact: true }).click()
  await expect.poll(() => calls).toEqual([
    { provider: 'codex', channel_id: 42, channel_key_id: 7 },
    { state: 'bound-state', code: 'replacement-code', channel_id: 42, channel_key_id: 7 },
  ])
})

test('provider switching hides subscription controls and preserves common settings', async ({ page }) => {
  const drawer = await newChannel(page)
  await drawer.locator('#d-concurrency').fill('4')
  await drawer.locator('#channel-failure_threshold').fill('5')
  // 协议在第一步：退回去换，再回到调度这一步看
  await gotoStep(drawer, '接入')
  await drawer.locator('#d-provider').selectOption('codex')
  await nextStep(drawer)
  await drawer.locator('#channel-quota-limits > summary').click()
  await expect(drawer.getByLabel('周额度使用上限（%）', { exact: true })).toBeVisible()
  await drawer.locator('#channel-quota-18000').fill('85')
  await gotoStep(drawer, '接入')
  await drawer.locator('#d-provider').selectOption('openai')
  await expect(drawer.locator('[data-slot="channel-upstream-limits"]')).toHaveCount(0)
  await expect(drawer.locator('#channel-authorization-options')).toHaveCount(0)
  await expect(drawer.locator('#channel-failure_threshold')).toHaveValue('5')
  await expect(drawer.locator('#d-concurrency')).toHaveValue('4')
  await drawer.locator('#d-provider').selectOption('anthropic_max')
  await nextStep(drawer)
  await expect(drawer.getByLabel('5小时额度使用上限（%）', { exact: true })).toHaveValue('85')
})

test('subscription percentage and refresh numbers validate before authorization even when folded', async ({ page }) => {
  const drawer = await newChannel(page, 'codex')
  await drawer.locator('#channel-quota-limits > summary').click()
  // 调度填错就进不了登录授权那一步
  const authorize = drawer.getByRole('button', { name: '下一步', exact: true })
  for (const bad of ['0', '101', '1.5']) {
    await drawer.locator('#channel-quota-18000').fill(bad)
    await expect(authorize).toBeDisabled()
  }
  await drawer.locator('#channel-quota-limits > summary').click()
  await expect(drawer.getByRole('alert')).toContainText('用量百分比请输入')
  await drawer.locator('#channel-quota-limits > summary').click()
  await drawer.locator('#channel-quota-18000').fill('90')
  await drawer.locator('#channel-authorization-options > summary').click()
  await expect(drawer.locator('#channel-refresh-margin')).toBeVisible()
  await drawer.locator('#channel-refresh-margin').fill('119')
  await expect(authorize).toBeDisabled()
  // 授权续期折起来，错误同样留在外面
  await drawer.locator('#channel-authorization-options > summary').click()
  await expect(drawer.getByRole('alert')).toContainText('请输入字段提示范围内的整数')
  await drawer.locator('#channel-authorization-options > summary').click()
  await drawer.getByRole('switch', { name: '自动续期', exact: true }).uncheck()
  await expect(authorize).toBeEnabled()
  await expect(drawer.locator('#channel-refresh-margin')).toHaveCount(0)
  await drawer.getByRole('switch', { name: '自动续期', exact: true }).check()
  await expect(drawer.locator('#channel-refresh-margin')).toBeVisible()
  await expect(authorize).toBeDisabled()
  await drawer.locator('#channel-refresh-margin').fill('120')
  await drawer.locator('#channel-quota-18000').fill('')
  await expect(authorize).toBeEnabled()
  await expect(drawer.locator('#channel-usage-period')).toHaveCount(0)
})

test('an access-token import queries quota without offering automatic renewal', async ({ page }) => {
  const drawer = await newChannel(page, 'anthropic_max')
  let saved: Json | undefined
  await page.route('**/admin/channels', async (route) => {
    if (route.request().method() === 'GET') return route.fallback()
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { channel_id: 42, channel_key_id: 7 } })
  })
  // 接入方式在第一步：退回去改成导入 Token，模型那一步已填的内容还在
  await previousStep(drawer)
  await drawer.getByRole('tab', { name: '直接导入 Token', exact: true }).click()
  await drawer.locator('#d-cred').fill('sk-ant-oat01-fixture')
  await nextStep(drawer)
  await expect(drawer.getByRole('button', { name: '移除 mock-model', exact: true })).toBeVisible()
  await drawer.locator('#channel-quota-limits > summary').click()
  await drawer.locator('#channel-quota-18000').fill('80')
  await expect(drawer.locator('#channel-token-period')).toHaveValue('total')
  const submit = drawer.getByRole('button', { name: '新建', exact: true })
  for (const bad of ['0', '-1', '1.5', '9007199254740992']) {
    await drawer.locator('#channel-limit-tokens').fill(bad)
    await expect(submit).toBeDisabled()
  }
  await drawer.locator('#channel-limit-tokens').fill('1000000')
  await drawer.locator('#channel-token-period').selectOption('week')
  await drawer.locator('#channel-authorization-options > summary').click()
  await expect(drawer.getByRole('switch', { name: '自动续期', exact: true })).toHaveCount(0)
  await expect(drawer.locator('#channel-refresh-margin')).toHaveCount(0)
  await expect(drawer.getByText(/仅导入访问 Token，无法自动续期/)).toBeVisible()
  await drawer.getByRole('button', { name: '新建', exact: true }).click()
  await expect.poll(() => saved).toMatchObject({ settings: { account_control: { quota_aware: false, quota_limits: { '18000': 80 }, local_tokens: { cap: 1000000, period: 'week' } } } })
})

test('subscription controls use plugin metadata rather than provider name', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/channels/providers', (route) => route.fulfill({ json: { data: [
    { id: 'openai', default_base: 'https://api.openai.com/v1', account: { quota: true, refresh: false, subscription: { quota_scope: 'session', window_secs: 7200, quota_windows: [7200] } } },
  ] } }))
  await page.getByRole('button', { name: '新建渠道', exact: true }).first().click()
  const drawer = channelCreatePanel(page)
  await toModelsStep(drawer)
  await drawer.locator('#channel-quota-limits > summary').click()
  await expect(drawer.getByLabel('2小时额度使用上限（%）', { exact: true })).toBeVisible()
  await expect(drawer.getByRole('switch', { name: '自动续期', exact: true })).toHaveCount(0)
})

test('a newly registered account plugin drives channel options, authorization and token import', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/channels/providers', (route) => route.fulfill({ json: { data: [
    providerMetadata.data[0],
    { id: 'third_subscription', default_base: 'https://third.example/v1', account: {
      quota: true, refresh: true, subscription: { quota_scope: 'session', window_secs: 7200, quota_windows: [7200] },
      authorization: { code_format: 'callback_url', access_token_prefix: 'third_access_', account_id_required: false,
        import_profile: { name: 'native' } },
    } },
  ] } }))
  await page.getByRole('button', { name: '新建渠道', exact: true }).first().click()
  const drawer = channelCreatePanel(page)
  await drawer.locator('#d-provider').selectOption('third_subscription')
  await drawer.locator('#d-name').fill('third-account')
  await expect(drawer.locator('#channel-connection-options')).not.toHaveAttribute('open', '')
  // 浏览器登录：三步（接入 → 模型与调度 → 登录授权）
  await expect(drawer.getByRole('navigation', { name: '新建渠道的步骤' }).getByRole('button')).toHaveText(['1接入', '2模型与调度', '3登录授权'])
  await nextStep(drawer)
  await drawer.locator('#d-models').fill('third-model')
  await drawer.locator('#d-models').press('Enter')
  await page.route('**/admin/channels/oauth/start', (route) => route.fulfill({ json: {
    state: 'third-state', authorize_url: 'about:blank', redirect_uri: 'http://localhost:2345/callback',
  } }))
  await nextStep(drawer)
  await drawer.getByRole('button', { name: '打开登录页', exact: true }).click()
  await expect(drawer.locator('#oauth-code')).toHaveAttribute('placeholder', 'http://localhost:2345/callback?code=…')
  await expect(drawer.getByText(/授权后会跳转到 http:\/\/localhost:2345\/callback/)).toBeVisible()
  // 改成导入 Token：回第一步切换，引导变成两步，最后一步的主按钮是「新建」
  await drawer.getByRole('navigation', { name: '新建渠道的步骤' }).getByRole('button', { name: '接入' }).click()
  await drawer.getByRole('tab', { name: '直接导入 Token', exact: true }).click()
  await expect(drawer.getByRole('navigation', { name: '新建渠道的步骤' }).getByRole('button')).toHaveCount(2)
  await drawer.locator('#d-cred').fill('third_access_fixture')
  await nextStep(drawer)
  await drawer.locator('#channel-quota-limits > summary').click()
  await drawer.locator('#channel-quota-7200').fill('80')
  await drawer.locator('#channel-authorization-options > summary').click()
  await expect(drawer.getByRole('switch', { name: '自动续期', exact: true })).toHaveCount(0)
  let saved: Json | undefined
  await page.route('**/admin/channels', (route) => {
    if (route.request().method() === 'GET') return route.fallback()
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { channel_id: 43, channel_key_id: 8 } })
  })
  await drawer.getByRole('button', { name: '新建', exact: true }).click()
  await expect.poll(() => saved).toMatchObject({ provider: 'third_subscription', credential: 'third_access_fixture',
    settings: { extensions: { client_profile: { name: 'native' } }, account_control: { quota_limits: { '7200': 80 } } } })
})

test('folded subscription observations defer queries and recover errors without resetting drafts', async ({ page }) => {
  await page.clock.install()
  await prepare(page, [{ ...channel, provider: 'codex', settings: {}, keys: [{ ...keyRow(7), credential_kind: 1 }] }])
  let requests = 0, fail = true
  await page.route('**/admin/channels/42/usage*', (route) => {
    requests++
    return route.fulfill(fail ? { status: 500, json: { error: { code: 'internal_error' } } } : { json: usage })
  })
  // 列表行会查询一次额度来画用量条；抽屉里折叠的额度区块不再额外查询
  await expect.poll(() => requests).toBeGreaterThan(0)
  const listed = requests
  const drawer = await openScheduling(page)
  expect(requests).toBe(listed)
  await drawer.locator('#channel-quota-limits > summary').click()
  await drawer.locator('#channel-quota-18000').fill('83')
  const section = drawer.locator('#channel-quota-limits')
  // TanStack retries are finite; advance the fixture clock rather than waiting in real time.
  await page.clock.runFor(10_000)
  await expect(section.getByRole('alert')).toContainText('服务内部错误')
  fail = false
  await section.getByRole('button', { name: '重试', exact: true }).click()
  await expect(section.getByText('该周期已记录 456 Token', { exact: false })).toHaveCount(1)
  await expect(drawer.locator('#channel-quota-18000')).toHaveValue('83')
  await drawer.locator('#channel-quota-limits > summary').click()
  await page.clock.runFor(50)
  const before = requests
  await page.clock.fastForward(45_000)
  // 列表行的额度单元格每 30s 自己刷新一次（与抽屉同一个查询键，fastForward 每个定时器最多触发一次）；
  // 折起的区块不能再多查。原先断言 0 次只是赶上请求晚于断言才过，时序一变就红
  expect(requests).toBeLessThanOrEqual(before + 1)
})

test('account catalog failure blocks creation and retry preserves the configuration draft', async ({ page }) => {
  await page.clock.install()
  await prepare(page)
  let fail = true
  await page.route('**/admin/channels/providers', (route) => route.fulfill(fail
    ? { status: 500, json: { error: { code: 'internal_error' } } }
    : { json: providerMetadata }))
  await page.getByRole('button', { name: '新建渠道', exact: true }).first().click()
  const drawer = channelCreatePanel(page)
  await drawer.locator('#d-name').fill('preserved-draft')
  await drawer.locator('#d-cred').fill('mock-api-key')
  await page.clock.runFor(10_000)
  await expect(drawer.getByRole('alert')).toContainText('服务内部错误')
  // 协议目录没加载出来：第一步就过不去，并说明原因
  const next = drawer.getByRole('button', { name: '下一步', exact: true })
  await expect(next).toBeDisabled()
  await expect(drawer.locator('[data-slot="step-hint"]')).toHaveText('协议目录还没加载完，稍等或点重试。')
  fail = false
  await drawer.getByRole('button', { name: '重试', exact: true }).click()
  await expect(next).toBeEnabled()
  await expect(drawer.locator('#d-name')).toHaveValue('preserved-draft')
  await expect(drawer.locator('#d-cred')).toHaveValue('mock-api-key')
  await next.click()
  await drawer.locator('#d-models').fill('mock-model')
  await drawer.locator('#d-models').press('Enter')
  await expect(drawer.getByRole('button', { name: '新建', exact: true })).toBeEnabled()
})

test('a non-subscription quota hook does not expose subscription configuration', async ({ page }) => {
  await prepare(page)
  await page.route('**/admin/channels/providers', (route) => route.fulfill({ json: { data: [
    { id: 'openai', default_base: 'https://api.openai.com/v1', account: { quota: true, refresh: false, subscription: null } },
  ] } }))
  await page.getByRole('button', { name: '新建渠道', exact: true }).first().click()
  const drawer = channelCreatePanel(page)
  await expect(drawer.locator('#channel-quota-limits')).toHaveCount(1)
  await expect(drawer.locator('[data-slot="channel-upstream-limits"]')).toHaveCount(0)
  await expect(drawer.locator('#channel-authorization-options')).toHaveCount(0)
})

for (const provider of ['anthropic_max', 'codex']) {
  test(`${provider} automatic renewal switch saves both states and preserves independent usage controls`, async ({ page }) => {
    if (provider === 'anthropic_max') await page.setViewportSize({ width: 390, height: 844 })
    const account_control = { quota_aware: false, quota_threshold_pct: 90, quota_limits: { '18000': 85, '604800': 75 },
      local_tokens: { cap: 123456, period: 'day' }, refresh_mode: 'external', refresh_margin_secs: 600,
      failure_threshold: 4, rate_limit_cooldown_secs: 300 }
    const rows: Json[] = [{ ...channel, provider, settings: { account_control }, keys: [{ ...keyRow(7),
      credential_kind: 1, oauth_refreshable: true }] }]
    await prepare(page, rows)
    let saved: Json | undefined
    await page.route('**/admin/channels/42', async (route) => {
      saved = route.request().postDataJSON()
      rows[0] = { ...rows[0], settings: saved!.settings }
      return route.fulfill({ json: { ok: true } })
    })
    const openRenewal = async () => {
      const drawer = await openScheduling(page)
      await drawer.locator('#channel-authorization-options > summary').click()
      return drawer
    }
    let drawer = await openRenewal()
    let toggle = drawer.getByRole('switch', { name: '自动续期', exact: true })
    await expect(toggle).not.toBeChecked()
    await expect(drawer.locator('#channel-refresh-margin')).toHaveCount(0)
    await toggle.check()
    await expect(drawer.locator('#channel-authorization-options details')).toHaveCount(0)
    await expect(drawer.locator('#channel-refresh-margin')).toBeVisible()
    await expect(drawer.locator('#channel-refresh-margin')).toHaveValue('600')
    await drawer.locator('#channel-refresh-margin').fill('180')
    await drawer.locator('#channel-authorization-options > summary').click()
    await expect(drawer.locator('#channel-authorization-options > summary')).toContainText('自动续期已开启')
    await expect(drawer.locator('#channel-authorization-options > summary')).toContainText('到期前 180 秒刷新')
    await drawer.getByRole('button', { name: '保存', exact: true }).last().click()
    await expect.poll(() => saved).toMatchObject({ settings: { account_control: {
      ...account_control, refresh_mode: 'managed', refresh_margin_secs: 180,
    } } })
    await expect(drawer.getByRole('button', { name: '保存', exact: true }).last()).not.toHaveAttribute('aria-busy', 'true')
    await expect(drawer.getByRole('button', { name: '保存', exact: true }).last()).toBeDisabled()
    await page.reload()
    drawer = await openRenewal()
    toggle = drawer.getByRole('switch', { name: '自动续期', exact: true })
    await expect(toggle).toBeChecked()
    // 凭证状态与手动刷新属于接入信息
    await drawer.getByRole('tab', { name: '接入信息', exact: true }).click()
    await expect(drawer.getByRole('button', { name: '立即刷新凭证', exact: true })).toBeVisible()
    await drawer.getByRole('tab', { name: '调度', exact: true }).click()
    await expect(drawer.locator('#channel-authorization-options')).toHaveAttribute('open', '')
    toggle = drawer.getByRole('switch', { name: '自动续期', exact: true })
    await toggle.uncheck()
    await expect(drawer.locator('#channel-refresh-margin')).toHaveCount(0)
    await expect(drawer.getByText(/额度查询仍正常运行/)).toBeVisible()
    if (provider === 'anthropic_max') await page.screenshot({ path: '/tmp/okapi-auto-renewal-switch.png', animations: 'disabled' })
    await drawer.getByRole('button', { name: '保存', exact: true }).last().click()
    await expect.poll(() => saved).toMatchObject({ settings: { account_control: {
      ...account_control, refresh_mode: 'external', refresh_margin_secs: 180,
    } } })
    await expect(drawer.getByRole('button', { name: '保存', exact: true }).last()).not.toHaveAttribute('aria-busy', 'true')
    await expect(drawer.getByRole('button', { name: '保存', exact: true }).last()).toBeDisabled()
    await page.reload()
    drawer = await openRenewal()
    await expect(drawer.getByRole('switch', { name: '自动续期', exact: true })).not.toBeChecked()
    await drawer.getByRole('tab', { name: '接入信息', exact: true }).click()
    await expect(drawer.getByRole('button', { name: '立即刷新凭证', exact: true })).toHaveCount(0)
  })
}

test('external authorization management hides manual refresh and preserves subscription settings', async ({ page }) => {
  const account_control = { quota_aware: true, quota_threshold_pct: 75,
    refresh_mode: 'external', refresh_margin_secs: 600, failure_threshold: 5, rate_limit_cooldown_secs: 300 }
  await prepare(page, [{ ...channel, provider: 'codex', settings: { account_control }, keys: [{ id: 7, status: 1, weight: 10,
    max_concurrency: 2, cooldown_until: null, failed_count: 0, credential_kind: 1, oauth_refreshable: true }] }])
  let saved: Json | undefined
  await page.route('**/admin/channels/42', async (route) => {
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await expect(drawer.getByRole('button', { name: '立即刷新凭证', exact: true })).toHaveCount(0)
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await drawer.locator('#channel-quota-limits > summary').click()
  await expect(drawer.locator('#channel-quota-604800')).toHaveValue('75')
  await drawer.locator('#channel-quota-604800').fill('80')
  await drawer.getByRole('button', { name: '保存', exact: true }).last().click()
  await expect.poll(() => saved).toMatchObject({ settings: { account_control: { ...account_control, quota_aware: false, quota_limits: { '604800': 80 } } } })
})

test('upstream quota shows its actual windows without any local period on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, [{ ...channel, provider: 'codex', settings: {} }])
  await page.route('**/admin/channels/42/usage*', (route) => route.fulfill({ json: { timezone: usage.timezone, quotas: [{ key_id: 7, quota: {
    observed_at: 2000000000, threshold_window: 'primary_window',
    windows: [
      { name: 'primary_window', used_percent: 45, window_secs: 30 * 86400, resets_at: 4070908800 },
      { name: 'expired_window', used_percent: 95, window_secs: 18000, resets_at: 1 },
    ],
  } }] } }))
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await drawer.locator('#channel-quota-limits > summary').click()
  const monthly = drawer.getByRole('progressbar', { name: '30天额度用量' })
  await expect(monthly).toHaveAttribute('aria-valuenow', '45')
  await expect(drawer.getByText('45%', { exact: true })).toBeVisible()
  await expect(drawer.getByText(/重置$/)).toBeVisible()
  await expect(drawer.getByText(/用于百分比上限/)).toHaveCount(0)
  // 已过重置时间的窗口不画旧百分比，提示等待上游刷新
  const session = drawer.getByRole('progressbar', { name: '5小时额度用量' })
  await expect(session).not.toHaveAttribute('aria-valuenow', /.*/)
  await expect(drawer.getByText('等待刷新', { exact: true })).toBeVisible()
  await expect(drawer.getByText('95%', { exact: true })).toHaveCount(0)
  await expect(drawer.locator('#channel-usage-period')).toHaveCount(0)
  await drawer.screenshot({ path: '/tmp/okapi-subscription-controls-mobile.png' })
  const dimensions = await drawer.evaluate((el) => ({ width: el.clientWidth, content: el.scrollWidth }))
  expect(dimensions.content).toBeLessThanOrEqual(dimensions.width)
})

test('the Fable weekly window is drawn after the account windows in the list row and the drawer, and never takes the weekly cap marker', async ({ page }) => {
  const nowSec = Math.floor(Date.now() / 1000)
  const key = { id: 7, status: 1, weight: 10, max_concurrency: 2, cooldown_until: null, failed_count: 0, credential_kind: 1, oauth_refreshable: true }
  await prepare(page, [{ ...channel, provider: 'anthropic_max', settings: { account_control: { quota_limits: { '604800': 80 } } }, keys: [key] }])
  await page.route('**/admin/channels/42/usage*', (route) => route.fulfill({ json: { timezone: usage.timezone, quotas: [{ key_id: 7, quota: {
    observed_at: nowSec, threshold_window: 'five_hour',
    windows: [
      { name: 'five_hour', used_percent: 20, window_secs: 18000, resets_at: nowSec + 3600 },
      { name: 'seven_day', used_percent: 41, window_secs: 604800, resets_at: nowSec + 3 * 86400 },
    ],
    scoped: [{ model: 'Fable', used_percent: 37, window_secs: 604800, resets_at: nowSec + 3 * 86400 }],
  } }] } }))
  // 列表行：账号的 5 小时 / 7 天之后多一条 Fable 周用量，标签是模型名
  const row = page.getByRole('row').filter({ hasText: channel.name })
  await expect(row.getByRole('progressbar', { name: 'Fable · 7天额度用量' })).toHaveAttribute('aria-valuenow', '37')
  await expect(row.getByText('Fable', { exact: true })).toBeVisible()
  await expect(row.getByRole('progressbar', { name: '7天额度用量', exact: true })).toHaveAttribute('aria-valuenow', '41')
  await expect(row.getByRole('progressbar', { name: '5小时额度用量', exact: true })).toHaveAttribute('aria-valuenow', '20')
  // 行里的上限刻度同样只画在账号 7 天窗口上
  await expect(row.getByTitle('上限 80%')).toHaveCount(1)
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await drawer.locator('#channel-quota-limits > summary').click()
  await expect(drawer.getByRole('progressbar', { name: 'Fable · 7天额度用量' })).toHaveAttribute('aria-valuenow', '37')
  await expect(drawer.getByText('Fable · 7天', { exact: true })).toBeVisible()
  // 渠道配的 80% 周上限是账号 7 天窗口的：只有那一条画了竖线，Fable 周限额不带
  await expect(drawer.getByTitle('上限 80%')).toHaveCount(1)
})

test('default creation leaves all optional sections folded and submits unchanged defaults', async ({ page }) => {
  const drawer = await newChannel(page, 'anthropic', false)
  let saved: Json | undefined
  await page.route('**/admin/channels', async (route) => {
    if (route.request().method() === 'GET') return route.fallback()
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { channel_id: 42, channel_key_id: 7 } })
  })
  // 可选段分在两步里，都默认收起
  for (const id of ['channel-pools', 'channel-limits']) {
    await expect(drawer.locator(`#${id}`)).not.toHaveAttribute('open')
    await expect(drawer.locator(`#${id} > summary`)).toBeVisible()
  }
  await gotoStep(drawer, '接入')
  for (const id of ['channel-connection-options', 'channel-client-options']) {
    await expect(drawer.locator(`#${id}`)).not.toHaveAttribute('open')
    await expect(drawer.locator(`#${id} > summary`)).toBeVisible()
  }
  await nextStep(drawer)
  await drawer.getByRole('button', { name: '新建', exact: true }).click()
  await expect.poll(() => saved).toEqual({
    name: 'new-controlled-channel', provider: 'anthropic', api_base: '', credential: 'mock-api-key',
    models: ['mock-model'], priority: 0, cost_milli: 1000,
    settings: { thinking_to_content: false, bill_by_response_model: false, strip_request_fields: [] },
    pools: [{ pool_code: 'default', priority_override: null, weight_override: null }],
  })
})

test('folding common controls preserves drafts and keeps validation errors visible', async ({ page }) => {
  const drawer = await newChannel(page)
  await drawer.locator('#d-concurrency').fill('3')
  await drawer.locator('#channel-failure_threshold').fill('4')
  await drawer.locator('#channel-limits > summary').click()
  await expect(drawer.locator('#channel-limits > summary')).toContainText('并发上限 3')
  await expect(drawer.locator('#channel-limits > summary')).toContainText('连续失败 4 次')
  await drawer.locator('#channel-limits > summary').focus()
  await page.keyboard.press('Enter')
  await expect(drawer.locator('#channel-failure_threshold')).toHaveValue('4')
  await drawer.locator('#d-concurrency').fill('0')
  await drawer.locator('#channel-limits > summary').click()
  await expect(drawer.getByRole('alert')).toContainText('并发上限请输入')
  await expect(drawer.getByRole('button', { name: '新建', exact: true })).toBeDisabled()
  await drawer.locator('#channel-limits > summary').focus()
  await page.keyboard.press('Space')
  await drawer.locator('#d-concurrency').fill('3')
  await expect(drawer.getByRole('button', { name: '新建', exact: true })).toBeEnabled()
})

test('required cloud and pass-through addresses remain visible', async ({ page }) => {
  const drawer = await newChannel(page, 'openai', false)
  // 地址在第一步；没有缺省地址的协议不填地址就过不了这一步
  await gotoStep(drawer, '接入')
  await expect(drawer.locator('#d-base')).not.toBeVisible()
  const next = drawer.getByRole('button', { name: '下一步', exact: true })
  for (const provider of ['azure', 'bedrock', 'vertex', 'custom_pass']) {
    await drawer.locator('#d-provider').selectOption(provider)
    await drawer.locator('#d-cred').fill('mock-credential')
    await expect(drawer.locator('#d-base')).toBeVisible()
    await drawer.locator('#d-base').fill('')
    await expect(next).toBeDisabled()
    await expect(drawer.locator('[data-slot="step-hint"]')).toHaveText('这个协议没有缺省地址，请填写 API 地址。')
    await drawer.locator('#d-base').fill('https://upstream.example.com')
    await expect(next).toBeEnabled()
  }
  await next.click()
  await expect(drawer.getByRole('button', { name: '新建', exact: true })).toBeEnabled()
})

test('a Claude Code profile can restrict the channel to the real client and folds the switch into its summary', async ({ page }) => {
  const profiled = { ...channel, provider: 'anthropic_max', settings: { extensions: {
    client_profile: { name: 'claude-code', mode: 'auto', revision: '2.1.301' } } } }
  await prepare(page, [profiled])
  let saved: Json | undefined
  await page.route('**/admin/channels/42', async (route) => {
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '请求与计费行为', exact: true }).click()
  const section = drawer.locator('#channel-client-options')
  await section.locator('summary').click()
  const toggle = section.getByRole('switch', { name: '仅接受 Claude Code 客户端' })
  await expect(toggle).not.toBeChecked()
  await toggle.check()
  await expect(section.locator('summary')).toContainText('仅 Claude Code')
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => saved).toMatchObject({ settings: { extensions: {
    client_profile: { name: 'claude-code', mode: 'auto', native_only: true } } } })
  await page.screenshot({ path: 'test-results/native-only.png', fullPage: false })
})

test('subscription channels trust upstream usage by default and the drawer only sends the flag when it changes', async ({ page }) => {
  const subscription = { ...channel, provider: 'codex', settings: {}, trust_upstream_usage: true }
  const relay = { ...channel, id: 43, name: 'relay-channel', settings: {}, trust_upstream_usage: false }
  await prepare(page, [subscription, relay])
  const saved: Record<number, Json> = {}
  await page.route(/\/admin\/channels\/4[23]$/, async (route) => {
    saved[Number(route.request().url().split('/').pop())] = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  const open = async (name: string) => {
    await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: '编辑', exact: true }).click()
    const drawer = page.locator('[data-slot="channel-edit-workspace"]')
    await drawer.getByRole('tab', { name: '请求与计费行为', exact: true }).click()
    return drawer
  }

  let drawer = await open(subscription.name)
  const options = drawer.locator('#channel-behavior-options')
  const trust = options.getByRole('switch', { name: '信任上游用量' })
  await expect(trust).toBeChecked()
  await expect(options).toContainText('订阅号直连官方')
  await expect(options.locator('summary')).toContainText('使用默认设置')
  await trust.uncheck()
  await expect(options.locator('summary')).toContainText('已自定义')
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => saved[42]).toMatchObject({ trust_upstream_usage: false })
  await expect(drawer.getByRole('button', { name: '关闭编辑' })).toBeEnabled()
  await drawer.getByRole('button', { name: '关闭编辑' }).click()
  await expect(drawer).toBeHidden()

  // An untouched switch is not sent, so a list row without the field cannot reset it.
  drawer = await open(relay.name)
  await expect(drawer.locator('#channel-behavior-options').getByRole('switch', { name: '信任上游用量' })).not.toBeChecked()
  await drawer.locator('#channel-behavior-options').getByRole('switch', { name: '思维链转为正文' }).check()
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => saved[43]).toBeDefined()
  expect(saved[43]).not.toHaveProperty('trust_upstream_usage')
})

test('the scheduling switch toggles a channel and the account test streams pinned output', async ({ page }) => {
  const subscription = { ...channel, provider: 'anthropic_max', models: ['model-a', 'model-b'], settings: {},
    keys: [{ ...keyRow(7), credential_kind: 1, account_label: 'ops@example.com' }, { ...keyRow(8), credential_kind: 1 }] }
  await prepare(page, [subscription])
  let status: Json | undefined, tried: Json | undefined
  await page.route('**/admin/channels/42/status', async (route) => {
    status = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  await page.route('**/admin/channels/42/try', async (route) => {
    tried = route.request().postDataJSON()
    const chunk = (v: object) => `data: ${JSON.stringify(v)}\n\n`
    return route.fulfill({ contentType: 'text/event-stream', body:
      chunk({ choices: [{ delta: { content: 'Hello from ' } }] }) + chunk({ choices: [{ delta: { content: 'the pinned account' } }] })
      + chunk({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 5 } }) + 'data: [DONE]\n\n' })
  })
  const row = page.getByRole('row').filter({ hasText: channel.name })
  await expect(row).toContainText('Claude')
  await expect(row).toContainText('订阅')
  const toggle = row.getByRole('switch', { name: `参与调度：${channel.name}` })
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect.poll(() => status).toEqual({ status: 2 })

  await row.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '测试输出', exact: true }).click()
  const drawer = page.getByRole('dialog')
  await drawer.locator('#try-model').selectOption('model-b')
  await drawer.locator('#try-key').selectOption('7')
  await drawer.locator('#try-prompt').fill('ping')
  await drawer.getByRole('button', { name: '开始测试', exact: true }).click()
  await expect(drawer.getByRole('log')).toHaveText('Hello from the pinned account')
  await expect(drawer).toContainText('输入 9 / 输出 5 tokens')
  expect(tried).toEqual({ model: 'model-b', prompt: 'ping', key_id: 7 })
})

test('测试输出：收到部分内容再停止，不把中断标为完成，能重新测试', async ({ page }) => {
  await prepare(page, [{ ...channel, keys: [keyRow(7)] }])
  await page.evaluate(() => {
    const original = window.fetch
    let attempt = 0
    window.fetch = async (input, init) => {
      if (input !== '/admin/channels/42/try') return original(input, init)
      const first = ++attempt === 1
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const content = first ? 'partial' : 'second'
          const delta = JSON.stringify({ choices: [{ delta: { content } }] })
          controller.enqueue(new TextEncoder().encode(`data: ${delta}\n\n`))
          if (first) init?.signal?.addEventListener('abort', () => controller.close(), { once: true })
          else controller.close()
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    }
  })
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '测试输出', exact: true }).click()
  const drawer = page.getByRole('dialog')
  const start = drawer.getByRole('button', { name: '开始测试', exact: true })
  await start.click()
  await expect(drawer.getByRole('log')).toHaveText('partial')
  await drawer.getByRole('button', { name: '停止', exact: true }).click()
  await expect(drawer.getByText('已停止', { exact: true })).toBeVisible()
  await expect(drawer.getByRole('log')).toHaveText('partial')
  await expect(drawer.getByText('完成', { exact: true })).toHaveCount(0)
  await start.click()
  await expect(drawer.getByRole('log')).toHaveText('second')
  await expect(drawer.getByText('完成', { exact: true })).toBeVisible()
})

test('an account test failure shows the gateway error', async ({ page }) => {
  await prepare(page, [{ ...channel, keys: [keyRow(7)] }])
  await page.route('**/admin/channels/42/try', (route) => route.fulfill({ status: 503,
    json: { error: { code: 'no_available_channel', message: 'no_available_channel', type: 'okapi_error' } } }))
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '测试输出', exact: true }).click()
  const drawer = page.getByRole('dialog')
  await expect(drawer.locator('#try-key')).toHaveCount(0)
  await drawer.getByRole('button', { name: '开始测试', exact: true }).click()
  await expect(drawer.getByRole('log')).toContainText('无可用渠道')
  await expect(drawer).toContainText('失败')
})

test('Codex channel can accept only official clients within a version window', async ({ page }) => {
  await prepare(page, [{ ...channel, provider: 'codex', settings: {} }])
  let saved: Json | undefined
  await page.route('**/admin/channels/42', async (route) => {
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '请求与计费行为', exact: true }).click()
  await drawer.locator('#channel-codex-client > summary').click()
  await expect(drawer.locator('#d-codex-min')).toHaveCount(0)
  await drawer.getByRole('switch', { name: '仅接受 Codex 官方客户端', exact: true }).click()
  await drawer.locator('#d-codex-min').fill('0.150.0')
  await expect(drawer.locator('#channel-codex-client > summary')).toContainText('仅官方客户端 · ≥ 0.150.0')
  await drawer.getByRole('button', { name: '保存', exact: true }).last().click()
  await expect.poll(() => saved).toMatchObject({ settings: { extensions: { codex_client: { official_only: true, min_version: '0.150.0' } } } })
  expect((saved as { settings: { extensions: { codex_client: Json } } }).settings.extensions.codex_client).not.toHaveProperty('max_version')
})

test('any channel can restrict allowed clients on create and edit, shows a card badge, and clears cleanly', async ({ page }) => {
  const drawer = await newChannel(page, 'openai', false)
  let created: Json | undefined
  await page.route('**/admin/channels', async (route) => {
    if (route.request().method() === 'GET') return route.fallback()
    created = route.request().postDataJSON()
    return route.fulfill({ json: { channel_id: 42, channel_key_id: 7 } })
  })
  const section = drawer.locator('#channel-allowed-clients')
  await section.locator('> summary').click()
  await section.locator('[data-client-id="claude-code"]').click()
  await section.locator('[data-client-id="zcode"]').click()
  await expect(section.locator('> summary')).toContainText('仅限 Claude Code, ZCode')
  await drawer.getByRole('button', { name: '新建', exact: true }).click()
  await expect.poll(() => created).toMatchObject({
    settings: { allowed_clients: ['claude-code', 'zcode'] },
  })

  await prepare(page, [{ ...channel, settings: { allowed_clients: ['claude-code', 'zcode'] } }])
  let patched: Json | undefined
  await page.route('**/admin/channels/42', async (route) => {
    patched = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  const badge = page.getByRole('row').filter({ hasText: channel.name }).locator('[data-slot="channel-allowed-clients"]')
  await expect(badge).toContainText('Claude Code, ZCode')
  await badge.click()
  const editDrawer = page.getByRole('dialog')
  const editSection = editDrawer.locator('#channel-allowed-clients')
  await expect(editSection.locator('[data-client-id="claude-code"]')).toHaveAttribute('aria-pressed', 'true')
  await editSection.locator('#d-allowed-clients-custom').fill('Bad Client')
  await expect(editSection.locator('#d-allowed-clients-custom')).toHaveAttribute('aria-invalid', 'true')
  await editSection.locator('#d-allowed-clients-custom').fill('my-agent')
  await editSection.getByRole('button', { name: '添加', exact: true }).click()
  await expect(editSection.locator('> summary')).toContainText('仅限 3 个客户端')
  await editSection.getByRole('button', { name: '清空限制', exact: true }).click()
  await expect(editSection.locator('> summary')).toContainText('默认')
  await editDrawer.getByRole('button', { name: '保存', exact: true }).last().click()
  await expect.poll(() => patched).toBeDefined()
  expect(patched).toEqual({ settings_patch: { allowed_clients: null } })
})

test('route diagnosis lets simulating a client and reports client_not_allowed', async ({ page }) => {
  await prepare(page, [{ ...channel, settings: { allowed_clients: ['zcode'] } }])
  let diagUrl = ''
  await page.route('**/admin/diagnose/route*', async (route) => {
    diagUrl = route.request().url()
    return route.fulfill({
      json: {
        endpoint: '/v1/chat/completions',
        available_endpoints: ['/v1/chat/completions'],
        client: 'curl',
        model: { requested: 'mock-model', canonical: 'mock-model', active: true, priced: true, via_alias: false, fallback_models: [] },
        scope: { group_code: null, group_ratio: null, pools: ['default'], pool_code: 'default', pool_source: 'default', pool_chain: ['default'], routing_strategy: 'priority_weighted' },
        channels: [{
          channel_id: 42, name: channel.name, provider: 'openai', status: 1, priority: 0, pools: ['default'],
          allowed_clients: ['zcode'], via_fallback: false, excluded: 'client_not_allowed',
          keys: [{ key_id: 7, status: 1, cooldown_until: null, weight: 1, ok: false, reason: 'client_not_allowed' }],
        }],
        candidates: 0,
        verdict: 'client_not_allowed',
        fallbacks: [],
      },
    })
  })
  await page.getByRole('button', { name: '路由诊断', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('#diag-model').fill('mock-model')
  await dialog.locator('#diag-client').selectOption('curl')
  await dialog.getByRole('button', { name: '诊断', exact: true }).click()
  await expect.poll(() => new URL(diagUrl).searchParams.get('client')).toBe('curl')
  await expect(dialog).toContainText('渠道客户端白名单不放行所选客户端')
  await expect(dialog).toContainText('限客户端：ZCode')
})
