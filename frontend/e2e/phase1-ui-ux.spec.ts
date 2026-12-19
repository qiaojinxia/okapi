import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const providerMetadata = {
  data: [
    { id: 'openai', default_base: 'https://api.openai.com/v1', account: { quota: false, refresh: false, subscription: null } },
  ],
}

const INDEX_HTML = fileURLToPath(new URL('../dist/index.html', import.meta.url))

function installAuth(page: Page) {
  return page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'phase1-ui-ux-e2e-key')
    localStorage.setItem('okapi.lang', 'zh-CN')
  })
}

test('Phase 1: settings.read 只读管理员访问全部设置页签不触发单键接口 403 且禁用写入', async ({ page }) => {
  const singleKeyCalls: string[] = []
  await installAuth(page)
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 2,
          username: 'auditor',
          key_id: 2,
          role: 10,
          group: 'default',
          permissions: ['settings.read'],
          balance_micro: 0,
          balance_expires_at: null,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
        },
      })
    }
    if (path === '/api/notice') return route.fulfill({ json: { notice: null } })
    if (path === '/admin/settings' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          data: [
            { key: 'registration_policy', value: { mode: 'open', email_domain_mode: 'any', email_domains: [], new_user_credit_micro: 0, invitee_credit_micro: 0, inviter_credit_micro: 0 } },
            { key: 'checkin_policy', value: { enabled: true, min_reward_micro: 500_000, max_reward_micro: 2_000_000, streak_bonus_micro: 100_000, max_streak_days: 7 } },
            { key: 'site_notices', value: [] },
            { key: 'notify_channels', value: [] },
            { key: 'smtp', value: null },
            { key: 'record_ip_log', value: true },
            { key: 'conversation_archive', value: { enabled: false, retention_days: 30, allow_user_view: false, cleanup_interval_hours: 6, max_body_kb: 256 } },
            { key: 'content_filter_policy', value: { enabled: false, action: 'block', normalize: true, exempt_admins: true, exempt_groups: [], words: [], regex_rules: [] } },
            { key: 'reporting_timezone', value: 'Asia/Shanghai' },
            { key: 'money_decimal_places', value: 2 },
            { key: 'mcp_write_enabled', value: false },
          ],
        },
      })
    }
    if (path.startsWith('/admin/settings/')) {
      singleKeyCalls.push(path)
      return route.fulfill({ status: 403, json: { error: { code: 'forbidden' } } })
    }
    if (path === '/admin/conversations/stats') {
      return route.fulfill({ json: { enabled: false, clickhouse_enabled: false, ch_count: 0, pg_count: 0, oldest_at: null } })
    }
    return route.fulfill({ json: { data: [] } })
  })

  await page.goto('/admin/settings')
  await expect(page.getByText('当前账号仅拥有只读权限，不可修改此项配置。')).toBeVisible()

  for (const tab of ['notice', 'notify', 'smtp', 'privacy', 'compliance', 'timezone', 'display']) {
    await page.goto(`/admin/settings?tab=${tab}`)
    await expect(page.getByText('当前账号仅拥有只读权限，不可修改此项配置。')).toBeVisible()
    await expect(page.getByText('没有权限')).toHaveCount(0)
  }

  expect(singleKeyCalls).toEqual([])
})

