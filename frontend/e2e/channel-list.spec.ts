import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { channelCreatePanel, toModelsStep } from './channel-steps'

// 渠道列表的版面与行内交互：状态分段筛选、「···」行菜单、行内五块信息（渠道 / 状态 / 用量 / 额度 / 调度操作）。
// 接口桩，不碰数据库；固定"现在"让「今天 HH:mm」「x 分钟后」这类文案可重复。

type Json = Record<string, unknown>

const NOW = new Date('2026-10-23T21:00:00')
const nowSec = Math.floor(NOW.getTime() / 1000)
const unix = (iso: string) => Math.floor(new Date(iso).getTime() / 1000)

const key = (over: Json = {}) => ({
  id: 11, status: 1, failed_count: 0, cooldown_until: null, last_error: null, weight: 1,
  max_concurrency: null, credential_kind: 1, oauth_refreshable: true, ...over,
})

const base = {
  priority: 0, settings: {}, pools: ['default'], pool_members: [], cost_milli: 1000,
  egress: { mode: 'inherit' }, last_test: null, last_balance: null,
}

const ALICE = {
  ...base, id: 1, name: 'alice.dev@gmail.com', provider: 'anthropic_max', api_base: 'https://api.anthropic.com',
  status: 1, models: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
  keys: [key({ id: 11, credential_expires_at: unix('2026-10-24T01:50:00'), account_label: 'alice.dev@gmail.com', account_plan: 'pro' })],
  egress: { mode: 'proxy', proxy_id: 1 },
  last_test: { ok: true, latency_ms: 1104, at: '2026-10-16T22:06:00' },
}
const BOB = {
  ...base, id: 2, name: 'bob-team', provider: 'anthropic_max', api_base: 'https://api.anthropic.com',
  status: 1, models: ['claude-sonnet-4-5'],
  keys: [key({ id: 21, credential_expires_at: unix('2026-10-23T23:21:00'), account_label: 'bob@hot-shot.com', account_plan: 'max_5x' })],
  last_test: { ok: true, latency_ms: 1656, at: '2026-10-23T20:24:00' },
}
const CAROL = {
  ...base, id: 3, name: 'carol@outlook.com', provider: 'codex', api_base: 'https://chatgpt.com/backend-api/codex',
  status: 1, priority: 2, models: ['gpt-5.1-codex', 'gpt-5.1'],
  keys: [
    key({ id: 31, credential_expires_at: unix('2026-10-23T08:00:00'), account_label: 'carol@outlook.com', account_plan: 'plus' }),
    key({ id: 32, status: 2, cooldown_until: '2026-10-23T21:20:00', credential_expires_at: unix('2026-10-25T08:00:00'), account_plan: 'plus' }),
  ],
  last_test: { ok: false, latency_ms: 0, error_code: 'upstream_timeout', at: '2026-10-23T19:40:00' },
}
const OPENAI = {
  ...base, id: 4, name: 'openai-main', provider: 'openai', api_base: 'https://api.openai.com/v1',
  status: 1, priority: 5, models: ['gpt-5', 'gpt-5-mini', 'o4-mini'],
  keys: [key({ id: 41, credential_kind: 0 }), key({ id: 42, credential_kind: 0 })],
  pools: [], egress: { mode: 'direct' },
  last_test: { ok: true, latency_ms: 640, at: '2026-10-23T20:41:00' },
  last_balance: { probe: 'openai', currency: 'USD', balance_micro: 12_340_000, at: '2026-10-23T20:45:00' },
}
const SPARE = {
  ...base, id: 5, name: 'spare-compat', provider: 'openai_compat', api_base: 'https://relay.example.com/v1',
  status: 2, models: ['gpt-4o-mini'], keys: [key({ id: 51, credential_kind: 0 })],
}
const CHANNELS = [ALICE, BOB, CAROL, OPENAI, SPARE]

const PROVIDERS = {
  data: [
    { id: 'openai', account: { quota: false, refresh: false, subscription: null } },
    { id: 'openai_compat', account: { quota: false, refresh: false, subscription: null } },
    { id: 'anthropic_max', account: { quota: true, refresh: true, subscription: { quota_scope: 'session', window_secs: 18000, quota_windows: [18000, 604800] } } },
    { id: 'codex', account: { quota: true, refresh: true, subscription: { quota_scope: 'total', window_secs: null, quota_windows: [18000, 604800] } } },
  ],
}

const quota = (windows: Json[]) => ({ timezone: 'UTC', quotas: [{ key_id: 1, quota: { observed_at: nowSec, allowed: true, windows } }] })
const QUOTAS: Record<string, Json> = {
  '1': quota([
    { name: '5h', used_percent: 0, resets_at: null, window_secs: 18000 },
    { name: '7d', used_percent: 0, resets_at: nowSec + (5 * 24 + 22) * 3600, window_secs: 604800 },
  ]),
  '2': quota([
    { name: '5h', used_percent: 55, resets_at: nowSec + 15 * 60, window_secs: 18000 },
    { name: '7d', used_percent: 18, resets_at: nowSec + (5 * 24 + 10) * 3600, window_secs: 604800 },
  ]),
  '3': quota([
    { name: '5h', used_percent: 92, resets_at: nowSec + 50 * 60, window_secs: 18000 },
    { name: '7d', used_percent: 74, resets_at: nowSec + (2 * 24 + 3) * 3600, window_secs: 604800 },
  ]),
}

const HEALTH = {
  data: [
    { channel_id: 1, name: 'a', provider: 'anthropic_max', requests: 1, errors: 0, error_rate_bp: 0, ttft_p50_ms: 800, ttft_p95_ms: 900, ttft_p99_ms: 900, failovers: 0, sticky_rate_bp: 0, tokens_per_1k_sec: 0, amount_micro: 0 },
    { channel_id: 2, name: 'b', provider: 'anthropic_max', requests: 536, errors: 0, error_rate_bp: 0, ttft_p50_ms: 900, ttft_p95_ms: 1800, ttft_p99_ms: 2400, failovers: 0, sticky_rate_bp: 0, tokens_per_1k_sec: 0, amount_micro: 0 },
    { channel_id: 3, name: 'c', provider: 'codex', requests: 80, errors: 12, error_rate_bp: 1500, ttft_p50_ms: 900, ttft_p95_ms: 3000, ttft_p99_ms: 4000, failovers: 5, sticky_rate_bp: 0, tokens_per_1k_sec: 0, amount_micro: 0 },
  ],
}

const USAGE = {
  data: [
    { channel_id: 1, requests: 2085, prompt_tokens: 600_000_000, cached_tokens: 400_000_000, completion_tokens: 40_000_000, amount_micro: 314_680_000, upstream_cost_micro: 200_000_000 },
    { channel_id: 2, requests: 4391, prompt_tokens: 1_500_000_000, cached_tokens: 900_000_000, completion_tokens: 130_000_000, amount_micro: 737_870_000, upstream_cost_micro: 500_000_000 },
  ],
}

type ChannelMocks = { onList?: (url: URL) => void; channels?: typeof CHANNELS }

async function installChannelMocks(page: Page, { onList, channels = CHANNELS }: ChannelMocks = {}) {
  await page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'channel-list-fixture')
    localStorage.setItem('okapi.lang', 'zh-CN')
  })
  await page.clock.setFixedTime(NOW)
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (request.isNavigationRequest()) {
      return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    expect(request.method(), `未被桩接住的写请求：${path}`).toBe('GET')
    const quotaId = /^\/admin\/channels\/(\d+)\/usage$/.exec(path)?.[1]
    let json: Json
    if (path === '/admin/channels') {
      onList?.(url)
      const q = url.searchParams.get('q')?.toLowerCase() ?? ''
      const provider = url.searchParams.get('provider')
      const status = url.searchParams.get('status')
      const issue = url.searchParams.get('issue')
      const hit = channels.filter(
        (c) =>
          (q === '' || String(c.name).toLowerCase().includes(q)) &&
          (provider === null || c.provider === provider) &&
          (status === null || String(c.status) === status) &&
          (issue !== 'no_key' || (c.status === 1 && !c.keys.some(k => k.status === 1))) &&
          (issue !== 'auto_disabled' || c.status === 3),
      )
      const offset = Number(url.searchParams.get('offset') ?? 0)
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : hit.length
      json = { data: hit.slice(offset, offset + limit), total: hit.length, enabled: hit.filter((c) => c.status === 1).length }
    } else {
      json =
        path === '/api/me' ? { user_id: 1, key_id: 1, group: 'default', balance_micro: 10_000_000, role: 100, permissions: ['*'] }
        : path === '/api/notice' ? { notice: null }
        : path === '/admin/channels/providers' ? PROVIDERS
        : path === '/admin/stats/channels' ? HEALTH
        : path === '/admin/stats/channel-usage' ? USAGE
        : quotaId !== undefined ? (QUOTAS[quotaId] ?? { timezone: 'UTC', quotas: [] })
        : path === '/admin/proxies' ? { data: [{ id: 1, name: '216.167.15.231', status: 1 }], total: 1 }
        : path.startsWith('/admin/settings/') ? { value: null }
        : { data: [], total: 0 }
    }
    return route.fulfill({ json })
  })
}

async function prepare(page: Page, { path = '/admin/channels', ...mocks }: ChannelMocks & { path?: string } = {}) {
  await installChannelMocks(page, mocks)
  await page.goto(path)
  await expect(page.locator('#main-content').getByRole('heading', { name: '渠道' })).toBeVisible()
}

const rowOf =(page: Page, name: string) => page.getByRole('row').filter({ hasText: name })
// 订阅账号邮箱在界面上遮住中间部分：渠道名、账号行、开关与勾选框的名字都是遮过的
const ALICE_MASKED = 'al***ev@gmail.com'
const BOB_MASKED = 'b***@hot-shot.com'
const CAROL_MASKED = 'c***l@outlook.com'

test('渠道摘要：统计慢响应不报无请求，加载失败只重试失败项，截断与明确零次分开', async ({ page }) => {
  await installChannelMocks(page)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let healthCalls = 0
  let usageCalls = 0
  await page.route('**/admin/stats/channels?*', async route => {
    healthCalls++
    if (healthCalls === 1) {
      await pending
      return route.fulfill({ status: 500, json: { code: 'internal_error' } })
    }
    return route.fulfill({ json: { data: [{ ...HEALTH.data[0], requests: 0 }], total_items: 101 } })
  })
  await page.route('**/admin/stats/channel-usage?*', route => { usageCalls++; return route.fulfill({ json: USAGE }) })
  await page.route('**/admin/stats/channels/1/timeline?*', route => route.fulfill({ json: {
    channel_id: 1, hours: 24, requests: 0, errors: 0, error_rate_bp: 0, data: [],
  } }))
  await page.goto('/admin/channels')
  const alice = rowOf(page, ALICE_MASKED)
  const bob = rowOf(page, 'bob-team')
  try {
    await expect(alice.locator('[data-slot=channel-spend]')).toBeVisible()
    await expect(alice.locator('[data-slot=channel-health] .skeleton-shimmer')).toBeVisible()
    await expect(alice).not.toContainText('无请求')
  } finally { release() }
  await expect(page.getByRole('alert')).toContainText('近 24h 统计加载失败')
  await expect(alice.locator('[data-slot=channel-health]')).not.toContainText('无请求')
  await expect(alice.locator('[data-slot=health-24h-bars]')).toHaveCount(0)
  const timeline = page.waitForResponse(response => response.url().endsWith('/admin/stats/channels/1/timeline?hours=24'))
  await alice.getByRole('button', { name: /查看健康时间线/ }).click()
  expect((await timeline).ok()).toBe(true)
  await expect(page.getByRole('dialog', { name: /健康时间线/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '重试统计' }).click()
  await expect(alice.locator('[data-slot=health-24h]')).toContainText('无请求')
  await expect(bob.locator('[data-slot=health-24h]')).toContainText('暂无统计')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect([healthCalls, usageCalls]).toEqual([2, 1])
})

test('渠道摘要：仅有渠道权限时不查账务，额度仍可用键盘打开，空白指标不占位', async ({ page }) => {
  await installChannelMocks(page)
  const requests: string[] = []
  await page.route('**/api/me', route => route.fulfill({ json: {
    user_id: 8, key_id: 2, group: 'default', balance_micro: 0, role: 10, permissions: ['channel.read', 'channel.write'],
  } }))
  await page.route('**/admin/stats/**', route => { requests.push(route.request().url()); return route.fallback() })
  await page.goto('/admin/channels')
  const bob = rowOf(page, 'bob-team')
  await expect(bob.getByRole('progressbar')).toHaveCount(2)
  await expect(page.locator('[data-slot=channel-health], [data-slot=channel-usage]')).toHaveCount(0)
  const balance = rowOf(page, OPENAI.name).locator('[data-slot=channel-quota]')
  const summary = rowOf(page, OPENAI.name).locator('[data-slot=channel-summary]')
  await expect(balance).toBeVisible()
  expect((await balance.boundingBox())!.width).toBeGreaterThan((await summary.boundingBox())!.width * 0.8)
  await expect(rowOf(page, 'spare-compat').locator('[data-slot=channel-summary]')).toBeHidden()
  expect(requests).toEqual([])
  await bob.getByRole('button', { name: '点击配置额度上限' }).press('Enter')
  await expect(page.locator('#channel-quota-limits')).toHaveAttribute('open', '')
})

test('渠道表单：列表提示尚未退场时，Esc 一次关闭刚打开的额度弹窗', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  const row = rowOf(page, 'bob-team')
  const limit = row.getByRole('button', { name: '点击配置额度上限' })
  await expect(row.getByRole('progressbar')).toHaveCount(2)
  await row.getByRole('button', { name: /优先级 \d+/ }).focus()
  await expect(page.getByRole('tooltip')).toContainText('点击调整优先级与调度参数')
  await limit.press('Enter')
  await expect(page.locator('#channel-quota-limits')).toHaveAttribute('open', '')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(limit).toBeFocused()
})

test('渠道摘要：平板余额旁的健康趋势不拥挤，宽屏时间条与数据同宽', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 })
  await installChannelMocks(page, { channels: [OPENAI, BOB] })
  const hourly = Array.from({ length: 48 }, (_, i) => ({ ts: nowSec - (47 - i) * 1800, requests: 3, errors: 0 }))
  await page.route('**/admin/stats/channels?*', route => route.fulfill({ json: { data: [
    { ...HEALTH.data[1], channel_id: OPENAI.id, hourly }, { ...HEALTH.data[1], hourly },
  ] } }))
  await page.goto('/admin/channels')
  const row = rowOf(page, OPENAI.name)
  const health = row.locator('[data-slot=channel-health]')
  await expect(health.locator('[data-slot=health-24h-bar]')).toHaveCount(48)
  await expect(row.locator('[data-slot=channel-balance]')).toBeVisible()
  expect((await health.boundingBox())!.width).toBeGreaterThanOrEqual(220)
  const quota = rowOf(page, BOB.name).getByRole('progressbar').first()
  await expect(quota).toBeVisible()
  expect((await quota.boundingBox())!.width).toBeGreaterThanOrEqual(100)
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const item of [row, rowOf(page, BOB.name)]) {
    const [label, bars] = await item.locator('[data-slot=health-24h], [data-slot=health-24h-bars]').evaluateAll(
      cells => cells.map(cell => cell.getBoundingClientRect().toJSON()),
    )
    expect(bars.width).toBeGreaterThanOrEqual(220)
    expect(bars.width).toBeCloseTo(label.width, 0)
    expect(bars.x).toBeCloseTo(label.x, 0)
  }
})

