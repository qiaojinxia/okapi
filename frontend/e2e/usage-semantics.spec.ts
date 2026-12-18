import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { overviewSearch } from '../src/features/portal-overview/search'
import { portalLogSearch } from '../src/features/logs/search'
import { sumByModel } from '../src/features/portal-overview/types'
import { cacheAmount, cacheHit } from '../src/features/portal-overview/cache-metrics'
import { segments } from '../src/features/portal-overview/token-segments'

const usageRow = { day: '2026-09-27', model: 'model-a', requests: 2, prompt_tokens: 1000, cached_tokens: 0,
  cache_read_known_requests: 2, cache_write_known_requests: 2, cache_write_tokens: 0, completion_tokens: 100,
  reasoning_tokens: 0, amount_micro: 10000, discount_micro: 500, errors: 0 }
const report = () => ({ scope: 'user', days: 7, live: null, data: [usageRow], total: { ...usageRow,
  tokens: 1100, cache_hit_bp: 0, avg_rpm_micro: 100, avg_tpm_micro: 1000,
  avg_ttft_ms: 150, ttft_samples: 1, avg_latency_ms: 1000, success_rate_bp: 10000, tokens_per_1k_sec: 50000 } })

async function prepare(page: Page, mode: 'account' | 'key' | 'legacy' | 'signed-out' = 'account') {
  const requests: URL[] = []
  await page.addInitScript((mode) => {
    localStorage.setItem('okapi.lang', 'zh-CN')
    if (mode !== 'signed-out') localStorage.setItem('okapi.key', 'usage-fixture')
    if (mode === 'account' || mode === 'key') localStorage.setItem('okapi.login-mode', mode)
    localStorage.setItem('okapi.guide.1', 'dismissed')
  }, mode)
  await page.route('**/*', (route) => {
    const request = route.request(), url = new URL(request.url())
    if (request.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (!/^\/(api|auth)\//.test(url.pathname)) return route.continue()
    requests.push(url)
    const responses: Record<string, unknown> = {
      '/api/me': { user_id: 1, key_id: 2, key_name: 'work-key', key_prefix: 'sk-prefix', has_web_session: true, group: 'default', role: 1, permissions: [], balance_micro: 10000000, subscription_remaining_micro: 0 },
      '/api/notice': { notice: null }, '/api/pricing': { models: [], groups: [] },
      '/api/me/stats/breakdown': report(), '/api/me/logs': { data: [], next_before: null },
      '/api/me/stats/activity': { year: 2026, today: '2026-09-27', first_year: 2026, timezone: 'UTC', scope: url.searchParams.get('scope'), data: [] },
      '/api/registration': { mode: 'open', email_verification: false, new_user_credit_micro: 0 },
      '/auth/oauth-providers': { providers: [] }, '/auth/login': { ok: true }, '/auth/session-key': { api_key: 'web-fixture' },
    }
    return route.fulfill({ json: responses[url.pathname] ?? { data: [] } })
  })
  return requests
}

for (const role of ['owner', 'member', 'restricted']) test(`退款定位 ${role}：遵守原有权限，单次核对不覆盖本密钥偏好`, async ({ page }) => {
  const requests = await prepare(page, 'key')
  await page.addInitScript(() => localStorage.setItem('okapi.usage-scope', 'key'))
  const requestId = 'bd398d88-7b2b-440e-962a-257ee91303f4'
  await page.route('**/api/me', route => route.fulfill({ json: {
    user_id: 1, wallet_user_id: role === 'member' ? 9 : 1, role: 1, key_id: 2, has_web_session: false,
    key_limits: { restricted: role === 'restricted' }, group: 'default', permissions: [], balance_micro: 3000000,
  } }))
  await page.route('**/api/me/ledger?*', route => route.fulfill({ json: { next_before: null, data: [{
    event_id: 1, event_type: 'refund', source: 'admin', request_id: requestId, created_at: '2026-11-01T10:00:00Z',
    tags: [], pool: 0, delta_micro: 1230000, balance_after_micro: 2400000,
  }] } }))
  await page.goto('/portal/ledger')
  await page.getByRole('link', { name: /查看这笔退款/ }).click()
  const scope = role === 'owner' ? 'user' : 'key'
  for (const endpoint of ['/api/me/logs', '/api/me/logs/stat']) {
    await expect.poll(() => requests.some(r => r.pathname === endpoint && r.searchParams.get('request_id') === requestId && r.searchParams.get('scope') === scope)).toBe(true)
  }
  if (role === 'owner') await expect(page.getByRole('button', { name: '全账户', exact: true })).toHaveAttribute('aria-pressed', 'true')
  else {
    await expect(page.getByRole('button', { name: '全账户', exact: true })).toHaveCount(0)
    await page.goto(`/portal/logs?request_id=${requestId}&scope=user`)
    await expect(page.locator('[data-slot=log-filters]')).toContainText('本密钥')
    expect(requests.some(r => r.pathname.startsWith('/api/me/logs') && r.searchParams.get('scope') === 'user')).toBe(false)
  }
  await page.getByRole('button', { name: '清除定位条件' }).click()
  await expect(page.getByRole('button', { name: '本密钥', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => localStorage.getItem('okapi.usage-scope'))).toBe('key')
})

test('退款定位：保留指定密钥时移除请求 ID，不能静默改查登录密钥', async ({ page }) => {
  const requests = await prepare(page, 'key')
  await page.addInitScript(() => localStorage.setItem('okapi.usage-scope', 'key'))
  await page.goto('/portal/logs?scope=user&api_key_id=9&request_id=bd398d88-7b2b-440e-962a-257ee91303f4')
  await page.getByRole('textbox', { name: '请求 ID', exact: true }).clear()
  await page.getByRole('button', { name: '搜索', exact: true }).click()
  await expect.poll(() => requests.some(r => r.pathname === '/api/me/logs' && r.searchParams.get('scope') === 'user'
    && r.searchParams.get('api_key_id') === '9' && !r.searchParams.has('request_id'))).toBe(true)
})

test('支付订单 320px：时间、用途、实付与状态同屏，订单号展示尾号但复制完整值', async ({ page }) => {
  await prepare(page)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.setViewportSize({ width: 320, height: 844 })
  const no = 'okp20261215013000ABC99872'
  await page.route('**/api/me/orders?*', route => route.fulfill({ json: { data: [1, 2].map(id => ({
    id, order_no: id === 1 ? no : 'okp20261215013000WAL97823', kind: id === 1 ? 'subscription' : 'wallet', plan_name: id === 1 ? 'Pro 月付' : null,
    amount_micro: 15000000, pay_amount: '108.00', currency: 'CNY', gateway: 'alipay', status: id === 1 ? 1 : 0,
    created_at: '2026-12-15T01:30:00Z', paid_at: id === 1 ? '2026-12-15T01:48:00Z' : null,
  })), next_before: null } }))
  await page.goto('/portal/ledger?tab=orders')
  const paid = page.locator('tbody tr').first()
  for (const label of ['Pro 月付', '108.00 CNY', '已支付', '…ABC99872']) await expect(paid.getByText(label)).toBeInViewport({ ratio: 1 })
  await expect(paid).toContainText('支付时间')
  await expect(page.locator('tbody tr').last()).toContainText('钱包充值')
  await expect(page.locator('tbody tr').last()).toContainText('待支付')
  await paid.getByRole('button', { name: '复制' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(no)
  expect(await page.locator('main table').evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true)
})

test('明确 key 范围保留在 URL，模型缓存覆盖按请求数累加', () => {
  expect(overviewSearch({ scope: 'key' }).scope).toBe('key')
  expect(portalLogSearch({ scope: 'key' }).scope).toBe('key')
  const row = sumByModel([usageRow, { ...usageRow, cache_read_known_requests: 0 }]).get('model-a')!
  expect(row.requests).toBe(4)
  expect(row.cache_read_known_requests).toBe(2)
})

for (const mode of ['account', 'legacy'] as const) {
  test(`${mode} 账号登录：总览、日志、个人页都看账户，不暴露登录凭证的空统计`, async ({ page }) => {
    const requests = await prepare(page, mode)
    for (const [path, endpoint] of [['/portal?scope=key', '/api/me/stats/breakdown'], ['/portal/logs?scope=key', '/api/me/logs'], ['/portal/profile', '/api/me/stats/activity']]) {
      await page.goto(path)
      await expect(page.getByText('账户全部密钥', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: '本密钥', exact: true })).toHaveCount(0)
      await expect.poll(() => requests.filter((r) => r.pathname === endpoint).at(-1)?.searchParams.get('scope')).toBe('user')
    }
    expect(requests.filter((r) => r.pathname.startsWith('/api/me/stats/') || r.pathname === '/api/me/logs').every((r) => r.searchParams.get('scope') === 'user')).toBe(true)
  })
}

test('API Key 登录仍默认本密钥，即使浏览器保留同账户会话；切换后跨页沿用并可显式切回', async ({ page }) => {
  const requests = await prepare(page, 'key')
  await page.goto('/portal')
  await expect(page.getByRole('button', { name: '本密钥', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('work-key · sk-prefix', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '全账户', exact: true }).click()
  await page.getByRole('link', { name: '调用明细', exact: true }).click()
  await expect.poll(() => requests.filter((r) => r.pathname === '/api/me/logs').at(-1)?.searchParams.get('scope')).toBe('user')
  await page.goto('/portal/profile')
  await expect.poll(() => requests.filter((r) => r.pathname === '/api/me/stats/activity').at(-1)?.searchParams.get('scope')).toBe('user')
  await page.goto('/portal?scope=key')
  await expect(page.getByRole('button', { name: '本密钥', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => requests.filter((r) => r.pathname === '/api/me/stats/breakdown').at(-1)?.searchParams.get('scope')).toBe('key')
})

test('邮箱登录与 OAuth 兑换记录账户模式', async ({ page }) => {
  await prepare(page, 'signed-out')
  await page.goto('/')
  await page.getByLabel('邮箱', { exact: true }).fill('fixture@example.test')
  await page.getByLabel('密码', { exact: true }).fill('fixture-password')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByText('账户全部密钥', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('okapi.login-mode'))).toBe('account')
  await page.evaluate(() => { localStorage.removeItem('okapi.key'); localStorage.removeItem('okapi.login-mode') })
  await page.goto('/?oauth=done')
  await expect(page.getByText('账户全部密钥', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('okapi.login-mode'))).toBe('account')
})

test('首字延迟常驻显示，有样本显示毫秒，无样本和错误分别解释', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/portal')
  const metrics = page.getByRole('region', { name: '调用质量', exact: true })
  await expect(metrics).toContainText('首字延迟（TTFT）')
  await expect(metrics).toContainText('150 ms')
  await expect(metrics).toContainText('1 个已采集首字样本')
  await page.screenshot({ path: 'test-results/usage-semantics-desktop.png', fullPage: true, animations: 'disabled' })
  const empty = report(); empty.total.avg_ttft_ms = null as unknown as number; empty.total.ttft_samples = 0
  await page.route('**/api/me/stats/breakdown?*', (route) => route.fulfill({ json: empty }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(metrics).toContainText('暂无首字样本')
  await page.route('**/api/me/stats/breakdown?*', (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(metrics).toContainText('统计暂不可用')
  await expect(metrics).not.toContainText('150 ms')
})

test('吞吐量全量口径不完整（窗口里有失败请求）时显示实测样本值并注明样本数，不显示「—」', async ({ page }) => {
  await prepare(page)
  await page.setViewportSize({ width: 1440, height: 1000 })
  const partial = report()
  Object.assign(partial.total, { requests: 13, tokens_per_1k_sec: null, observed_output_tps_milli: 39040, output_tps_samples: 12 })
  await page.route('**/api/me/stats/breakdown?*', (route) => route.fulfill({ json: partial }))
  await page.goto('/portal')
  const metrics = page.getByRole('region', { name: '调用质量', exact: true })
  await expect(metrics).toContainText('39 Token/s')
  await expect(metrics.getByText('实测样本 12 / 13 次')).toHaveAttribute('title', /当前数据不完整/)
  // 全量口径齐全时只显示数值，不挂样本说明
  await page.route('**/api/me/stats/breakdown?*', (route) => route.fulfill({ json: report() }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(metrics).toContainText('50 Token/s')
  await expect(metrics).not.toContainText('实测样本')
  // 没有任何样本时仍是「—」
  const none = report()
  Object.assign(none.total, { tokens_per_1k_sec: null, observed_output_tps_milli: null, output_tps_samples: 0 })
  await page.route('**/api/me/stats/breakdown?*', (route) => route.fulfill({ json: none }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(metrics.getByTitle('—', { exact: true }).last()).toBeVisible()
  await expect(metrics).not.toContainText('Token/s')
})

test('缓存零命中与缺失分开，不把折扣说成缓存节省', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal')
  const kpis = page.getByRole('region', { name: '用量概览', exact: true })
  const ranking = page.getByRole('region', { name: '模型消费排行', exact: true })
  await expect(kpis).toContainText('缓存命中 0.0%')
  await expect(kpis).toContainText('已省 US$0.0005')
  const missingWrite = { ...report(), total: { ...report().total, cache_write_tokens: null } }
  await page.route('**/api/me/stats/breakdown?*', (route) => route.fulfill({ json: missingWrite }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(kpis).toContainText('缓存命中 0.0%')
  // 读取一次都没上报：命中率是未知，不是零
  const unknown = { ...report(), data: [{ ...usageRow, cache_read_known_requests: 0, cache_hit_bp: null, cache_write_tokens: null }], total: { ...report().total, cache_read_known_requests: 0, cache_hit_bp: null, cache_write_tokens: null } }
  await page.route('**/api/me/stats/breakdown?*', (route) => route.fulfill({ json: unknown }))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(kpis).toContainText('缓存命中 —')
  await expect(kpis).not.toContainText('缓存命中 0.0%')
  await expect(ranking).not.toContainText('缓存')
})

test('缓存样本率按输入 Token 加权，未知请求不会变成零命中', () => {
  const model = sumByModel([
    { ...usageRow, requests: 2, cached_tokens: 800, cache_hit_bp: null, measured_cache_hit_bp: 8000,
      measured_cache_hit_requests: 1, measured_prompt_tokens: 1000, measured_cache_read_tokens: 800 },
    { ...usageRow, day: '2026-09-28', prompt_tokens: 9000, cached_tokens: 8100, cache_hit_bp: null,
      measured_cache_hit_bp: 9000, measured_cache_hit_requests: 1, measured_prompt_tokens: 9000, measured_cache_read_tokens: 8100 },
  ]).get('model-a')!
  expect(cacheHit(model)).toEqual({ bp: 8900, partial: true, samples: 2 })
  expect(cacheHit({ requests: 2, cache_hit_bp: null, measured_cache_hit_requests: 1, measured_cache_hit_bp: 0 })).toEqual({ bp: 0, partial: true, samples: 1 })
  expect(cacheHit({ requests: 2, cache_hit_bp: null })).toEqual({ bp: null, partial: false, samples: 0 })
})

test('只采到部分缓存样本时，指标卡和模型排行都写明样本数', async ({ page }) => {
  await prepare(page)
  const row = { ...usageRow, requests: 3, cached_tokens: 800, errors: 1, cache_read_known_requests: 2,
    cache_hit_bp: null, cache_write_tokens: null, measured_cache_hit_bp: 8000,
    measured_cache_hit_requests: 2, measured_prompt_tokens: 1000, measured_cache_read_tokens: 800 }
  const partial = { ...report(), data: [row], total: { ...report().total, ...row } }
  await page.route('**/api/me/stats/breakdown?*', (route) => route.fulfill({ json: partial }))
  await page.goto('/portal')
  await expect(page.getByText('已采集缓存命中 80.0%（2 / 3 次）').first()).toBeVisible()
  // 排行里同样写明只是部分样本
  await expect(page.getByRole('region', { name: '模型消费排行', exact: true })).toContainText('缓存 80.0%（2 / 3 次）')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: 'test-results/cache-measured-mobile.png', fullPage: true, animations: 'disabled' })
})

test('跨日期折叠保留部分写入量，图表不重复累加缓存', () => {
  const unknown = { ...usageRow, cache_read_known_requests: 0, cache_write_known_requests: 0, cache_write_tokens: null }
  const observed = { ...usageRow, day: '2026-09-28', cached_tokens: 90, cache_read_known_requests: 1,
    cache_write_known_requests: 1, cache_write_tokens: null, recorded_cache_write_tokens: 20 }
  for (const rows of [[unknown, observed], [observed, unknown]]) {
    const model = sumByModel(rows).get('model-a')!
    expect(cacheAmount(model, 'read')).toEqual({ tokens: 90, partial: true })
    expect(cacheAmount(model, 'write')).toEqual({ tokens: 20, partial: true })
    expect(model.cache_write_tokens).toBeNull()
    const parts = segments(model)
    expect(parts.find((part) => part.key === 'write')?.value).toBe(20)
    expect(parts.reduce((sum, part) => sum + part.value, 0)).toBe(model.prompt_tokens + model.completion_tokens)
  }
})