test('Phase 1: ChannelDrawer 切签不丢调度池草稿、提示区块内未保存并拦截 Esc 误关；批量调度文案无原始 key', async ({ page }) => {
  await installAuth(page)
  const channel = {
    id: 42,
    name: 'openai-main',
    provider: 'openai',
    api_base: 'https://api.openai.com/v1',
    models: ['gpt-5'],
    model_mapping: {},
    status: 1,
    priority: 1,
    cost_milli: 1000,
    key_count: 1,
    keys: [{ id: 1, key_prefix: 'sk-test', weight: 1, status: 1, max_concurrency: null }],
    pools: ['default'],
    pool_members: [{ pool_code: 'default', priority_override: null, weight_override: null }],
    egress: { mode: 'inherit' },
    last_test: null,
    last_balance: null,
    settings: {},
  }
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 1,
          username: 'admin',
          key_id: 1,
          role: 100,
          group: 'default',
          permissions: ['*'],
          balance_micro: 50_000_000,
          balance_expires_at: null,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
        },
      })
    }
    if (path === '/api/notice') return route.fulfill({ json: { notice: null } })
    if (path === '/admin/channels') return route.fulfill({ json: { data: [channel], total: 1, enabled: 1 } })
    if (path === '/admin/channels/providers') return route.fulfill({ json: providerMetadata })
    if (path === '/admin/pools') {
      return route.fulfill({
        json: {
          data: [
            { pool_code: 'default', description: null, routing_strategy: 'priority_weighted', builtin: true, channel_count: 1, group_count: 1, key_count: 0 },
            { pool_code: 'premium', description: null, routing_strategy: 'priority_weighted', builtin: false, channel_count: 0, group_count: 0, key_count: 0 },
          ],
          total: 2,
        },
      })
    }
    if (path === '/admin/models') return route.fulfill({ json: { data: [], total: 0, unpriced: 0, base_price_per_1m_micro: 2_000_000 } })
    if (path.startsWith('/admin/settings/')) return route.fulfill({ json: { value: null } })
    return route.fulfill({ json: { data: [], total: 0 } })
  })

  await page.goto('/admin/channels')
  await page.getByRole('button', { name: 'openai-main' }).first().click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '模型与调度池', exact: true }).click()
  const poolsSection = drawer.locator('#channel-pools')
  await poolsSection.locator('summary').click()
  await drawer.getByRole('checkbox', { name: 'premium', exact: true }).check()
  await expect(drawer.locator('footer')).toContainText('调度池尚未保存')
  await expect(drawer.locator('footer').getByRole('button', { name: '去保存' })).toBeVisible()

  await drawer.getByRole('tab', { name: '接入信息', exact: true }).click()
  await drawer.getByRole('tab', { name: '模型与调度池', exact: true }).click()
  await expect(drawer.getByRole('checkbox', { name: 'premium', exact: true })).toBeChecked()

  await page.keyboard.press('Escape')
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('有未保存的更改')
  await expect(confirm.getByRole('button', { name: '取消', exact: true })).toBeFocused()
  await confirm.getByRole('button', { name: '放弃修改', exact: true }).click()
  await expect(drawer).toHaveCount(0)

  await page.getByRole('checkbox').nth(1).check()
  await page.getByRole('button', { name: '批量配置' }).click()
  const batch = page.getByRole('dialog')
  await batch.getByRole('tab', { name: '优先级与成本', exact: true }).click()
  await expect(batch).toContainText('相对成本')
  await expect(batch).not.toContainText('admin:priorityHint')
  await expect(batch).not.toContainText('admin:channelCost')
})

test('Phase 1: PageHeader 操作区不撑高分段选择器（36px 对齐）；钱包买套餐弹窗使用常规主色而非红色高危', async ({ page }) => {
  await installAuth(page)
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 1,
          username: 'admin',
          key_id: 1,
          role: 100,
          group: 'default',
          permissions: ['*'],
          balance_micro: 50_000_000,
          balance_expires_at: null,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
        },
      })
    }
    if (path === '/api/notice') return route.fulfill({ json: { notice: null } })
    if (path === '/api/me/checkin') return route.fulfill({ json: { enabled: false, checked_in_today: false, streak_days: 0 } })
    if (path === '/admin/stats/revenue') return route.fulfill({ json: { data: [], total_micro: 0, total_requests: 0 } })
    if (path === '/api/plans') {
      return route.fulfill({
        json: {
          data: [
            {
              plan_code: 'pro-5h',
              display_name: 'Pro 套餐',
              description: '5 小时滚动',
              group_code: 'pro',
              price_micro: 10_000_000,
              duration_days: 30,
              period: 4,
              window_hours: 5,
              quota_micro: 20_000_000,
              weekly_quota_micro: 100_000_000,
              purchasable: true,
            },
          ],
        },
      })
    }
    if (path === '/api/me/subscription') return route.fulfill({ json: { subscription: null, history: [] } })
    return route.fulfill({ json: { data: [], total: 0 } })
  })

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/admin/revenue')
  const seg = page.locator('[data-slot="page-header-actions"] [role="group"]').first()
  await expect(seg).toBeVisible()
  const box = await seg.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.height).toBeLessThanOrEqual(38)

  await page.goto('/portal/plans')
  await page.getByRole('button', { name: '订阅', exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  const confirmBtn = dialog.locator('[data-confirm]')
  await expect(confirmBtn).toBeFocused()
  await expect(confirmBtn).not.toHaveClass(/bg-destructive/)
})