test('渠道摘要：宽屏 48 格趋势保持紧凑，缺少首字延迟也不拉长或挤偏额度列', async ({ page }) => {
  await page.setViewportSize({ width: 1760, height: 900 })
  await installChannelMocks(page, { channels: [ALICE, BOB] })
  const hourly = Array.from({ length: 48 }, (_, i) => ({ ts: nowSec - (47 - i) * 1800, requests: i === 18 || i === 20 ? 2 : 0, errors: 0 }))
  await page.route('**/admin/stats/channels?*', route => route.fulfill({ json: { data: [
    { ...HEALTH.data[0], requests: 4, hourly, ttft_p50_ms: null, ttft_p95_ms: null },
    { ...HEALTH.data[1], requests: 4, hourly },
  ] } }))
  await page.route('**/admin/channels/1/usage?*', route => route.fulfill({ json: { timezone: 'UTC', quotas: [] } }))
  await page.goto('/admin/channels')
  const alice = rowOf(page, ALICE_MASKED), bob = rowOf(page, BOB.name)
  await expect(alice.locator('[data-slot=health-24h-bar]')).toHaveCount(48)
  await expect(bob.getByRole('progressbar').first()).toBeVisible()
  for (const width of [1760, 1920, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    for (const row of [alice, bob]) {
      const [label, bars] = await row.locator('[data-slot=health-24h], [data-slot=health-24h-bars]').evaluateAll(
        cells => cells.map(cell => cell.getBoundingClientRect().toJSON()),
      )
      expect(bars.width).toBeLessThanOrEqual(336)
      expect(bars.width).toBeGreaterThanOrEqual(288)
      expect(bars.width).toBeCloseTo(label.width, 0)
      expect(bars.x).toBeCloseTo(label.x, 0)
    }
    const quotaLeft = (row: typeof alice) => row.locator('[data-slot=channel-quota]').evaluate(el => el.getBoundingClientRect().left)
    expect(await quotaLeft(alice)).toBeCloseTo(await quotaLeft(bob), 0)
  }
})

test('渠道摘要：没有首字延迟仍保留趋势，单分位和多凭证额度标明范围', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await installChannelMocks(page)
  const hourly = Array.from({ length: 24 }, (_, i) => ({ ts: nowSec - (23 - i) * 3600, requests: i === 23 ? 1 : 0, errors: 0 }))
  await page.route('**/admin/stats/channels?*', route => route.fulfill({ json: { data: [
    { ...HEALTH.data[0], channel_id: 5, ttft_p50_ms: 0, ttft_p95_ms: 0, hourly },
    { ...HEALTH.data[1], ttft_p50_ms: 0 },
  ] } }))
  await page.route('**/admin/channels/3/usage?*', route => route.fulfill({ json: {
    timezone: 'UTC', quotas: [
      { key_id: 31, quota: { observed_at: nowSec, allowed: false, windows: [] } },
      { key_id: 32, quota: { observed_at: nowSec, allowed: true, windows: [{ name: '5h', used_percent: 25, window_secs: 18000, resets_at: null }] } },
    ],
  } }))
  await page.goto('/admin/channels')
  const health = rowOf(page, 'spare-compat').locator('[data-slot=channel-health]')
  await expect(health.locator('[data-slot=health-24h-bars]')).toBeVisible()
  await expect(health.locator('[data-slot=health-24h-bars]')).toHaveAttribute('aria-label', /每格 60 分钟/)
  const label = await health.locator('[data-slot=health-24h]').boundingBox()
  const bars = await health.locator('[data-slot=health-24h-bars]').boundingBox()
  expect(bars!.x).toBeCloseTo(label!.x, 0)
  expect(bars!.y).toBeGreaterThan(label!.y)
  await expect(health.getByRole('button')).not.toHaveAttribute('title', /p95 0ms/)
  await expect(rowOf(page, 'bob-team').locator('[data-slot=health-ttft]')).toHaveText('TTFT p95 1,800 ms')
  const quotaCell = rowOf(page, CAROL_MASKED).locator('[data-slot=channel-quota]')
  await expect(quotaCell).toContainText('仅显示凭证 #31 的额度（共 2 把）')
  await expect(quotaCell).toContainText('上游额度已暂停使用')
})

test('窄屏渠道：初始不重复新建入口，返回列表仍能继续未保存的草稿', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 })
  await prepare(page)
  const tab = page.locator('#channels-tabs-create')
  await expect(tab).toBeHidden()
  await page.getByRole('button', { name: '新建渠道', exact: true }).click()
  const name = page.locator('[data-slot=channel-create-workspace] #d-name')
  await name.fill('mobile-draft')
  await page.getByRole('button', { name: '返回列表' }).click()
  await expect(tab.locator('[data-slot=tab-dirty]')).toBeVisible()
  await tab.click()
  await expect(name).toHaveValue('mobile-draft')
})

test('视觉评审：渠道页当前设计截图', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  await expect(page.getByRole('progressbar').first()).toBeVisible()
  await page.screenshot({ path: 'test-results/channel-after.png', fullPage: true })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.waitForTimeout(300)
  await page.screenshot({ path: 'test-results/channel-after-dark.png', fullPage: true })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.waitForTimeout(300)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.screenshot({ path: 'test-results/channel-after-1280.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: 'test-results/channel-after-mobile.png', fullPage: true })
})

test('视觉评审：渠道页英文截图', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  await page.addInitScript(() => localStorage.setItem('okapi.lang', 'en'))
  await page.reload()
  await expect(page.locator('#main-content').getByRole('heading', { name: 'Channels' })).toBeVisible()
  await expect(page.getByRole('progressbar').first()).toBeVisible()
  await page.screenshot({ path: 'test-results/channel-after-en.png', fullPage: true })
})

for (const view of ['list', 'cards']) test(`渠道批量范围 ${view}：异常空页不恢复正常项，跨页可核对和移除，停用前确认`, async ({ page }) => {
  await prepare(page)
  const limit = view === 'list' ? 10 : 12
  const items = Array.from({ length: limit + 2 }, (_, i) => ({ ...OPENAI, id: i + 101, name: `sample-${i}`, pools: ['default'], keys: i === 0 ? [] : OPENAI.keys }))
  await page.route('**/admin/channels?*', route => {
    if (route.request().isNavigationRequest()) return route.fallback()
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'))
    return route.fulfill({ json: { data: items.slice(offset, offset + limit), total: items.length, enabled: items.length } })
  })
  const requests: unknown[] = []
  await page.route('**/admin/channels/batch', route => {
    requests.push(route.request().postDataJSON())
    return route.fulfill({ json: { affected: 2 } })
  })
  await page.goto(`/admin/channels?view=${view}`)
  const alerts = page.locator('[data-slot=channel-attention-filter]')
  const select = page.getByRole('checkbox', { name: '全选本页' })
  const pager = page.getByRole('navigation', { name: '分页' })
  const bar = page.getByRole('toolbar').filter({ hasText: '已选' })
  await alerts.click()
  await select.check()
  await expect(bar).toContainText('已选 1 项')
  const controls = await page.getByRole('group', { name: '渠道列表', exact: true }).elementHandle()
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect(page.getByText('本页没有异常渠道')).toBeVisible()
  expect(await controls.evaluate(node => node.isConnected)).toBe(true)
  await expect(alerts).toHaveAttribute('aria-pressed', 'true')
  await expect(select).toBeDisabled()
  await expect(page.locator('[data-slot=channel-card]')).toHaveCount(0)
  await page.getByRole('button', { name: '查看全部', exact: true }).click()
  await expect(bar).toHaveCount(0)
  await pager.getByRole('button', { name: '上一页' }).click()
  await alerts.click()
  await expect(bar).toHaveCount(0)
  await alerts.click()
  await page.locator('[data-slot=channel-card]').first().getByRole('checkbox').first().check()
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect(page.locator('[data-slot=channel-card]')).toHaveCount(2)
  await select.check()
  await bar.getByRole('button', { name: '已选 3 项' }).click()
  const review = page.getByRole('dialog', { name: '核对已选渠道' })
  await expect(review).toContainText('sample-0')
  await review.getByRole('button', { name: `移除 sample-${limit + 1} #${limit + 102}` }).click()
  await page.keyboard.press('Escape')
  await expect(bar).toContainText('已选 2 项')
  const disable = bar.getByRole('button', { name: '停用', exact: true })
  const prompt = page.getByRole('alertdialog')
  await disable.click()
  await expect(prompt).toContainText('sample-0')
  await prompt.getByRole('button', { name: '取消' }).click()
  await expect(prompt).toHaveCount(0)
  await bar.getByRole('button', { name: '删除', exact: true }).click()
  await expect(prompt).toContainText('删除选中的 2 个渠道？')
  await expect(prompt).toContainText('#101 · sample-0')
  await expect(prompt).toContainText(`#${101 + limit} · sample-${limit}`)
  await expect(prompt).toContainText('当前视图外')
  await expect(prompt).not.toContainText(`sample-${limit + 1}`)
  await prompt.getByRole('button', { name: '取消' }).click()
  await expect(prompt).toHaveCount(0)
  expect(requests).toEqual([])
  await disable.click()
  await prompt.getByRole('button', { name: '停用', exact: true }).click()
  await expect.poll(() => requests).toEqual([{ action: 'disable', ids: [101, 101 + limit] }])
})

test('渠道卡片：按整行取页，切换视图保留筛选和已选项，窄屏不挤掉名称', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  const items = Array.from({ length: 127 }, (_, i) => ({ ...OPENAI, id: i + 101, name: `prod-${i + 1}`, pools: ['default'] }))
  const calls: string[] = []
  await page.route('**/admin/channels?*', (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    const url = new URL(route.request().url())
    const limit = Number(url.searchParams.get('limit'))
    const offset = Number(url.searchParams.get('offset'))
    calls.push(url.search)
    return route.fulfill({ json: { data: items.slice(offset, offset + limit), total: items.length, enabled: items.length } })
  })
  await page.goto('/admin/channels?provider=openai&page=3')
  const pager = page.getByRole('navigation', { name: '分页' })
  const select = pager.getByLabel('每页条数')
  const toggle = page.locator('[data-slot="channel-view-toggle"]')
  const grid = page.locator('[data-slot="channel-card-grid"]')
  const names = grid.locator('[data-slot="channel-name"]')
  const viewport = page.locator('[data-slot="table-viewport"]')
  await expect(page.locator('tbody tr').first()).toContainText('prod-21')
  await page.locator('tbody tr').first().getByRole('checkbox').first().check()
  await toggle.getByRole('button', { name: '卡片' }).click()
  await expect(names).toHaveCount(12)
  await expect(names.first()).toHaveText('prod-13')
  await expect(pager).toContainText('13–24 / 共 127')
  await expect(select).toHaveValue('12')
  expect(await select.locator('option').evaluateAll(nodes => nodes.map(node => (node as HTMLOptionElement).value))).toEqual(['12', '24', '48', '96'])
  expect(calls).toEqual(['?limit=10&offset=20&provider=openai', '?limit=12&offset=12&provider=openai'])
  await expect(page.getByRole('toolbar', { name: '已选 1 项' })).toBeVisible()
  await expect.poll(() => grid.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length)).toBe(3)
  await viewport.evaluate(node => { node.scrollTop = 400 })
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect(names.first()).toHaveText('prod-25')
  await expect.poll(() => viewport.evaluate(node => node.scrollTop)).toBe(0)
  await expect(page.getByRole('toolbar')).toContainText('含 1 项不在当前视图')
  await select.selectOption('24')
  await expect(names).toHaveCount(24)
  await expect(pager).toContainText('25–48 / 共 127')
  await page.reload()
  await expect(names).toHaveCount(24)
  await expect(names.first()).toHaveText('prod-25')
  await page.setViewportSize({ width: 320, height: 740 })
  await expect.poll(() => names.first().evaluate(node => node.clientWidth)).toBeGreaterThan(30)
  await expect.poll(() => pager.locator('button').evaluateAll(nodes => new Set(nodes.map(n => n.offsetTop)).size)).toBe(1)
  await pager.getByRole('button', { name: '6', exact: true }).click()
  await expect(names).toHaveCount(7)
  await expect(names.first()).toBeInViewport({ ratio: 1 })
  await expect(names.last()).toHaveText('prod-127')
  await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled()
  await toggle.getByRole('button', { name: '列表' }).click()
  await expect(select).toHaveValue('20')
  await expect(page.locator('tbody tr').first()).toContainText('prod-121')
  expect(calls.at(-1)).toBe('?limit=20&offset=120&provider=openai')
})

test('渠道工作区：卡片快改保留草稿进入完整配置，切回列表不丢勾选，跨模块离开可取消', async ({ page }) => {
  await prepare(page, { path: '/admin/channels?view=cards&q=openai-main' })
  const card = page.locator('[data-slot="channel-card"]').filter({ hasText: 'openai-main' })
  await card.getByRole('checkbox').first().check()
  await card.getByRole('button', { name: /优先级 5/ }).click()
  const quick = page.getByRole('dialog')
  await quick.locator('#d-priority').fill('31')
  await expect(quick.locator('#d-name')).toHaveCount(0)
  await quick.getByRole('button', { name: '转到完整配置' }).click()
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  await expect(quick).toHaveCount(0)
  await expect(editor.locator('#d-priority')).toHaveValue('31')
  await expect(editor.locator('[data-slot="guided-summary"]')).toContainText('5 → 31')
  await page.getByRole('button', { name: '返回列表' }).click()
  await expect(card.getByRole('checkbox').first()).toBeChecked()
  await expect(page.locator('#ch-search')).toHaveValue('openai-main')
  await expect(page.locator('#channels-tabs-edit [data-slot="tab-dirty"]')).toBeVisible()
  await page.getByRole('link', { name: '模型定价', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('有未保存的更改')
  await confirm.getByRole('button', { name: '取消' }).click()
  await card.locator('[data-slot="channel-name"]').click()
  await expect(editor.locator('#d-priority')).toHaveValue('31')
  await editor.getByRole('button', { name: '关闭编辑' }).click()
  await confirm.getByRole('button', { name: '放弃修改' }).click()
  await expect(editor).toHaveCount(0)
  await expect(card.getByRole('checkbox').first()).toBeChecked()
})

test('渠道工作区：返回列表还焦最新入口，同渠道快捷定位保留草稿，普通编辑恢复原页签', async ({ page }) => {
  await prepare(page, { path: '/admin/channels?q=openai-main' })
  const row = rowOf(page, 'openai-main')
  const priority = row.getByRole('button', { name: /优先级 5/ })
  const edit = row.getByRole('button', { name: '编辑', exact: true })
  const back = page.getByRole('button', { name: '返回列表' })
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  const connection = editor.getByRole('tab', { name: '接入信息', exact: true })
  const quick = page.getByRole('dialog')
  await priority.click()
  await quick.locator('#d-cost').fill('0.95')
  await quick.getByRole('button', { name: '转到完整配置' }).click()
  const options = editor.locator('#channel-schedule-options')
  await options.locator('> summary').click()
  await expect(options).not.toHaveAttribute('open')
  await connection.click()
  await editor.locator('#d-name').fill('draft-name')
  await back.press('Enter')
  await expect(priority).toBeFocused()

  await page.keyboard.press('Enter')
  await expect(editor.getByRole('tab', { name: '调度', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(editor.locator('#d-priority')).toBeFocused()
  await expect(editor.locator('#d-priority')).toBeInViewport({ ratio: 1 })
  await expect(editor.locator('#d-cost')).toHaveValue('0.95')
  await connection.click()
  await expect(editor.locator('#d-name')).toHaveValue('draft-name')
  await back.click()
  await edit.click()
  await expect(connection).toHaveAttribute('aria-selected', 'true')
  await expect(editor.locator('#d-name')).toHaveValue('draft-name')
  await back.click()
  await expect(edit).toBeFocused()

  await page.locator('#ch-search').fill('bob')
  await page.locator('#ch-search').press('Enter')
  await expect(rowOf(page, 'bob-team')).toBeVisible()
  await page.locator('#channels-tabs-edit').click()
  await back.click()
  await expect(page.locator('#channels-tabs-list')).toBeFocused()
})

test('渠道工作区：新建和编辑各自保留输入，同名字段只关联当前表单', async ({ page }) => {
  await prepare(page)
  await rowOf(page, 'openai-main').locator('[data-slot="channel-name"]').click()
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  await editor.locator('#d-name').fill('edited-in-place')
  await page.getByRole('tab', { name: '新建渠道', exact: true }).click()
  const create = page.locator('[data-slot="channel-create-workspace"]')
  await create.locator('#d-name').fill('brand-new')
  await expect(page.locator('#d-name')).toHaveCount(1)
  await page.locator('#channels-tabs-edit').click()
  await expect(editor.locator('#d-name')).toHaveValue('edited-in-place')
  await expect(page.locator('#d-name')).toHaveCount(1)
  await page.getByRole('tab', { name: '新建渠道', exact: true }).click()
  await expect(create.locator('#d-name')).toHaveValue('brand-new')
  await page.getByRole('tab', { name: /渠道列表/ }).click()
  await rowOf(page, 'bob-team').getByRole('button', { name: '编辑', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  await page.locator('#channels-tabs-edit').click()
  await expect(editor.locator('#d-name')).toHaveValue('edited-in-place')
})

test('渠道工作区：宽屏和窄屏切换前后保持原列表滚动位置', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 660 })
  await prepare(page)
  const viewport = page.locator('[data-slot="table-viewport"]')
  const row = rowOf(page, 'openai-main')
  const edit = row.getByRole('button', { name: '编辑', exact: true })
  await edit.scrollIntoViewIfNeeded()
  const position = await viewport.evaluate(node => node.scrollTop)
  await edit.click()
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  await expect(editor).toBeVisible()
  await page.getByRole('tab', { name: /渠道列表/ }).click()
  await expect(page.locator('#channels-tabs-list')).toBeFocused()
  await expect.poll(() => viewport.evaluate(node => node.scrollTop)).toBe(position)
  await page.setViewportSize({ width: 390, height: 844 })
  await row.locator('[data-slot="channel-name"]').click()
  await expect(editor.locator('footer')).toBeInViewport({ ratio: 1 })
  await expect(editor.getByRole('tab')).toHaveCount(4)
  for (const button of await editor.getByRole('tab').all()) await expect(button).toBeInViewport({ ratio: 1 })
  await page.getByRole('button', { name: '返回列表' }).click()
  const name = row.locator('[data-slot="channel-name"]')
  await expect(name).toBeFocused()
  await expect(name).toBeInViewport()
  await name.press('Enter')
  await editor.getByRole('button', { name: '关闭编辑' }).click()
  await expect(row).toBeVisible()
})

test('调度快改：桌面居中、窄屏底部，保留草稿和原值，遮罩和 Esc 均保护未保存修改', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  const trigger = rowOf(page, 'openai-main').getByRole('button', { name: /优先级 5/ })
  await trigger.click()
  const editor = page.getByRole('dialog', { name: /调度与成本设置.*openai-main/ })
  const cost = editor.locator('#d-cost')
  const save = editor.getByRole('button', { name: '保存', exact: true })
  await expect(editor.locator('#d-priority')).toBeFocused()
  await expect(editor).toHaveAttribute('data-placement', 'center')
  await expect.poll(() => editor.evaluate(el => {
    const b = el.getBoundingClientRect()
    return b.height < innerHeight * 0.6 && Math.abs(b.left * 2 + b.width - innerWidth) < 2 && Math.abs(b.top * 2 + b.height - innerHeight) < 2
  })).toBe(true)
  await expect(save).toBeDisabled()
  await cost.fill('-1')
  await expect(cost).toHaveAttribute('aria-invalid', 'true')
  await expect(save).toBeDisabled()
  await cost.fill('0')
  await expect(editor.locator('#d-cost-hint')).toContainText('0%')
  await cost.fill('0.95')
  await expect(editor.locator('#d-cost-hint')).toContainText('95%')
  await expect(editor.locator('#d-cost-before')).toHaveText('原值 ×1')
  await page.mouse.click(12, 12)
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(confirm).toHaveCount(0)
  await page.setViewportSize({ width: 320, height: 690 })
  await expect(editor).toHaveAttribute('data-placement', 'bottom')
  await expect(cost).toHaveValue('0.95')
  await expect.poll(() => editor.evaluate(el => Math.round(el.getBoundingClientRect().bottom))).toBe(690)
  await editor.locator('summary').press('Enter')
  await expect(editor.getByText(/估算成本 = 标价/)).toBeVisible()
  await expect(save).toBeInViewport({ ratio: 1 })
  expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.keyboard.press('Escape')
  await confirm.getByRole('button', { name: '放弃修改' }).click()
  await expect(editor).toHaveCount(0)
  await expect(trigger).toBeFocused()
})

test('渠道调度数值：窄屏并排显示完整长数字，按实际比例预览和识别默认值', async ({ page }) => {
  await prepare(page, { channels: [{ ...OPENAI, priority: 0 }] })
  await rowOf(page, OPENAI.name).getByRole('button', { name: '编辑', exact: true }).click()
  await page.setViewportSize({ width: 320, height: 720 })
  const editor = page.locator('[data-slot=channel-edit-workspace]')
  const tab = editor.getByRole('tab', { name: '调度', exact: true })
  const section = editor.locator('#channel-schedule-options > summary')
  const priority = editor.locator('#d-priority')
  const cost = editor.locator('#d-cost')
  await tab.click()
  await section.click()
  await priority.fill('-2147483648')
  await cost.fill('100.000')
  await cost.blur()
  const left = (await priority.boundingBox())!
  const right = (await cost.boundingBox())!
  expect(left.y).toBe(right.y)
  expect(left.width).toBe(right.width)
  expect(left.height).toBeGreaterThanOrEqual(44)
  for (const field of [priority, cost]) expect(await field.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await expect(tab.locator('[data-slot=tab-dirty]')).toBeVisible()
  await priority.fill('')
  await cost.fill('.625')
  await expect(cost).toHaveAccessibleDescription(/62\.5%.*0\.001/)
  await expect(editor.locator('aside')).toContainText('1 → 0.625')
  await expect(editor.locator('aside')).not.toContainText('0 → 0')
  await cost.fill('1.00')
  await section.click()
  await expect(section).toContainText('使用默认设置')
  await expect(editor.locator('[data-slot=tab-dirty]')).toHaveCount(0)
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
})

const costPrecision = '相对成本最多保留 3 位小数，最小步长为 0.001。'

test('渠道成本精度：快改拦截超精度与非十进制，完整编辑重开回显并可明确保存 0', async ({ page }) => {
  const channel = { ...OPENAI }
  await prepare(page, { channels: [channel] })
  const changes: Json[] = []
  await page.route('**/admin/channels/4', route => {
    expect(route.request().method()).toBe('PATCH')
    const body = route.request().postDataJSON()
    changes.push(body)
    channel.cost_milli = body.cost_milli
    return route.fulfill({ json: { ok: true } })
  })
  const row = rowOf(page, channel.name)
  await row.getByRole('button', { name: /优先级 5/ }).click()
  const quick = page.getByRole('dialog')
  const cost = quick.locator('#d-cost')
  const save = quick.getByRole('button', { name: '保存', exact: true })
  for (const value of ['0.0004', '0.1250', '1.2345']) {
    await cost.fill(value)
    await expect(cost).toHaveValue(value)
    await expect(cost).toHaveAttribute('aria-invalid', 'true')
    await expect(quick.locator('#d-cost-hint')).toHaveText(costPrecision)
    await expect(save).toBeDisabled()
  }
  for (const value of ['1e-3', '0x2', '100.001', '']) {
    await cost.fill(value)
    await expect(quick.locator('#d-cost-hint')).toHaveText('相对成本须为 0 至 100 的数字。')
    await expect(save).toBeDisabled()
  }
  await cost.fill('0.125')
  await expect(quick.locator('#d-cost-hint')).toContainText('12.5%')
  await save.click()
  await expect(quick).toBeHidden()
  expect(changes).toEqual([{ cost_milli: 125 }])
  await expect(row).toContainText('×0.125')

  await row.getByRole('button', { name: '编辑', exact: true }).click()
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  await editor.getByRole('tab', { name: '调度', exact: true }).click()
  await editor.locator('#channel-schedule-options > summary').click()
  const fullCost = editor.locator('#d-cost')
  const fullSave = editor.locator('footer').getByRole('button', { name: '保存', exact: true })
  await expect(fullCost).toHaveValue('0.125')
  await expect(fullCost).toHaveAccessibleDescription(/0\.001/)
  await fullCost.fill('0.0004')
  await expect(fullCost).toHaveAccessibleDescription(costPrecision)
  await expect(fullSave).toBeDisabled()
  await fullCost.fill('0')
  await fullSave.click()
  await expect.poll(() => changes.map(change => change.cost_milli)).toEqual([125, 0])
})

test('渠道成本精度：新建阻止舍入，三位小数 1.005 精确提交', async ({ page }) => {
  await prepare(page)
  const changes: Json[] = []
  await page.route('**/admin/channels', route => {
    if (route.request().method() !== 'POST') return route.fallback()
    changes.push(route.request().postDataJSON())
    return route.fulfill({ json: { id: 6 } })
  })
  await page.getByRole('tab', { name: '新建渠道', exact: true }).click()
  const create = channelCreatePanel(page)
  await create.locator('#d-base').fill(OPENAI.api_base)
  await toModelsStep(create)
  await create.locator('#d-models').fill('gpt-5')
  await create.locator('#d-models').press('Enter')
  await create.locator('#channel-schedule-options > summary').click()
  const cost = create.locator('#d-cost')
  const submit = create.getByRole('button', { name: '新建', exact: true })
  await expect(submit).toBeEnabled()
  await cost.fill('0.0004')
  await expect(cost).toHaveAccessibleDescription(costPrecision)
  await expect(submit).toBeDisabled()
  await cost.fill('1.005')
  await submit.click()
  await expect.poll(() => changes.map(change => change.cost_milli)).toEqual([1005])
})

test('渠道成本精度：批量超精度禁交，空白只改优先级，.5 保存为 500', async ({ page }) => {
  await prepare(page)
  const changes: Json[] = []
  await page.route('**/admin/channels/batch', route => {
    changes.push(route.request().postDataJSON())
    return route.fulfill({ json: { affected: 1 } })
  })
  const batch = page.getByRole('dialog')
  const cost = batch.locator('#batch-cost')
  const save = batch.getByRole('button', { name: '保存', exact: true })
  for (const value of ['  ', '.5']) {
    await page.getByRole('checkbox', { name: '勾选 openai-main' }).check()
    await page.getByRole('button', { name: '批量配置', exact: true }).click()
    await batch.getByRole('tab', { name: '优先级与成本' }).click()
    await batch.locator('#batch-priority').fill('7')
    await cost.fill('0.0004')
    await expect(cost).toHaveAccessibleDescription(costPrecision)
    await expect(save).toBeDisabled()
    await cost.fill(value)
    await save.click()
    await expect(batch).toBeHidden()
  }
  expect(changes).toEqual([
    { action: 'set_schedule', ids: [4], priority: 7 },
    { action: 'set_schedule', ids: [4], priority: 7, cost_milli: 500 },
  ])
})

test('渠道工作区：列表只调整优先级时只提交优先级', async ({ page }) => {
  await prepare(page)
  const changes: unknown[] = []
  await page.route('**/admin/channels/4', route => {
    expect(route.request().method()).toBe('PATCH')
    changes.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  const button = rowOf(page, 'openai-main').getByRole('button', { name: /优先级 5/ })
  await button.click()
  const quick = page.getByRole('dialog')
  await quick.locator('#d-priority').fill('23')
  await quick.getByRole('button', { name: '保存', exact: true }).click()
  await expect(quick).toHaveCount(0)
  await expect(button).toBeFocused()
  expect(changes).toEqual([{ priority: 23 }])
})

test('渠道编辑：关闭即归还焦点，重开同一行使用新表单', async ({ page }) => {
  await prepare(page)
  const edit = rowOf(page, 'openai-main').getByRole('button', { name: '编辑', exact: true })
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  await edit.click()
  await editor.getByRole('tab', { name: '调度', exact: true }).click()
  await editor.getByRole('button', { name: '关闭编辑' }).click()
  await expect(edit).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(editor.getByRole('tab', { name: '接入信息', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(editor).toHaveCount(1)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await editor.getByRole('button', { name: '关闭编辑' }).click()
  await expect(edit).toBeFocused()
  await expect(editor).toHaveCount(0)
})

test('视觉评审：渠道完整编辑工作区截图', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  await rowOf(page, 'openai-main').getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await expect(drawer.getByRole('heading', { name: /编辑渠道/ })).toBeVisible()
  await page.waitForTimeout(350)
  await page.screenshot({ path: 'test-results/channel-drawer-conn.png', fullPage: true })
  for (const [tab, name] of [['模型与调度池', 'models'], ['调度', 'sched'], ['请求与计费行为', 'behavior']] as const) {
    await drawer.getByRole('tab', { name: tab, exact: true }).click()
    await page.waitForTimeout(200)
    await page.screenshot({ path: `test-results/channel-drawer-${name}.png`, fullPage: true })
  }
  await drawer.getByRole('tab', { name: '接入信息', exact: true }).click()
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.waitForTimeout(300)
  await page.screenshot({ path: 'test-results/channel-drawer-dark.png', fullPage: true })
})

test('渠道列表：页头统计是朴素文字，新建按钮沿用全局图标与排版', async ({ page }) => {
  await prepare(page)
  const header = page.locator('[data-slot="page-header"]')
  await expect(header).toContainText('共 5 条 · 4 启用')
  await expect(header.locator('[class*="rounded-full"]')).toHaveCount(0)
  await expect(header.locator('h1')).toHaveCSS('font-size', '20px')
  const create = header.getByRole('button', { name: '新建渠道', exact: true })
  await expect(create).toBeVisible()
  await expect(create.locator('svg')).toHaveAttribute('aria-hidden', 'true')
  await expect(header.locator('svg')).toHaveCount(3)
  await expect(header.locator('h1').locator('..').locator('svg')).toHaveCount(0)
  for (const [name, icon] of [['测试全部启用渠道', 'activity'], ['路由诊断', 'route'], ['新建渠道', 'plus']]) {
    const action = header.getByRole('button', { name, exact: true })
    await expect(action).toBeVisible()
    await expect(action.locator(`svg.lucide-${icon}[aria-hidden=true]`)).toBeVisible()
    await expect(action).toHaveText(name)
  }
  const toolbar = page.locator('[data-slot="toolbar"]')
  await expect(toolbar).toBeVisible()
  await expect(toolbar).not.toHaveClass(/border/)
  await expect(toolbar.locator('svg')).toHaveCount(2)
  await expect(toolbar.locator('#ch-search').locator('..').locator('svg.lucide-search[aria-hidden=true]')).toBeVisible()
  await expect(toolbar.getByRole('button', { name: '搜索', exact: true })).toBeDisabled()
})

test('渠道列表：状态分段筛选把 status 带到接口与地址，与搜索 / 协议组合，清空筛选一起复位', async ({ page }) => {
  const hits: string[] = []
  await prepare(page, { onList: (url) => hits.push(url.search) })
  const rows = page.locator('tbody tr')
  const status = page.getByRole('group', { name: '状态', exact: true })
  await expect(rows).toHaveCount(5)
  expect(hits.at(-1)).toBe('?limit=10&offset=0')
  await expect(status.getByRole('button', { name: '全部', exact: true })).toHaveAttribute('aria-pressed', 'true')

  await status.getByRole('button', { name: '已停用', exact: true }).click()
  await expect(page).toHaveURL(/status=disabled/)
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('spare-compat')
  expect(hits.at(-1)).toBe('?limit=10&offset=0&status=2')
  await expect(status.getByRole('button', { name: '已停用', exact: true })).toHaveAttribute('aria-pressed', 'true')
  // 页头统计是筛选集内的计数：停用集里没有启用的
  await expect(page.locator('[data-slot="page-header"]')).toContainText('共 1 条 · 0 启用')

  await status.getByRole('button', { name: '已启用', exact: true }).click()
  await expect(page).toHaveURL(/status=enabled/)
  await expect(rows).toHaveCount(4)
  expect(hits.at(-1)).toBe('?limit=10&offset=0&status=1')
  await expect(page.locator('[data-slot="page-header"]')).toContainText('共 4 条 · 4 启用')

  // 搜索 + 协议 + 状态：参数按 q、provider、status 的顺序一起带上
  await page.locator('#ch-provider').selectOption('anthropic_max')
  await expect(rows).toHaveCount(2)
  await page.getByPlaceholder('按名称或地址搜索').fill('bob')
  const submit = page.locator('[data-slot="toolbar"]').getByRole('button', { name: '搜索', exact: true })
  await expect(submit).toBeVisible()
  await page.getByPlaceholder('按名称或地址搜索').press('Enter')
  await expect(submit).toBeDisabled()
  await expect(rows).toHaveCount(1)
  expect(hits.at(-1)).toBe('?limit=10&offset=0&q=bob&provider=anthropic_max&status=1')

  // 状态筛到没有结果时给出「清空筛选」，点了一起复位
  await status.getByRole('button', { name: '已停用', exact: true }).click()
  await expect(page.getByText('没有匹配的结果')).toBeVisible()
  await page.getByRole('button', { name: '清空筛选' }).first().click()
  await expect(page).not.toHaveURL(/status=/)
  await expect(page).not.toHaveURL(/provider=/)
  await expect(page).not.toHaveURL(/q=/)
  await expect(rows).toHaveCount(5)
  await expect(status.getByRole('button', { name: '全部', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(hits).toContain('?limit=10&offset=0')
})

for (const [issue, name, state, enabled] of [
  ['no_key', 'missing-11', '未配置密钥', 1],
  ['auto_disabled', 'auto-10', '自动停用', 0],
] as const) {
  test(`渠道异常筛选 ${issue}：全量 11 条先筛选再分页，排除手动停用，清除后恢复全量`, async ({ page }) => {
    const channels = [
      ...Array.from({ length: 8 }, (_, i) => ({ ...SPARE, id: 101 + i, name: `healthy-${i + 1}`, status: 1 })),
      { ...SPARE, id: 109, name: 'manual-9', keys: [] },
      { ...SPARE, id: 110, name: 'auto-10', status: 3, keys: [] },
      { ...SPARE, id: 111, name: 'missing-11', status: 1, keys: [] },
    ]
    const hits: string[] = []
    await prepare(page, { path: `/admin/channels?issue=${issue}`, channels, onList: url => hits.push(url.search) })
    const header = page.locator('[data-slot=page-header]')
    const names = page.locator('[data-slot=channel-name]')
    const chip = page.locator('[data-slot=filter-chip]')
    const attention = page.locator('[data-slot=channel-attention-filter]')
    await expect(header).toContainText(`共 1 条 · ${enabled} 启用`)
    expect(hits.at(-1)).toBe(`?limit=10&offset=0&issue=${issue}`)
    await expect(chip).toContainText(issue === 'no_key' ? '无可用密钥' : '自动停用')
    await expect(attention).toHaveCount(0)
    await expect(names).toHaveText([name])
    await expect(page.locator('[data-slot=key-state-summary]')).toHaveText(state)
    await page.getByRole('checkbox', { name: `勾选 ${name}` }).check()
    await chip.getByRole('button', { name: '清除异常筛选' }).click()
    await expect(page).not.toHaveURL(/issue=/)
    await expect(chip).toHaveCount(0)
    await expect(header).toContainText('共 11 条 · 9 启用')
    expect(hits.at(-1)).toBe('?limit=10&offset=0')
    await expect(names).toHaveText(channels.slice(0, 10).map(c => c.name))
    await expect(page.getByRole('toolbar', { name: '已选 1 项' })).toHaveCount(0)
    await attention.click()
    await expect(names).toHaveText(['auto-10'])
    await attention.click()
    await page.getByRole('navigation', { name: '分页' }).getByRole('button', { name: '下一页' }).click()
    await expect(names).toHaveText(['missing-11'])
    expect(hits.at(-1)).toBe('?limit=10&offset=10')
  })
}

for (const view of ['list', 'cards']) {
  test(`渠道健康 ${view}：成功绿色，失败红色，无请求不报成功，极低失败率不显示为零`, async ({ page }) => {
    await installChannelMocks(page)
    await page.route('**/admin/stats/channels?*', route => route.fulfill({ json: { data: [
      { ...HEALTH.data[0], requests: 230, errors: 0, error_rate_bp: 0 },
      { ...HEALTH.data[1], requests: 100, errors: 1, error_rate_bp: 100 },
      { ...HEALTH.data[2], requests: 80000, errors: 1, error_rate_bp: 0 },
      { ...HEALTH.data[0], channel_id: OPENAI.id, requests: 0 },
    ] } }))
    await page.goto(`/admin/channels?view=${view}`)
    const rates = page.locator('[data-slot=health-24h]')
    await expect(rates.nth(0).locator('strong')).toHaveText('0.0%')
    await expect(rates.nth(0).locator('strong')).toHaveClass(/text-success-ink/)
    await expect(rates.nth(1).locator('strong')).toHaveText('1.0%')
    await expect(rates.nth(1).locator('strong')).toHaveClass(/text-destructive-ink/)
    await expect(rates.nth(1)).not.toContainText('偏高')
    await expect(rates.nth(2).locator('strong')).toHaveText('<0.01%')
    await expect(rates.nth(2).locator('strong')).toHaveClass(/text-destructive-ink/)
    await expect(rates.nth(3)).toContainText('无请求')
    await expect(rates.nth(3).locator('strong')).toHaveCount(0)
  })

  test(`渠道健康 ${view}：499/500/501 基点以 5% 为界，勾选不改变凭证和错误率`, async ({ page }) => {
    await installChannelMocks(page, { channels: [ALICE, BOB, CAROL, { ...OPENAI, keys: [{ ...OPENAI.keys[0], status: 6 }] }, SPARE] })
    const rates = [499, 500, 501].map((bp, i) => ({ ...HEALTH.data[i], requests: 10_000, errors: bp, error_rate_bp: bp }))
    await page.route('**/admin/stats/channels?*', route => route.fulfill({ json: {
      data: [...rates, { ...HEALTH.data[0], channel_id: OPENAI.id, requests: 0 }], total_items: 101,
    } }))
    await page.goto(`/admin/channels?view=${view}`)
    const rows = page.locator(view === 'list' ? 'tbody tr' : '[data-slot=channel-card-grid] [data-slot=channel-card]')
    const checkReadings = async () => {
      await expect(rows.locator('[data-slot=key-state-summary]')).toHaveText([
        '凭证 1/1 可用', '凭证 1/1 可用', '凭证 1/2 可用', '无可用密钥', '停用',
      ])
      await expect(rows.locator('[data-slot=health-24h]')).toHaveText([
        /^错误率\s*4\.99%\s*近 24h · 10,000 次$/,
        /^错误率偏高\s*5\.0%\s*近 24h · 10,000 次$/,
        /^错误率偏高\s*5\.01%\s*近 24h · 10,000 次$/,
        /无请求/, /暂无统计/,
      ])
      await expect(rows.nth(1)).toHaveAttribute('data-health', 'destructive')
    }
    await checkReadings()
    await page.getByRole('checkbox', { name: '全选本页' }).check()
    await expect(rows.nth(1)).toHaveAttribute('data-selected', 'true')
    await checkReadings()
  })

  test(`渠道测活 ${view}：上次测试读数和未测过均为静态信息，仅测试按钮发请求`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await prepare(page, { path: `/admin/channels?view=${view}` })
    const tests: string[] = []
    await page.route('**/admin/channels/*/test', route => {
      const req = route.request()
      tests.push(`${req.method()} ${new URL(req.url()).pathname}`)
      return route.fulfill({ json: { ok: true, latency_ms: 210 } })
    })
    const cards = page.locator('[data-slot=channel-card]')
    for (const [name, text] of [[ALICE_MASKED, '上次测试 1104 ms'], [CAROL_MASKED, '上次测试 upstream_timeout'], ['spare-compat', '未测过']]) {
      const probe = cards.filter({ hasText: name }).locator('[data-slot=last-probe]')
      await expect(probe).toContainText(text)
      await expect(probe).not.toHaveRole('button')
      await probe.click()
    }
    expect(tests).toEqual([])
    await cards.filter({ hasText: ALICE_MASKED }).getByRole('button', { name: '测试', exact: true }).click()
    await expect.poll(() => tests).toEqual(['POST /admin/channels/1/test'])
  })

  test(`渠道防误操作 ${view}：换条件时锁住旧行，Esc 区分撤稿和清除，搜索宽度稳定`, async ({ page }) => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    await installChannelMocks(page)
    await page.route('**/admin/channels?*', async route => {
      if (new URL(route.request().url()).searchParams.get('q') === 'bob') await gate
      return route.fallback()
    })
    await page.goto(`/admin/channels?view=${view}&status=enabled`)
    const search = page.locator('#ch-search')
    const row = page.locator('[data-slot=channel-card]').first()
    await expect(row.getByRole('switch')).toBeEnabled()
    const width = (await search.boundingBox())!.width
    await search.fill('bob')
    expect((await search.boundingBox())!.width).toBe(width)
    await search.press('Enter')
    await expect(page.locator('[data-slot=table-viewport]')).toHaveAttribute('aria-busy', 'true')
    await expect(row.getByRole('switch')).toBeDisabled()
    for (const name of ['置顶', '测试', '编辑', '更多操作']) await expect(row.getByRole('button', { name, exact: true })).toBeDisabled()
    release()
    await expect(row).toContainText('bob-team')
    await expect(row.getByRole('switch')).toBeEnabled()
    expect((await search.boundingBox())!.width).toBe(width)
    await search.fill('carol')
    await search.press('Escape')
    await expect(search).toHaveValue('bob')
    await search.press('Escape')
    await expect(page).not.toHaveURL(/q=bob/)
    await expect(page).toHaveURL(/status=enabled/)
    await search.fill('draft')
    await page.getByRole('button', { name: '清空筛选' }).first().click()
    await expect(search).toHaveValue('')
    await expect(page).not.toHaveURL(/status=enabled/)
  })
  test(`渠道只读 ${view}：不提供写入和测试入口，不能通过创建链接误入表单`, async ({ page }) => {
    await installChannelMocks(page)
    await page.route('**/api/me', route => route.fulfill({ json: { user_id: 7, role: 10, permissions: ['channel.read'], key_id: 9, group: 'default', balance_micro: 0 } }))
    await page.goto(`/admin/channels?view=${view}&tab=create`)
    const row = page.locator('[data-slot=channel-card]').first()
    await expect(row).toBeVisible()
    await expect(row.getByRole('switch')).toHaveCount(0)
    await expect(row.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0)
    const panel = page.locator('[data-slot=table-viewport]')
    await expect(panel.getByRole('checkbox')).toHaveCount(0)
    await expect(panel.getByRole('button', { name: /default|未入池/ })).toHaveCount(0)
    await expect(panel.getByText('未入池，请联系管理员')).toBeVisible()
    await expect(page.getByRole('button', { name: /测试全部启用渠道|新建渠道/ })).toHaveCount(0)
    await expect(page.locator('#channels-tabs-create')).toHaveCount(0)
    await expect(page.locator('#ch-search')).toBeEnabled()
  })
}

test('渠道测活：双击不重发，两行并发切卡片仍锁定，乱序失败后重试只替换本行提示', async ({ page }) => {
  await prepare(page, { channels: [ALICE, OPENAI] })
  const requests: Route[] = []
  await page.route('**/admin/channels/*/test', route => { requests.push(route) })
  const rows = page.locator('[data-slot=channel-card]')
  const alice = rows.filter({ hasText: ALICE_MASKED }).getByRole('button', { name: '测试', exact: true })
  const other = rows.filter({ hasText: OPENAI.name }).getByRole('button', { name: '测试', exact: true })
  const toasts = page.locator('[data-slot=toaster]')
  const alerts = toasts.getByRole('alert')
  await alice.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await expect(alice).toBeDisabled()
  await other.click()
  await expect.poll(() => requests.map(r => [new URL(r.request().url()).pathname, r.request().postDataJSON()])).toEqual([
    ['/admin/channels/1/test', { model: ALICE.models[0] }], ['/admin/channels/4/test', { model: OPENAI.models[0] }],
  ])
  for (const button of [alice, other]) await expect(button).toHaveAttribute('aria-busy', 'true')
  await page.locator('[data-slot=channel-view-toggle]').getByRole('button', { name: '卡片' }).click()
  await expect(page.locator('[data-slot=channel-card-grid]')).toBeVisible()
  await expect(rows.first().getByRole('button', { name: '编辑', exact: true })).toBeEnabled()
  for (const button of [alice, other]) await expect(button).toBeDisabled()
  await requests[1].fulfill({ json: { ok: false, scope: 'model', error_code: 'upstream_not_json' } })
  await expect(alerts.filter({ hasText: OPENAI.name })).toContainText('上游返回的是网页而不是 JSON')
  await expect(other).toBeEnabled()
  await expect(alice).toBeDisabled()
  await requests[0].fulfill({ json: { ok: false, error_code: 'probe_timeout' } })
  await expect(alerts.filter({ hasText: ALICE_MASKED })).toContainText('测活失败：probe_timeout')
  await expect(alice).toBeEnabled()
  await alice.press('Enter')
  await expect.poll(() => requests.length).toBe(3)
  await requests[2].fulfill({ json: { ok: true } })
  const success = toasts.getByRole('status').filter({ hasText: ALICE_MASKED })
  await expect(success.getByText(`${ALICE.models[0]} · 连通正常`, { exact: true })).toBeVisible()
  await expect(alerts.filter({ hasText: ALICE_MASKED })).toHaveCount(0)
  await expect(alerts).toContainText(OPENAI.name)
  await expect(toasts).not.toContainText(ALICE.name)
})

test('渠道余额和置顶：两行分别锁定，跨操作可并发，余额重试保留同渠道的测活错误', async ({ page }) => {
  const channel = { ...OPENAI, pinned: false }
  await prepare(page, { path: '/admin/channels?view=cards', channels: [channel, { ...SPARE, status: 1 }] })
  const balances: Route[] = []
  const pins: Route[] = []
  await page.route('**/admin/channels/*/balance', route => { balances.push(route) })
  await page.route('**/admin/channels/*/pin', route => { pins.push(route) })
  await page.route('**/admin/channels/4/test', route => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
  const rows = page.locator('[data-slot=channel-card]')
  const main = rows.filter({ hasText: OPENAI.name })
  const spare = rows.filter({ hasText: SPARE.name })
  const refresh = main.getByRole('button', { name: '20:45 查询' })
  const query = spare.getByRole('button', { name: '查上游余额' })
  const pinMain = main.getByRole('button', { name: '置顶', exact: true })
  const pinSpare = spare.getByRole('button', { name: '置顶', exact: true })
  const toasts = page.locator('[data-slot=toaster]')
  const errors = toasts.getByRole('alert').filter({ hasText: OPENAI.name })
  await refresh.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await query.click()
  await pinMain.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await pinSpare.click()
  await expect.poll(() => balances.map(r => new URL(r.request().url()).pathname)).toEqual(['/admin/channels/4/balance', '/admin/channels/5/balance'])
  await expect.poll(() => pins.map(r => new URL(r.request().url()).pathname)).toEqual(['/admin/channels/4/pin', '/admin/channels/5/pin'])
  for (const button of [refresh, query, pinMain, pinSpare]) await expect(button).toBeDisabled()
  await page.locator('[data-slot=channel-view-toggle]').getByRole('button', { name: '列表' }).click()
  await expect(rowOf(page, OPENAI.name).getByRole('switch')).toBeEnabled()
  await main.getByRole('button', { name: '更多操作' }).click()
  await expect(page.getByRole('menuitem', { name: '查上游余额' })).toBeDisabled()
  await page.keyboard.press('Escape')
  expect(pins[0].request().postDataJSON()).toEqual({ pinned: true })
  channel.pinned = true
  await pins[0].fulfill({ json: { ok: true, pinned: true, pinned_at: NOW.toISOString() } })
  await expect(main.getByRole('button', { name: '取消置顶', exact: true })).toBeEnabled()
  await expect(pinSpare).toBeDisabled()
  await expect(refresh).toBeDisabled()
  await balances[0].fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
  await expect(errors).toContainText('查上游余额')
  await expect(refresh).toBeEnabled()
  await expect(query).toBeDisabled()
  await main.getByRole('button', { name: '测试', exact: true }).press('Enter')
  await expect(errors).toHaveCount(2)
  await refresh.press('Enter')
  await expect.poll(() => balances.length).toBe(3)
  await balances[2].fulfill({ json: OPENAI.last_balance })
  await expect(toasts.getByRole('status').filter({ hasText: OPENAI.name })).toContainText('12.34')
  await expect(errors).toContainText('测活失败：服务内部错误')
  await expect(query).toBeDisabled()
  await balances[1].fulfill({ json: OPENAI.last_balance })
  await pins[1].fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
  await expect(query).toBeEnabled()
  await expect(pinSpare).toBeEnabled()
})

test('渠道全量连通性：筛选不缩小范围，实际计数可见，无可测渠道不报成功', async ({ page }) => {
  await installChannelMocks(page)
  const tested: number[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/admin/channels/*/test', async route => {
    const req = route.request()
    tested.push(Number(new URL(req.url()).pathname.split('/')[3]))
    expect(req.postDataJSON()).toEqual({})
    await gate
    return route.fulfill({ json: { ok: true, latency_ms: 22 } })
  })
  await page.goto('/admin/channels?q=bob')
  const header = page.locator('[data-slot=page-header]')
  await expect(header).toContainText('共 1 条 · 1 启用')
  await expect(header).toContainText('不受当前筛选影响')
  const check = header.getByRole('button', { name: '测试全部启用渠道' })
  await check.click()
  await expect(header).toContainText('正在检查 4 个启用渠道')
  release()
  await expect(page.getByText(/测试完成：4 可达/)).toBeVisible()
  expect(tested.sort()).toEqual([1, 2, 3, 4])
  await page.route('**/admin/channels?status=1', route => route.fulfill({ json: { total: 0, enabled: 0, data: [] } }))
  await check.click()
  await expect(page.getByText(/没有可测试的启用渠道/)).toBeVisible()
  expect(tested).toHaveLength(4)
})

test('渠道仅限自管：两视图按行开放操作，入池为静态提示，全测跳过不可写渠道', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 })
  const channels = [{ ...ALICE, can_write: true }, { ...BOB, can_write: false, pools: ['default', 'north', 'west'] }, { ...OPENAI, can_write: true }]
  await installChannelMocks(page, { channels })
  await page.route('**/api/me', route => route.fulfill({ json: { user_id: 7, role: 10, permissions: ['channel.read', 'channel.write.own'], key_id: 9, group: 'default', balance_micro: 0 } }))
  const tested: string[] = []
  await page.route('**/admin/channels/*/test', route => {
    tested.push(new URL(route.request().url()).pathname)
    return route.fulfill({ json: { ok: true, latency_ms: 20 } })
  })
  await page.goto('/admin/channels')
  const panel = page.locator('[data-slot=table-viewport]')
  const rows = panel.locator('[data-slot=channel-card]')
  for (const mode of ['列表', '卡片']) {
    const entry = panel.locator('[data-slot=channel-view-toggle]').getByRole('button', { name: mode })
    await entry.click()
    await expect(entry).toHaveAttribute('aria-pressed', 'true')
    const pooled = rows.filter({ hasText: ALICE_MASKED })
    const orphan = rows.filter({ hasText: OPENAI.name })
    await expect(orphan.getByRole('switch')).toBeEnabled()
    await expect(pooled.getByRole('button', { name: '编辑', exact: true })).toBeEnabled()
    await expect(rows.filter({ hasText: BOB.name }).getByRole('switch')).toHaveCount(0)
    await expect(panel.getByRole('checkbox')).toHaveCount(0)
    await expect(rows.getByRole('button', { name: /default|未入池/ })).toHaveCount(0)
    const preview = rows.filter({ hasText: BOB.name }).getByText('default +2', { exact: true })
    await preview.focus()
    await expect(preview).toBeFocused()
    await expect(page.getByRole('tooltip')).toContainText('north')
    await expect(page.getByRole('tooltip')).toContainText('west')
    await expect(page.getByRole('tooltip')).not.toContainText('点击配置')
    await preview.press('Escape')
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    const pool = pooled.getByText('default', { exact: true })
    await expect(pool).toBeVisible()
    expect((await pool.boundingBox())!.x).toBeGreaterThanOrEqual((await pooled.boundingBox())!.x + 12)
    await expect(orphan.getByText('未入池，请联系管理员')).toBeVisible()
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  }
  await page.getByRole('button', { name: '测试全部启用渠道' }).click()
  await expect(page.getByText(/测试完成：2 可达/)).toBeVisible()
  expect(tested.sort()).toEqual(['/admin/channels/1/test', '/admin/channels/4/test'])
})

test('渠道卡片：全站可写仍按行限制批选，池名和未入池能直接编辑', async ({ page }) => {
  const channels = [{ ...ALICE, can_write: false }, BOB, OPENAI]
  await prepare(page, { path: '/admin/channels?view=cards', channels })
  const rows = page.locator('[data-slot=channel-card]')
  await expect(rows).toHaveCount(3)
  const locked = rows.filter({ hasText: ALICE_MASKED })
  await expect(locked.getByRole('checkbox')).toHaveCount(0)
  await expect(locked.getByRole('button', { name: 'default' })).toHaveCount(0)
  for (const [name, label] of [[BOB.name, 'default'], [OPENAI.name, '未入池']]) {
    await rows.filter({ hasText: name }).getByRole('button', { name: label, exact: true }).click()
    await expect(page.getByRole('dialog').locator('#channel-pools')).toHaveAttribute('open', '')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  await page.getByRole('checkbox', { name: '全选本页' }).check()
  await expect(page.getByRole('toolbar', { name: '已选 2 项' })).toBeVisible()
})

test('渠道列表：地址里手敲 status=enabled 直接生效，数字和别的非法值都忽略', async ({ page }) => {
  const hits: string[] = []
  await prepare(page, { path: '/admin/channels?status=enabled', onList: (url) => hits.push(url.search) })
  await expect(page.locator('tbody tr')).toHaveCount(4)
  await expect(page.getByRole('group', { name: '状态', exact: true }).getByRole('button', { name: '已启用', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(hits.at(-1)).toBe('?limit=10&offset=0&status=1')
  await page.goto('/admin/channels?status=9')
  await expect(page.locator('tbody tr')).toHaveCount(5)
  expect(hits.at(-1)).toBe('?limit=10&offset=0')
})

test('渠道列表：双层结构化渠道卡片行——上层身份路由与实时控制，下层额度 / 健康 / 近 30 天遥测', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  const alice = rowOf(page, ALICE_MASKED)
  await expect(alice).toBeVisible()
  await expect(page.locator('[data-slot="channel-card"]')).toHaveCount(5)

  // 上层左侧：名称（粗体）+ #ID + 平台档位胶囊 + 出口 + 常驻路由信息
  await expect(alice.locator('[data-slot="channel-name"]')).toHaveText(ALICE_MASKED)
  await expect(alice.locator('[data-slot="channel-name"]')).toHaveCSS('font-weight', '600')
  await expect(alice.getByText('#1', { exact: true })).toBeVisible()
  await expect(alice.locator('[data-slot="provider-chip"]')).toHaveText('Claude Pro')
  // 订阅渠道都打官方地址，不逐行重复；邮箱就是渠道名时也不重复账号
  await expect(alice).not.toContainText('api.anthropic.com')
  await expect(alice.locator('[data-slot="channel-account"]')).toHaveCount(0)
  await expect(alice.locator('[data-slot="channel-host"]')).toHaveCount(0)
  const meta = alice.locator('[data-slot="channel-meta"]')
  await expect(meta.locator('[data-slot="channel-egress"]').getByTitle('代理 216.167.15.231', { exact: true })).toHaveText('216.167.15.231')
  const schedule = alice.locator('[data-slot="channel-schedule"]')
  await expect(schedule).toContainText('default')
  await expect(schedule).toContainText('2 个模型')
  await expect(schedule).toContainText('优先级 0')

  // 上层右侧：实时状态胶囊 + 最近测试 + 调度开关 + 操作按钮组
  const state = alice.locator('[data-slot="channel-status"]')
  await expect(state.locator('[data-slot="key-state-summary"]')).toHaveText('凭证 1/1 可用')
  await expect(state.locator('[data-slot="last-probe"]')).toContainText(/上次测试\s*1104 ms/)
  await expect(state.locator('[data-slot="last-probe"]')).toContainText('10-16 22:06')
  await expect(alice.locator('[data-slot="key-state-detail"]')).toHaveCount(0)
  await expect(alice.getByRole('switch', { name: `参与调度：${ALICE_MASKED}` })).toBeChecked()
  // 凭证到期属于编辑详情，不占列表
  await expect(alice).not.toContainText('到期')
  await expect(alice).not.toContainText('10-24 01:50 到期')

  // 下层区域一（额度）：每个窗口独占一行竖向排列
  const fiveHour = alice.getByRole('progressbar', { name: '5小时额度用量' })
  const sevenDay = alice.getByRole('progressbar', { name: '7天额度用量' })
  await expect(fiveHour).toHaveAttribute('aria-valuenow', '0')
  await expect(sevenDay).toHaveAttribute('aria-valuenow', '0')
  await expect(alice.locator('[data-slot="quota-meter"]')).toHaveCount(2)
  await expect(alice.locator('[data-slot="quota-meter"]').first()).toContainText('5h')
  await expect(alice.locator('[data-slot="quota-meter"]').nth(1)).toContainText('7d')
  await expect(alice.locator('[data-slot="quota-reset"]').nth(1)).toHaveText('5天22小时')

  // 下层区域二（24h 健康与 TTFT）
  const health = alice.locator('[data-slot="channel-health"]')
  await expect(health.locator('[data-slot="health-24h"]')).toHaveText(/^错误率\s*0\.0%\s*近 24h · 1 次$/)
  await expect(health.locator('[data-slot="health-ttft"]')).toContainText('TTFT p50 800 ms · p95 900 ms')

  // 下层区域三（近 30 天）
  const usage = alice.locator('[data-slot="channel-usage"]')
  const spend = alice.locator('[data-slot="channel-spend"]')
  await expect(spend).toHaveText('$314.68')
  await expect(spend).toHaveCSS('font-weight', '600')
  await expect(usage).toContainText('2,085 次 · 6.4亿 tokens')
  await expect(alice).not.toContainText('US$314.68')

  // 操作格：测试 / 编辑 / 更多操作三个图标按钮
  const actions = alice.getByRole('group', { name: '操作', exact: true })
  await expect(actions).toHaveAttribute('data-slot', 'action-group')
  for (const name of ['测试', '编辑', '更多操作']) {
    const button = actions.getByRole('button', { name, exact: true })
    await expect(button).toBeVisible()
    await expect(button).toHaveText('')
    await expect(button.locator('svg')).toHaveCount(1)
  }
  await expect(alice.getByRole('button', { name: '复制', exact: true })).toHaveCount(0)
  await expect(alice.getByRole('button', { name: '删除', exact: true })).toHaveCount(0)
  await expect(alice.getByRole('button', { name: '测试输出', exact: true })).toHaveCount(0)
})

test('渠道列表：额度条只用红黄绿三种颜色；账号与渠道名不同时在第二行补出账号', async ({ page }) => {
  await prepare(page)
  const bob = rowOf(page, 'bob-team')
  await expect(bob).toContainText('Claude Max 5x')
  // 邮箱不是渠道名：第二行胶囊后面补出账号（遮过的），「账号」二字只给读屏
  await expect(bob.locator('[data-slot="channel-account"]')).toHaveText(BOB_MASKED)
  await expect(bob.locator('[data-slot="channel-meta"]')).toContainText('账号')
  await expect(bob).not.toContainText('bob@hot-shot.com')
  const bobFive = bob.getByRole('progressbar', { name: '5小时额度用量' })
  const bobSeven = bob.getByRole('progressbar', { name: '7天额度用量' })
  await expect(bobFive).toHaveAttribute('aria-valuenow', '55')
  await expect(bobSeven).toHaveAttribute('aria-valuenow', '18')
  // 5 小时和 7 天都不到 70%：同一种绿，不再按窗口各配一种颜色
  await expect(bobFive.locator('div')).toHaveClass(/bg-success/)
  await expect(bobSeven.locator('div')).toHaveClass(/bg-success/)
  await expect(bob).toContainText('15分钟')

  const carol = rowOf(page, CAROL_MASKED)
  await expect(carol.getByRole('progressbar', { name: '5小时额度用量' }).locator('div')).toHaveClass(/bg-destructive/)
  await expect(carol.getByRole('progressbar', { name: '7天额度用量' }).locator('div')).toHaveClass(/bg-warning/)
})

test('渠道列表：额度仪表竖向分层展示，进度条跨卡片严格对齐且宽度充裕，重置倒计时在右侧', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  await expect(page.getByRole('progressbar')).toHaveCount(6)
  const boxes = []
  for (const bar of await page.getByRole('progressbar').all()) boxes.push((await bar.boundingBox())!)
  // 跨所有订阅卡片的每一条进度条：同一竖列左缘对齐、完全等宽，且拥有充裕的读数宽度
  for (const box of boxes) {
    expect(Math.abs(box.x - boxes[0].x)).toBeLessThanOrEqual(1)
    expect(Math.abs(box.width - boxes[0].width)).toBeLessThanOrEqual(1)
    expect(box.width).toBeGreaterThanOrEqual(180)
  }
  // 同一张卡片内：5h 在上、7d 在下，不再挤在同一行
  expect(boxes[1].y).toBeGreaterThan(boxes[0].y + boxes[0].height)
  expect(boxes[3].y).toBeGreaterThan(boxes[2].y + boxes[2].height)

  // 重置说明位于对应进度条的右侧同一行
  const bob = rowOf(page, 'bob-team')
  const resets = bob.locator('[data-slot="quota-reset"]')
  await expect(resets).toHaveText(['15分钟', '5天10小时'])
  const bars = [(await bob.getByRole('progressbar').nth(0).boundingBox())!, (await bob.getByRole('progressbar').nth(1).boundingBox())!]
  for (const index of [0, 1]) {
    const reset = (await resets.nth(index).boundingBox())!
    expect(reset.x).toBeGreaterThan(bars[index].x + bars[index].width)
    expect(Math.abs(reset.y + reset.height / 2 - (bars[index].y + bars[index].height / 2))).toBeLessThanOrEqual(4)
  }
})

test('渠道列表：部分 key 不可用时展开告警条并提示恢复时间；停用与未入池各有清晰标识', async ({ page }) => {
  await prepare(page)
  const carol = rowOf(page, CAROL_MASKED)
  const status = carol.locator('[data-slot="channel-status"]')
  await expect(status.locator('[data-slot="key-state-summary"]')).toHaveText('凭证 1/2 可用')
  await expect(status.locator('[data-slot="last-probe"]')).toContainText('upstream_timeout')
  // 异常 key 诊断条独立展开，不挤进首行状态胶囊
  const detail = carol.locator('[data-slot="key-state-detail"]')
  await expect(detail).toContainText('冷却 1')
  await expect(detail).toContainText('约 20 分钟后恢复')
  await expect(detail).not.toContainText('upstream_timeout')
  await expect(status).not.toContainText('冷却 1')
  const health = carol.locator('[data-slot="health-24h"]')
  await expect(health).toHaveText(/^错误率偏高\s*15\.0%\s*近 24h · 80 次$/)
  await expect(carol.locator('[data-slot="health-ttft"]')).toContainText('渠道切换 5')
  // 自上而下三层：上层状态 → 诊断条 → 下层健康遥测
  const ys = []
  for (const part of [status, detail, health]) ys.push((await part.boundingBox())!.y)
  expect(ys[0]).toBeLessThan(ys[1])
  expect(ys[1]).toBeLessThan(ys[2])
  await expect(carol).not.toContainText('已过期')
  // 有告警条的卡片高于同类型的健康卡片
  expect((await carol.boundingBox())!.height).toBeGreaterThan((await rowOf(page, 'bob-team').boundingBox())!.height + 12)

  const openai = rowOf(page, 'openai-main')
  await expect(openai.locator('[data-slot="channel-status"]')).toContainText('未入池')
  await expect(openai.locator('[data-slot="provider-chip"]')).toHaveText('OpenAI API')
  await expect(openai.locator('[data-slot="channel-host"]')).toHaveText('api.openai.com')
  await expect(openai.locator('[data-slot="channel-host"]')).toHaveAttribute('title', 'https://api.openai.com/v1')
  await expect(openai.locator('[data-slot="channel-egress"]')).toContainText('直连')
  const balance = openai.locator('[data-slot="channel-balance"]')
  await expect(balance).toContainText('$12.34')
  await expect(balance).toContainText('余额')
  await expect(balance).toContainText('20:45 查询')
  const usage = openai.locator('[data-slot="channel-usage"]')
  await expect(usage).toContainText('—')
  await expect(usage).toContainText('近 30 天暂无计费调用')
  await expect(usage).toHaveAttribute('title', '近 30 天暂无计费调用')

  const spare = rowOf(page, 'spare-compat')
  await expect(spare.locator('[data-slot="channel-status"]')).toContainText('停用')
  await expect(spare.getByRole('switch', { name: '参与调度：spare-compat' })).not.toBeChecked()
  await expect(spare.locator('[data-slot="last-probe"]')).toHaveText('未测过')
  await expect(spare).toContainText('无请求')
  await expect(spare.locator('[data-slot="channel-name"]')).toHaveClass(/text-muted-foreground/)
  await expect(rowOf(page, 'openai-main').locator('[data-slot="channel-name"]')).not.toHaveClass(/text-muted-foreground/)
  await expect(spare.getByRole('progressbar')).toHaveCount(0)
})

test('渠道列表：供应商控制台入口平时收起，悬停整行或键盘聚焦才现身', async ({ page }) => {
  await prepare(page)
  const openai = rowOf(page, 'openai-main')
  const link = openai.getByRole('link', { name: '打开供应商控制台' })
  await expect(link).toHaveAttribute('href', 'https://platform.openai.com/usage')
  await expect(link).toHaveCSS('opacity', '0')
  await openai.hover()
  await expect(link).toHaveCSS('opacity', '1')
  await page.mouse.move(0, 0)
  await expect(link).toHaveCSS('opacity', '0')
  await link.focus()
  await expect(link).toHaveCSS('opacity', '1')
})

async function waitForMenuLayout(page: Page) {
  await expect(page.getByRole('progressbar')).toHaveCount(6)
  await expect(page.locator('[data-slot="channel-spend"]').first()).toHaveText('$314.68')
  await expect(rowOf(page, ALICE_MASKED)).toContainText('216.167.15.231')
}

test('渠道列表：「···」菜单收纳试聊 / 余额 / 额度上限 / 复制 / 删除，键盘可开可关', async ({ page }) => {
  await prepare(page)
  await waitForMenuLayout(page)
  const openai = rowOf(page, 'openai-main')
  const more = openai.getByRole('button', { name: '更多操作', exact: true })
  await expect(more).toHaveAttribute('aria-haspopup', 'menu')
  await expect(more).toHaveAttribute('aria-expanded', 'false')
  await more.click()
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  await expect(more).toHaveAttribute('aria-expanded', 'true')
  // openai 有余额接口：七项都在；删除排在分隔线之后
  await expect(menu.getByRole('menuitem')).toHaveText(['测试输出', '模型验真', '查上游余额', '额度上限', '复制', '作为模板新建', '删除'])
  // 打开后焦点落在第一项
  await expect(menu.getByRole('menuitem', { name: '测试输出', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem', { name: '模型验真', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(more).toBeFocused()

  // 键盘：触发器上按 ↑ 直接从最后一项开始
  await page.keyboard.press('ArrowUp')
  await expect(page.getByRole('menuitem', { name: '删除', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')

  // 没有余额接口的协议不列「查上游余额」
  const alice = rowOf(page, ALICE_MASKED)
  await alice.getByRole('button', { name: '更多操作', exact: true }).click()
  await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText(['测试输出', '模型验真', '额度上限', '复制', '作为模板新建', '删除'])
  // 点菜单外收起
  await page.locator('#main-content').getByRole('heading', { name: '渠道' }).click()
  await expect(page.getByRole('menu')).toHaveCount(0)
})

test('渠道列表：菜单项走原有动作——试聊开抽屉、复制带 -copy、删除要手输名称', async ({ page }) => {
  const calls: { path: string; method: string; body: Json | null }[] = []
  await prepare(page)
  await page.route('**/admin/channels/*/duplicate', async (route) => {
    const r = route.request()
    calls.push({ path: new URL(r.url()).pathname, method: r.method(), body: (r.postDataJSON() ?? null) as Json | null })
    await route.fulfill({ json: { ok: true } })
  })
  await page.route(/\/admin\/channels\/\d+$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    const r = route.request()
    calls.push({ path: new URL(r.url()).pathname, method: r.method(), body: null })
    await route.fulfill({ json: { ok: true } })
  })
  await waitForMenuLayout(page)
  const openai = rowOf(page, 'openai-main')
  const open = async (name: string) => {
    await openai.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name, exact: true }).click()
  }

  await open('复制')
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]).toEqual({ path: '/admin/channels/4/duplicate', method: 'POST', body: { name: 'openai-main-copy' } })

  await open('测试输出')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await open('删除')
  const confirm = page.getByRole('alertdialog')
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeDisabled()
  await confirm.locator('#confirm-text').fill('openai-main')
  await confirm.getByRole('button', { name: '删除', exact: true }).click()
  await expect.poll(() => calls.some((c) => c.method === 'DELETE' && c.path === '/admin/channels/4')).toBe(true)
})

test('渠道列表：菜单浮在表格之上不被裁掉；末行放不下就向上翻；触发器一动就收起', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 })
  await prepare(page)
  await waitForMenuLayout(page)
  const viewport = page.viewportSize()!
  const last = rowOf(page, 'spare-compat').getByRole('button', { name: '更多操作', exact: true })
  // 滚到表格底：末行贴着窗口下沿，下方放不下菜单。直接 el.click()，
  // 免得 Playwright 为了点击又把触发器滚回视野中央
  await page.locator('[data-slot="table-viewport"]').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await last.evaluate((el) => (el as HTMLElement).click())
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  const menuBox = (await menu.boundingBox())!
  const triggerBox = (await last.boundingBox())!
  // 前提：触发器下方确实放不下整个菜单，否则这条测的不是「翻到上方」
  expect(viewport.height - (triggerBox.y + triggerBox.height)).toBeLessThan(menuBox.height + 14)
  // 完整落在窗口里，并且没有被表格的滚动容器裁掉
  expect(menuBox.y).toBeGreaterThanOrEqual(0)
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(viewport.height)
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(viewport.width)
  // 翻到触发器上方
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(triggerBox.y)
  // 菜单项都能点到（没被别的元素盖住）
  await menu.getByRole('menuitem', { name: '复制', exact: true }).hover()

  // 表格滚动把触发器带走时，菜单跟着收起，不悬在半空
  await page.locator('[data-slot="table-viewport"]').evaluate((el) => {
    el.scrollTop = el.scrollTop === 0 ? 60 : 0
  })
  await expect(menu).toHaveCount(0)
})

test('渠道操作：手机列表和卡片保留四个有短标签的触控动作，英文窄屏不挤出列表', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 })
  await prepare(page)
  const expectMobileToolbar = async (names: string[]) => {
    const actions = page.locator('[data-slot=page-header-actions]').getByRole('button')
    for (const [i, name] of names.entries()) await expect(actions.nth(i)).toHaveAccessibleName(name)
    const toolbar = page.locator('[data-slot=toolbar]')
    const rows = [[actions, 3], [toolbar.locator('input, [data-slot=button]'), 2], [toolbar.locator('[role=group] button, select'), 4]] as const
    let bottom = 0
    for (const [row, count] of rows) {
      await expect(row).toHaveCount(count)
      const boxes = await row.evaluateAll(nodes => nodes.map(node => {
        const { x, y, width, height, right, bottom } = node.getBoundingClientRect()
        return { x, y, width, height, right, bottom }
      }))
      let right = 0
      for (const box of boxes) {
        expect(box.x).toBeGreaterThan(right)
        expect(box.y).toBeGreaterThan(bottom)
        expect(box.y).toBe(boxes[0].y)
        expect(box.width).toBeGreaterThanOrEqual(44)
        expect(box.height).toBeGreaterThanOrEqual(44)
        expect(box.right).toBeLessThanOrEqual(304)
        right = box.right
      }
      bottom = boxes[0].bottom
    }
  }
  await expectMobileToolbar(['测试全部启用渠道', '路由诊断', '新建渠道'])
  await page.getByRole('banner').getByRole('button', { name: '语言', exact: true }).click()
  await page.getByRole('menuitem', { name: 'English', exact: true }).click()
  await expectMobileToolbar(['Test all enabled', 'Route diagnosis', 'New channel'])
  const panel = page.locator('[data-slot=table-viewport]')
  const toggle = page.locator('[data-slot=channel-view-toggle]')
  for (const name of ['List', 'Cards']) {
    const entry = toggle.getByRole('button', { name, exact: true })
    await entry.click()
    await expect(entry).toHaveAttribute('aria-pressed', 'true')
    const card = page.locator('[data-slot=channel-card]').first()
    const group = card.locator('[data-slot=action-group]')
    const bounds = await card.boundingBox()
    const pool = await card.getByRole('button', { name: 'default', exact: true }).boundingBox()
    expect(pool!.x).toBeGreaterThanOrEqual(bounds!.x + 12)
    const controls = group.getByRole('button')
    await expect(controls).toHaveCount(4)
    await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    const boxes = await controls.evaluateAll(buttons => buttons.map(button => {
      const box = button.getBoundingClientRect()
      return { width: box.width, height: box.height, right: box.right, left: box.left, caption: getComputedStyle(button, '::after').content }
    }))
    expect(boxes.map(b => b.caption)).toEqual(['"Pin"', '"Test"', '"Edit"', '"More"'])
    for (const [i, box] of boxes.entries()) {
      expect(box.width).toBeGreaterThanOrEqual(44)
      expect(box.height).toBeGreaterThanOrEqual(44)
      expect(box.right).toBeLessThanOrEqual(304)
      if (i > 0) expect(box.left).toBeGreaterThanOrEqual(boxes[i - 1].right)
    }
  }
})

test('渠道列表：窗口缩放时「···」菜单收起；窄屏卡片自适应重排无横向滚动', async ({ page }) => {
  await prepare(page)
  await rowOf(page, ALICE_MASKED).getByRole('button', { name: '更多操作', exact: true }).click()
  await expect(page.getByRole('menu')).toBeVisible()
  await page.setViewportSize({ width: 1100, height: 800 })
  await expect(page.getByRole('menu')).toHaveCount(0)

  for (const width of [800, 390]) {
    await page.setViewportSize({ width, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  }
})

test('渠道列表：桌面在表底按空格首次勾选，批选栏出现后焦点仍完整可见且仅表内滚动', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 })
  await prepare(page)
  await expect(page.getByRole('progressbar')).toHaveCount(6)
  const viewport = page.locator('[data-slot="table-viewport"]')
  const checkbox = viewport.getByRole('checkbox', { name: '勾选 spare-compat' })
  await checkbox.focus()
  const before = await checkbox.evaluate((el) => {
    const scroller = el.closest('[data-slot="table-viewport"]')!
    const gap = () => scroller.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom
    scroller.scrollTop += 20 - gap()
    return { gap: gap(), top: scroller.scrollTop, pageY: window.scrollY }
  })
  expect(Math.abs(before.gap - 20)).toBeLessThanOrEqual(1)
  await expect(checkbox).toBeInViewport({ ratio: 1 })
  await expect(checkbox).toBeFocused()

  await page.keyboard.press('Space')
  await expect(checkbox).toBeChecked()
  await expect(page.getByRole('toolbar', { name: '已选 1 项' })).toHaveCSS('opacity', '1')
  await expect(checkbox).toBeInViewport({ ratio: 1 })
  await expect(checkbox).toBeFocused()
  expect(await viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(before.top)
  expect(await page.evaluate(() => window.scrollY)).toBe(before.pageY)
})

for (const width of [320, 390]) {
  test(`渠道列表 ${width}px：全选后滚到底，批量浮条不遮挡末行和分页`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await prepare(page)
    await page.getByRole('checkbox', { name: '全选本页' }).check()
    const bar = page.getByRole('toolbar', { name: '已选 5 项' })
    const last = page.locator('tbody tr').last()
    const pager = page.getByRole('navigation', { name: '分页' })
    await expect(bar).toHaveCSS('opacity', '1')

    // 末行进入视口后才会按实际内容排版；每轮重新滚到底，不让 Playwright 为点击自动滚动。
    await expect(async () => {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      const row = (await last.boundingBox())!
      const nav = (await pager.boundingBox())!
      const actions = (await bar.boundingBox())!
      expect(row.y).toBeGreaterThanOrEqual(0)
      expect(row.y + row.height).toBeLessThanOrEqual(nav.y)
      expect(nav.y + nav.height).toBeLessThanOrEqual(actions.y)
      expect(actions.y + actions.height).toBeLessThanOrEqual(page.viewportSize()!.height)
      for (const target of [last, pager.getByLabel('每页条数'), pager.getByRole('button', { name: '1', exact: true })]) {
        const hit = await target.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
        })
        expect(hit, target.toString()).toBe(true)
      }
    }).toPass({ timeout: 5000 })
  })
}

test('渠道列表 768px 英文：全选后表内仍可滚动，批选栏不遮挡分页，键盘往返切换视图保留焦点与吸顶操作', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 700 })
  await prepare(page)
  await page.addInitScript(() => localStorage.setItem('okapi.lang', 'en'))
  await page.reload()
  const viewport = page.locator('[data-slot="table-viewport"]')
  const controls = viewport.getByRole('group', { name: 'Channels', exact: true })
  const toggle = controls.getByRole('group', { name: 'View mode' })
  const select = controls.getByRole('checkbox', { name: 'Select all on page' })
  await select.check()
  const pager = page.getByRole('navigation', { name: 'Pagination' })
  const bar = page.getByRole('toolbar', { name: '5 selected' })
  await expect(bar).toHaveCSS('opacity', '1')
  const expectSticky = async () => {
    await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    await expect(controls).toHaveCSS('position', 'sticky')
    await expect(controls).toBeInViewport({ ratio: 1 })
    const table = (await viewport.boundingBox())!
    const header = (await controls.boundingBox())!
    expect(Math.abs(header.y - table.y)).toBeLessThanOrEqual(1)
    expect(header.y + header.height).toBeLessThan(table.y + table.height)
    expect(await controls.locator('input, button').evaluateAll(items => items.every(item => {
      const { x, y, width, height } = item.getBoundingClientRect()
      return item.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    }))).toBe(true)
  }
  await viewport.hover()
  await page.mouse.wheel(0, page.viewportSize()!.height)
  await expectSticky()

  const table = (await viewport.boundingBox())!
  const nav = (await pager.boundingBox())!
  const actions = (await bar.boundingBox())!
  expect(table.y + table.height).toBeLessThanOrEqual(nav.y)
  expect(nav.y + nav.height).toBeLessThanOrEqual(actions.y)
  expect(actions.y + actions.height).toBeLessThanOrEqual(page.viewportSize()!.height)
  await expect.poll(() => page.evaluate(() => {
    const root = document.documentElement
    return root.scrollWidth <= window.innerWidth && root.scrollHeight <= window.innerHeight
  })).toBe(true)

  const original = await toggle.evaluateHandle(group => Array.from(group.querySelectorAll('button')))
  await toggle.getByRole('button', { name: 'List' }).focus()
  for (const [key, name, content] of [['ArrowRight', 'Cards', '[data-slot=channel-card-grid]'], ['ArrowLeft', 'List', 'table']]) {
    const button = toggle.getByRole('button', { name, exact: true })
    await page.keyboard.press(key)
    await expect(button).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    await expect(viewport.locator(content)).toBeVisible()
    await expect(select).toBeEnabled()
    await expect(select).toBeChecked()
    await expect(button).toBeFocused()
    expect(await original.evaluate(buttons => buttons.length === 2 && buttons.every(b => b.isConnected))).toBe(true)
    await viewport.evaluate(el => { el.scrollTop = 200 })
    await expectSticky()
  }

  const size = pager.getByLabel('Rows per page')
  await size.click({ trial: true })
  await size.selectOption('20')
  await expect(size).toHaveValue('20')
})

test('渠道列表：1280 宽下卡片不出现横向滚动，路由信息完整可见，内容不越出卡片右缘', async ({ page }) => {
  await prepare(page)
  const viewport = page.locator('[data-slot="table-viewport"]')
  await expect(viewport).toBeVisible()
  expect(await viewport.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  const alice = rowOf(page, ALICE_MASKED)
  await expect(alice.getByText('#1', { exact: true })).toBeVisible()
  await expect(alice.locator('[data-slot="last-probe"]')).toContainText('1104 ms')
  await expect(alice.locator('[data-slot="channel-schedule"]')).toContainText('优先级 0')
  await expect(alice.locator('[data-slot="channel-schedule"]')).toContainText('2 个模型')
  await expect(alice.getByRole('switch')).toBeVisible()
  await expect(alice.getByRole('group', { name: '操作', exact: true })).toBeVisible()
  for (const name of [ALICE_MASKED, 'bob-team', CAROL_MASKED, 'openai-main']) {
    const overflow = await rowOf(page, name).locator('[data-slot="channel-card"]').evaluate((card) => {
      const box = card.getBoundingClientRect()
      return Math.max(0, ...[...card.querySelectorAll('*')].filter((node) => !node.classList.contains('sr-only') && node.getClientRects().length > 0)
        .map((node) => { const inner = node.getBoundingClientRect(); return inner.width === 0 ? 0 : inner.right - box.right }))
    })
    expect(overflow).toBeLessThanOrEqual(1)
  }
})

test('渠道列表：宽屏（1608）下额度条充裕舒展，近 30 天金额右缘逐卡对齐', async ({ page }) => {
  await page.setViewportSize({ width: 1608, height: 900 })
  await prepare(page)
  const viewport = page.locator('[data-slot="table-viewport"]')
  expect(await viewport.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  const alice = rowOf(page, ALICE_MASKED)
  const bob = rowOf(page, 'bob-team')
  const bar = (await alice.getByRole('progressbar', { name: '5小时额度用量' }).boundingBox())!
  expect(bar.width).toBeGreaterThanOrEqual(220)
  const amount = (await alice.locator('[data-slot="channel-spend"]').boundingBox())!
  const other = (await bob.locator('[data-slot="channel-spend"]').boundingBox())!
  expect(Math.abs(amount.x + amount.width - (other.x + other.width))).toBeLessThanOrEqual(1)
  const requests = (await alice.getByText(/2,085 次/).boundingBox())!
  expect(requests.y).toBeGreaterThan(amount.y + amount.height - 2)
  expect(Math.abs(requests.x + requests.width - (amount.x + amount.width))).toBeLessThanOrEqual(1)
})

test('渠道列表：深色主题下状态点与额度条仍用语义色', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('okapi.theme', 'dark'))
  await prepare(page)
  await expect(page.locator('html')).toHaveClass(/dark/)
  const carol = rowOf(page, CAROL_MASKED)
  await expect(carol.locator('[data-slot="key-state-summary"]')).toHaveClass(/text-warning/)
  await expect(carol.getByRole('progressbar', { name: '5小时额度用量' }).locator('div')).toHaveClass(/bg-destructive/)
})

test('渠道列表：额度条只有红黄绿三种颜色表示剩余，边界 70% 转黄、90% 转红', async ({ page }) => {
  await prepare(page)
  // 渠道 1 / 2 的额度改成踩着阈值的几组数
  const windows = (five: number, seven: number) => quota([
    { name: '5h', used_percent: five, resets_at: nowSec + 3600, window_secs: 18000 },
    { name: '7d', used_percent: seven, resets_at: nowSec + 3 * 86400, window_secs: 604800 },
  ])
  await page.route('**/admin/channels/1/usage?*', (route) => route.fulfill({ json: windows(69, 70) }))
  await page.route('**/admin/channels/2/usage?*', (route) => route.fulfill({ json: windows(89, 90) }))
  await page.reload()
  const bar = (row: string, label: string) => rowOf(page, row).getByRole('progressbar', { name: label }).locator('div')
  await expect(bar(ALICE_MASKED, '5小时额度用量')).toHaveClass(/bg-success/)
  await expect(bar(ALICE_MASKED, '7天额度用量')).toHaveClass(/bg-warning/)
  await expect(bar('bob-team', '5小时额度用量')).toHaveClass(/bg-warning/)
  await expect(bar('bob-team', '7天额度用量')).toHaveClass(/bg-destructive/)
  // 整张表里的额度条颜色只会是这三种，不会再出现琥珀 / 主色 / 其他色相
  const classes = await page.getByRole('progressbar').evaluateAll((nodes) => nodes.map((node) => node.firstElementChild?.className ?? ''))
  expect(classes.length).toBeGreaterThanOrEqual(6)
  for (const name of classes) {
    expect(name, name).toMatch(/\bbg-(success|warning|destructive)\b/)
    expect(name, name).not.toMatch(/\bbg-(amber|primary|info|blue|sky|emerald|green|red|yellow|orange|purple)\b/)
  }
})

test('渠道列表：测试 / 编辑 / 更多是图标按钮：悬停是便签提示，测试进行中转圈并禁用，结果提示里的渠道名已遮住', async ({ page }) => {
  await prepare(page)
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/admin/channels/1/test', async (route) => {
    await gate
    await route.fulfill({ json: { ok: true, latency_ms: 321 } })
  })
  const alice = rowOf(page, ALICE_MASKED)
  const test = alice.getByRole('button', { name: '测试', exact: true })
  const edit = alice.getByRole('button', { name: '编辑', exact: true })
  const more = alice.getByRole('button', { name: '更多操作', exact: true })
  // 三个一样大的图标按钮并排
  const boxes = await Promise.all([test, edit, more].map(async (button) => (await button.boundingBox())!))
  for (const box of boxes) {
    expect(box.width).toBeCloseTo(32, 1)
    expect(box.height).toBeCloseTo(32, 1)
  }
  expect(Math.abs(boxes[0].y - boxes[1].y)).toBeLessThanOrEqual(1)
  expect(Math.abs(boxes[1].y - boxes[2].y)).toBeLessThanOrEqual(1)
  // 悬停：便签样式的提示，字是按钮的名字
  await edit.hover()
  const tip = page.getByRole('tooltip')
  await expect(tip).toHaveText('编辑')
  await expect(tip).toHaveClass(/\bnote\b/)
  await page.mouse.move(0, 0)
  // 点测试：进行中按钮禁用并转圈，别的行不受影响
  await test.click()
  await expect(test).toBeDisabled()
  await expect(test).toHaveAttribute('aria-busy', 'true')
  await expect(test.locator('svg.animate-spin')).toBeVisible()
  await expect(rowOf(page, BOB_MASKED).getByRole('button', { name: '测试', exact: true })).toBeEnabled()
  release()
  // 结果 toast 的标题是渠道名：遮过的，不带完整邮箱
  const toast = page.getByText('321', { exact: false }).first()
  await expect(toast).toBeVisible()
  await expect(page.getByText(ALICE_MASKED).first()).toBeVisible()
  await expect(test).toBeEnabled()
  expect(await page.locator('body').innerText()).not.toContain('alice.dev@gmail.com')
})

test('渠道列表：订阅账号处处遮住中间部分——名字、账号行、悬停标题、勾选名、删除确认、试聊抽屉', async ({ page }) => {
  await prepare(page)
  const bob = rowOf(page, 'bob-team')
  const alice = rowOf(page, ALICE_MASKED)
  const carol = rowOf(page, CAROL_MASKED)
  // 名字（常常就是邮箱）：遮过，悬停标题也是遮过的
  await expect(alice.getByText(ALICE_MASKED, { exact: true })).toHaveAttribute('title', ALICE_MASKED)
  // 邮箱不是渠道名时另起一行的账号
  await expect(bob.getByText(BOB_MASKED, { exact: true })).toBeVisible()
  await expect(bob.locator(`[title="${BOB_MASKED}"]`)).toHaveCount(1)
  // 勾选与开关的读屏名也是遮过的
  await expect(alice.getByRole('checkbox', { name: `勾选 ${ALICE_MASKED}` })).toBeVisible()
  // 整页文字里没有任何一个完整邮箱
  const text = await page.locator('body').innerText()
  for (const raw of ['alice.dev@gmail.com', 'bob@hot-shot.com', 'carol@outlook.com']) expect(text).not.toContain(raw)
  const html = await page.locator('table').innerHTML()
  for (const raw of ['alice.dev@gmail.com', 'bob@hot-shot.com', 'carol@outlook.com']) expect(html).not.toContain(raw)

  // 试聊抽屉：标题、头部、账号下拉都是遮过的（carol 有两把 key，下拉里列账号）
  await carol.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '测试输出', exact: true }).click()
  const drawer = page.getByRole('dialog')
  await expect(drawer).toContainText(`账号测试 · ${CAROL_MASKED}`)
  const accounts = drawer.getByLabel('账号', { exact: true })
  await expect(accounts.locator('option')).toHaveText(['按调度顺序任选可用账号', `#31 · ${CAROL_MASKED}`, '#32'])
  expect(await drawer.innerText()).not.toContain('carol@outlook.com')
  await page.keyboard.press('Escape')

  // 删除确认：标题与要手输的文字都是遮过的，看到什么输什么
  await alice.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText(`删除 ${ALICE_MASKED}？`)
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeDisabled()
  await confirm.locator('#confirm-text').fill(ALICE_MASKED)
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeEnabled()
  expect(await confirm.innerText()).not.toContain('alice.dev@gmail.com')
})

test('渠道列表：渠道名只有被识别为账号名才遮中间——邮箱、或等于自己 key 的账号标识；其余渠道名原样', async ({ page }) => {
  await prepare(page)
  const named = (id: number, name: string, accountLabel?: string) => ({
    ...base, id, name, provider: 'anthropic_max', api_base: 'https://api.anthropic.com', status: 1, models: ['claude-sonnet-4-5'],
    keys: [key({ id: id * 10, ...(accountLabel ? { account_label: accountLabel } : {}) })],
  })
  const rows = [
    named(11, 'dave-claude-pro', 'dave-claude-pro'), // 名字等于账号标识（账号不是邮箱）→ 遮
    named(12, 'team-shared', 'erin@hot-shot.com'), // 名字是普通名字，账号是邮箱 → 名字原样，账号行遮
    named(13, 'frank@gmail.com'), // 名字本身是邮箱（没记录账号标识）→ 遮
    named(14, 'openai-main'), // 普通渠道名 → 原样
  ]
  await page.route('**/admin/channels?*', (route) => route.fulfill({ json: { data: rows, total: rows.length, enabled: rows.length } }))
  await page.reload()
  const table = page.getByRole('table')
  await expect(table.getByText('da***ro', { exact: true })).toBeVisible()
  await expect(table.getByText('team-shared', { exact: true })).toBeVisible()
  await expect(table.getByText('e***n@hot-shot.com', { exact: true })).toBeVisible() // 另起一行的账号
  await expect(table.getByText('f***k@gmail.com', { exact: true })).toBeVisible()
  await expect(table.getByText('openai-main', { exact: true })).toBeVisible()
  const html = await table.innerHTML()
  for (const raw of ['dave-claude-pro', 'erin@hot-shot.com', 'frank@gmail.com']) expect(html, raw).not.toContain(raw)
})

test('渠道列表：未入池/模型/优先级/额度直达对应配置段，显式测活与余额刷新，30天消费直达日志，异常一键筛选', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  const calls: { method: string; path: string }[] = []
  await page.route('**/admin/channels/*/test', async (route) => {
    calls.push({ method: route.request().method(), path: new URL(route.request().url()).pathname })
    await route.fulfill({ json: { ok: true, latency_ms: 210 } })
  })
  await page.route('**/admin/channels/*/balance', async (route) => {
    calls.push({ method: route.request().method(), path: new URL(route.request().url()).pathname })
    await route.fulfill({ json: { probe: 'openai', currency: 'USD', balance_micro: 15_000_000, total_micro: null, used_micro: null, at: '2026-10-23T21:00:00Z' } })
  })

  // 1. 一键「仅看异常」过滤出异常渠道（Carol 与未入池的 OpenAI）
  const attention = page.locator('[data-slot="channel-attention-filter"]')
  await expect(attention).toBeVisible()
  await expect(attention).toContainText('2')
  await attention.click()
  await expect(attention).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('tbody tr')).toHaveCount(2)
  await attention.click()
  await expect(page.locator('tbody tr')).toHaveCount(5)

  // 2. 点击「未入池」直达「模型与渠道池」且渠道池段已展开
  const openai = rowOf(page, 'openai-main')
  await openai.getByRole('button', { name: '未入池', exact: true }).click()
  const drawer = page.getByRole('dialog')
  await expect(drawer.getByRole('button', { name: '转到完整配置' })).toBeVisible()
  await expect(drawer.getByRole('tablist')).toHaveCount(0)
  await expect(drawer.locator('#channel-pools')).toHaveAttribute('open', '')
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)

  // 3. 悬停模型数即时显示实际模型名，点击直达模型编辑
  const modelsBtn = openai.getByRole('button', { name: '3 个模型', exact: true })
  await modelsBtn.hover()
  await expect(page.getByRole('tooltip')).toContainText('gpt-5, gpt-5-mini, o4-mini')
  await modelsBtn.click()
  await expect(drawer.locator('#d-models')).toBeVisible()
  await expect(drawer.locator('#channel-pools')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // 4. 点击优先级直达「调度」且「调度与成本设置」已展开
  await openai.getByRole('button', { name: /优先级 5/ }).click()
  await expect(drawer.getByRole('button', { name: '转到完整配置' })).toBeVisible()
  const schedule = drawer.locator('#channel-schedule-options')
  await expect(schedule.locator('#d-priority')).toBeVisible()
  await expect(schedule.locator('#d-cost')).toBeVisible()
  await expect(schedule).toContainText('原值 5')
  await expect(drawer).toHaveAttribute('data-placement', 'center')
  await page.keyboard.press('Escape')

  // 5. 点击订阅额度区直达「调度」且「额度上限」已展开
  const bob = rowOf(page, 'bob-team')
  await bob.locator('[data-slot="quota-meter"]').first().click()
  await expect(drawer.getByRole('button', { name: '转到完整配置' })).toBeVisible()
  await expect(drawer.locator('#channel-quota-limits')).toHaveAttribute('open', '')
  await page.keyboard.press('Escape')

  // 6. 测试失败读数不触发请求，显式按钮重测；点击余额查询时间原地刷新余额
  const carol = rowOf(page, CAROL_MASKED)
  await carol.locator('[data-slot="last-probe"]').click()
  await openai.getByRole('button', { name: '20:45 查询' }).click()
  const balance = { method: 'GET', path: '/admin/channels/4/balance' }
  await expect.poll(() => calls).toEqual([balance])
  await carol.getByRole('button', { name: '测试', exact: true }).click()
  await expect.poll(() => calls).toEqual([balance, { method: 'POST', path: '/admin/channels/3/test' }])

  // 7. 近 30 天消费直链该渠道请求日志
  const aliceUsage = rowOf(page, ALICE_MASKED).locator('[data-slot="channel-usage"]')
  const usageLink = new URL((await aliceUsage.getAttribute('href'))!, page.url())
  expect(usageLink.pathname).toBe('/admin/logs')
  expect(Object.fromEntries(usageLink.searchParams)).toEqual({ channel_id: '1', hours: '720' })
})

test('渠道列表：置顶 / 取消置顶、横向卡片视图切换持久化、24 小时错误率与半小时趋势明细', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const pinnedIds = new Set<number>()
  const pinCalls: { path: string; body: Json | null }[] = []
  const slotStart = Math.floor(nowSec / 1800) * 1800 - 47 * 1800
  const makeHourly = (pattern: (i: number) => [number, number]) =>
    Array.from({ length: 48 }, (_, i) => {
      const [requests, errors] = pattern(i)
      return { ts: slotStart + i * 1800, requests, errors }
    })
  const richHealth = {
    hourly_start: slotStart,
    data: [
      { ...HEALTH.data[0], requests: 480, errors: 0, error_rate_bp: 0, hourly: makeHourly(() => [10, 0]) },
      { ...HEALTH.data[1], requests: 536, errors: 4, error_rate_bp: 75, hourly: makeHourly((i) => (i === 36 ? [50, 1] : [12, 0])) },
      { ...HEALTH.data[2], requests: 80, errors: 12, error_rate_bp: 1500, hourly: makeHourly((i) => (i < 12 ? [0, 0] : i === 40 ? [10, 6] : i === 41 ? [25, 1] : [2, 0])) },
    ],
  }

  await prepare(page)
  await page.route('**/admin/stats/channels?*', (route) => route.fulfill({ json: richHealth }))
  await page.route('**/admin/channels?*', (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    const sorted = [...CHANNELS]
      .map((c) => ({ ...c, pinned: pinnedIds.has(Number(c.id)), pinned_at: pinnedIds.has(Number(c.id)) ? NOW.toISOString() : null }))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.priority) - Number(a.priority) || Number(a.id) - Number(b.id))
    return route.fulfill({ json: { data: sorted, total: sorted.length, enabled: sorted.filter((c) => c.status === 1).length } })
  })
  await page.route('**/admin/channels/*/pin', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    const id = Number(/\/admin\/channels\/(\d+)\/pin$/.exec(path)?.[1] ?? 0)
    const body = (req.postDataJSON() ?? null) as Json | null
    pinCalls.push({ path, body })
    if (body?.pinned) pinnedIds.add(id)
    else pinnedIds.delete(id)
    await route.fulfill({ json: { ok: true, pinned: pinnedIds.has(id), pinned_at: pinnedIds.has(id) ? NOW.toISOString() : null } })
  })
  await page.reload()

  // 1. 列表视图下的 24h 趋势：不同状态按半小时分格
  const alice = rowOf(page, ALICE_MASKED)
  await expect(alice.locator('[data-slot="health-24h-bars"]')).toHaveAttribute('aria-label', /每格 30 分钟/)
  await expect(alice.locator('[data-slot="health-24h-bar"]')).toHaveCount(48)
  await expect(alice.locator('[data-slot="health-24h-bar"][data-state="ok"]')).toHaveCount(48)
  const carol = rowOf(page, CAROL_MASKED)
  await expect(carol.locator('[data-slot="health-24h-bar"][data-state="idle"]')).toHaveCount(12)
  await expect(carol.locator('[data-slot="health-24h-bar"][data-state="bad"]')).toHaveCount(1)
  await expect(carol.locator('[data-slot="health-24h-bar"][data-state="warn"]')).toHaveCount(1)
  await expect(carol.locator('[data-slot="health-24h-bar"][data-state="ok"]')).toHaveCount(34)
  const bars = carol.locator('[data-slot=health-24h-bar]')
  await expect(bars.nth(12).locator('span')).toHaveClass(/bg-success/)
  await expect(bars.nth(40).locator('span')).toHaveClass(/bg-destructive/)
  await expect(bars.nth(41).locator('span')).toHaveClass(/bg-destructive/)
  await expect(bars.first().locator('span')).not.toHaveClass(/bg-success|bg-destructive/)

  // 2. 置顶操作：点置顶按钮发 POST /pin，渠道移到列表首位并展示置顶徽章，再点取消置顶
  const spare = rowOf(page, 'spare-compat')
  await spare.getByRole('button', { name: '置顶', exact: true }).click()
  await expect.poll(() => pinCalls.length).toBe(1)
  expect(pinCalls[0]).toEqual({ path: '/admin/channels/5/pin', body: { pinned: true } })
  const firstRow = page.locator('tbody tr').first()
  await expect(firstRow).toContainText('spare-compat')
  await expect(firstRow.locator('[data-slot="channel-pinned-badge"]')).toHaveText('置顶')
  await expect(firstRow.getByRole('button', { name: '取消置顶', exact: true })).toHaveAttribute('aria-pressed', 'true')

  // 3. 切换到横向卡片视图：多列并排，保留相同的 24h 错误率与分格明细，刷新后保持卡片模式
  const viewToggle = page.locator('[data-slot="channel-view-toggle"]')
  await viewToggle.getByRole('button', { name: '卡片', exact: true }).click()
  const grid = page.locator('[data-slot="channel-card-grid"]')
  await expect(grid).toBeVisible()
  const cards = grid.locator('[data-slot="channel-card"]')
  await expect(cards).toHaveCount(5)
  const firstBox = (await cards.nth(0).boundingBox())!
  const secondBox = (await cards.nth(1).boundingBox())!
  // 1440px 下两张卡横向并排（第二张卡 x 明显在第一张卡右侧、y 对齐）
  expect(secondBox.x).toBeGreaterThan(firstBox.x + firstBox.width - 2)
  expect(Math.abs(secondBox.y - firstBox.y)).toBeLessThanOrEqual(2)
  const healthTops = await cards.locator('[data-slot=channel-health]').evaluateAll(cells => cells.slice(0, 3).map(el => el.getBoundingClientRect().top))
  expect(healthTops).toHaveLength(3)
  expect(Math.max(...healthTops) - Math.min(...healthTops)).toBeLessThanOrEqual(1)
  // 无横向溢出
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  // 悬停全部成功的时段：弹出结构化时段明细卡片
  const aliceCard = cards.filter({ hasText: ALICE_MASKED })
  await expect(aliceCard.locator('[data-slot="health-24h"]')).toHaveText(/^错误率\s*0\.0%\s*近 24h · 480 次$/)
  await expect(cards.filter({ hasText: CAROL_MASKED }).locator('[data-slot="health-24h"]')).toHaveText(/^错误率偏高\s*15\.0%\s*近 24h · 80 次$/)
  await expect(aliceCard.locator('[data-slot="health-24h-bars"]')).toHaveAttribute('aria-label', /每格 30 分钟/)
  await aliceCard.locator('[data-slot="health-24h-bar"]').nth(12).hover()
  const tip = page.getByRole('tooltip')
  await expect(tip).toContainText('全部成功')
  await expect(tip).toContainText('成功 10 · 失败 0')

  // 刷新后保留卡片视图偏好
  await page.reload()
  await expect(page.locator('[data-slot="channel-card-grid"]')).toBeVisible()
  await expect(page.locator('[data-slot="channel-view-toggle"]').getByRole('button', { name: '卡片', exact: true })).toHaveAttribute('aria-pressed', 'true')

  // 在卡片视图里取消置顶并切回列表视图
  await page.locator('[data-slot="channel-card"]').first().getByRole('button', { name: '取消置顶', exact: true }).click()
  await expect.poll(() => pinCalls.length).toBe(2)
  expect(pinCalls[1]).toEqual({ path: '/admin/channels/5/pin', body: { pinned: false } })
  await page.locator('[data-slot="channel-view-toggle"]').getByRole('button', { name: '列表', exact: true }).click()
  await expect(page.locator('tbody tr')).toHaveCount(5)
})

test('渠道页：/api/me 晚于首帧挂载到达时不会触发 Hook 顺序异常', async ({ page }) => {
  const errors: Error[] = []
  page.on('pageerror', (err) => errors.push(err))
  await installChannelMocks(page)
  let releaseMe!: () => void
  const mePending = new Promise<void>((resolve) => { releaseMe = resolve })
  await page.route('**/api/me', async (route) => {
    await mePending
    return route.fulfill({
      json: { user_id: 1, key_id: 1, group: 'default', balance_micro: 10_000_000, role: 100, permissions: ['*'] },
    })
  })
  await page.goto('/admin/channels')
  const alice = rowOf(page, ALICE_MASKED)
  try {
    // /api/me 尚未返回时页面已首帧挂载（can('billing.read') 为 false，不发统计请求）
    await expect(page.locator('#main-content').getByRole('heading', { name: '渠道' })).toBeVisible()
    await expect(alice).toBeVisible()
  } finally {
    releaseMe()
  }
  // /api/me 返回后权限从 false 切到 true，页面平滑补齐统计，不进路由错误兜底
  await expect(alice.locator('[data-slot=channel-spend]')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(errors).toEqual([])
})