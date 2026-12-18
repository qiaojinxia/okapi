import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const INDEX_HTML = fileURLToPath(new URL('../dist/index.html', import.meta.url))

function installAuth(page: Page) {
  return page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'phase2-ui-ux-e2e-key')
    localStorage.setItem('okapi.lang', 'zh-CN')
    localStorage.setItem('okapi.theme', 'light')
  })
}

test('Phase 2: URL 页签持久化、账本 request_id 深链与充值缺口金额预填', async ({ page }) => {
  await installAuth(page)
  await page.route('**/*', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 1,
          username: 'root',
          key_id: 1,
          role: 100,
          group: 'default',
          permissions: ['*'],
          balance_micro: 5_000_000,
          balance_expires_at: null,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
          has_web_session: true,
        },
      })
    }
    if (path === '/api/notice') return route.fulfill({ json: { notice: null } })
    if (path === '/api/me/ledger') {
      return route.fulfill({
        json: {
          next_before: null,
          data: [
            {
              event_id: 101,
              event_type: 'refund',
              delta_micro: 150_000,
              balance_after_micro: 5_000_000,
              pool: 0,
              source: 'system',
              tags: [],
              request_id: '11111111-2222-3333-4444-555555555555',
              created_at: '2026-12-07T08:00:00Z',
            },
          ],
        },
      })
    }
    if (path === '/api/me/topup/orders') {
      return route.fulfill({ json: { data: [], total: 0 } })
    }
    if (path === '/api/me/topup/config') {
      return route.fulfill({
        json: {
          enabled: true,
          providers: [{ id: 'epay', name: '易支付' }],
          min_amount_micro: 1_000_000,
          max_amount_micro: 500_000_000,
          presets_micro: [10_000_000, 50_000_000],
          currency: 'USD',
        },
      })
    }
    if (path === '/api/me/checkin/status') {
      return route.fulfill({ json: { enabled: false, checked_in_today: false, streak_days: 0 } })
    }
    if (path === '/api/me/logs/stat') {
      return route.fulfill({
        json: {
          requests: 0,
          settled_requests: 0,
          failed_requests: 0,
          refunded_requests: 0,
          amount_micro: 0,
          refunded_micro: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          reasoning_tokens: 0,
          audio_input_tokens: 0,
          audio_output_tokens: 0,
          image_input_tokens: 0,
          image_output_tokens: 0,
          cache_read_reported: 0,
          cache_creation_reported: 0,
          reasoning_reported: 0,
          audio_input_reported: 0,
          audio_output_reported: 0,
          image_input_reported: 0,
          image_output_reported: 0,
          ttft_ms_avg: null,
          ttft_samples: 0,
          duration_ms_avg: null,
          duration_samples: 0,
        },
      })
    }
    if (path === '/admin/monitor/health') {
      return route.fulfill({
        json: {
          status: 'ok',
          version: '0.1.0',
          uptime_sec: 100,
          components: [],
        },
      })
    }
    if (path === '/admin/monitor/metrics') {
      return route.fulfill({
        json: {
          collected_at: '2026-12-07T08:00:00Z',
          source: 'shared',
          node_count: 1,
          prometheus_path: '/metrics',
          summary: {
            gateway_rps: 1.2,
            console_rps: 0.4,
            gateway_in_flight: 0,
            console_in_flight: 1,
            gateway_requests_total: 100,
            gateway_5xx_total: 0,
            gateway_5xx_rate: 0,
            auth_cache_hits: 90,
            auth_cache_misses: 10,
            auth_cache_hit_ratio: 90,
            upstream_failovers: 0,
            failovers_per_min: 0,
            settle_backlog: 0,
            settle_in_flight: 0,
            settle_shedding: false,
            settle_batches_ok: 10,
            settle_batches_fallback: 0,
            settle_batch_size: { count: 10, avg: 5, p50: 5, p95: 8, p99: 10 },
            settle_batch_duration_ms: { count: 10, avg: 4, p50: 4, p95: 7, p99: 9 },
            pool_quality_events_total: 0,
            routing_invalidations_local: 0,
            routing_invalidations_broadcast: 0,
            gateway_latency_ms: { count: 100, avg: 50, p50: 40, p95: 90, p99: 120 },
            upstream_ttft_ms: { count: 100, avg: 200, p50: 180, p95: 350, p99: 500 },
            recent_gw_p95_ms: 80,
            recent_ttft_p95_ms: 300,
          },
          providers: [],
          routes: [],
          pool_quality_events: [],
          worker_jobs: [],
          nodes: [],
        },
      })
    }
    if (path === '/admin/ops/outbox') {
      return route.fulfill({ json: { pending: 0, dead_letter: 0, dead: [] } })
    }
    return route.fulfill({ json: { data: [], total: 0 } })
  })

  // 1. /admin/ops?tab=dlq URL 状态直达与切签同步
  await page.goto('/admin/ops?tab=dlq')
  await expect(page.getByRole('tab', { name: '死信队列' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('tab', { name: '三方对账' }).click()
  await expect(page).toHaveURL(/\/admin\/ops\?tab=reconciliation$/)
  await page.reload()
  await expect(page.getByRole('tab', { name: '三方对账' })).toHaveAttribute('aria-selected', 'true')

  // 2. /admin/monitor?tab=metrics 直达
  await page.goto('/admin/monitor?tab=metrics')
  await expect(page.getByRole('tab', { name: '运行时指标' })).toHaveAttribute('aria-selected', 'true')

  // 3. /portal/ledger?tab=orders 与 request_id 跳转 /portal/logs?request_id=...
  await page.goto('/portal/ledger?tab=orders')
  await expect(page.getByRole('tab', { name: '充值订单' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('tab', { name: '余额变动' }).click()
  await expect(page).toHaveURL(/\/portal\/ledger$/)
  const reqLink = page.getByRole('link', { name: '11111111…' })
  await expect(reqLink).toHaveAttribute('href', /\/portal\/logs\?.*request_id=11111111-2222-3333-4444-555555555555/)
  await reqLink.click()
  await expect(page).toHaveURL(/\/portal\/logs\?.*request_id=11111111-2222-3333-4444-555555555555/)

  // 4. /portal/topup?amount=15.5 预填金额
  await page.goto('/portal/topup?amount=15.5')
  await expect(page.locator('#usd')).toHaveValue('15.5')
})

test('Phase 2: 管理台冷启动引导卡、定价规则原地发布闭环与 SearchInput 清空即查', async ({ page }) => {
  await installAuth(page)
  const publishCalls: string[] = []
  const userQueries: string[] = []
  let ruleEnabled = true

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
          username: 'root',
          key_id: 1,
          role: 100,
          group: 'default',
          permissions: ['*'],
          balance_micro: 0,
          balance_expires_at: null,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
          has_web_session: true,
        },
      })
    }
    if (path === '/api/notice') return route.fulfill({ json: { notice: null } })
    if (path === '/admin/diagnose') {
      return route.fulfill({
        json: { postgres: true, redis: true, clickhouse: true, nats_connected: true, outbox_pending: 0, dlq_depth: 0, cooling_keys: 0, pricebook_epoch: 1 },
      })
    }
    if (path === '/admin/reconciliation') {
      return route.fulfill({ json: { drift_count: 0, drifts: [] } })
    }
    if (path === '/admin/stats/overview') {
      const z = { requests: 0, tokens: 0, amount_micro: 0, errors: 0, error_rate_bp: 0, active_users: 0 }
      return route.fulfill({
        json: {
          days: 7,
          calendar: { start_date: '2026-12-01', end_date: '2026-12-07', today: '2026-12-07', timezone: 'UTC', generated_at: '2026-12-07 08:00:00' },
          today: z,
          yesterday: z,
          window: z,
        },
      })
    }
    if (path === '/admin/stats/trend') {
      return route.fulfill({
        json: {
          days: 7,
          granularity: 'day',
          window: { start_date: '2026-12-01', end_date: '2026-12-07', today: '2026-12-07', timezone: 'UTC', start_at: '2026-12-01 00:00:00', end_at: '2026-12-07 23:59:59' },
          data: [],
          total: { requests: 0, errors: 0, avg_output_tps_milli: 0, cost_known_requests: 0, cost_coverage_bp: 0, known_cost_micro: 0, known_margin_micro: 0, avg_latency_ms: 0, avg_ttft_ms: 0, ttft_samples: 0, prompt_tokens: 0, cached_tokens: 0, cache_read_known_requests: 0, cache_write_known_requests: 0, cache_write_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, cache_hit_bp: 0 },
        },
      })
    }
    if (path === '/admin/stats/breakdown') {
      return route.fulfill({ json: { days: 7, total_amount_micro: 0, total_requests: 0, data: [] } })
    }
    if (path === '/admin/stats/realtime') {
      return route.fulfill({ json: { window_secs: 60, qps_milli: 0, requests: 0, errors: 0, error_rate_bp: 0, tokens: 0, amount_micro: 0, series: [] } })
    }
    if (path === '/admin/stats/inventory') {
      return route.fulfill({
        json: {
          users: { total: 1, active: 1, new_today: 0, new_7d: 1 },
          api_keys: { total: 1, active: 1, used_7d: 0 },
          channels: { total: 0, healthy: 0, no_key: 0, auto_disabled: 0 },
          models: { total: 0, priced: 0, served: 0 },
        },
      })
    }
    if (path === '/admin/pricing/rules' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          total: 1,
          data: [
            {
              rule_code: 'weekend-promo',
              rule_type: 'discount',
              scope: {},
              params: { multiplier: '0.8' },
              priority: 10,
              enabled: ruleEnabled,
              valid_from: null,
              valid_to: null,
            },
          ],
        },
      })
    }
    if (path === '/admin/pricing/rules/weekend-promo/toggle' && req.method() === 'POST') {
      ruleEnabled = !ruleEnabled
      return route.fulfill({ json: { ok: true } })
    }
    if (path === '/admin/pricing/publish' && req.method() === 'POST') {
      publishCalls.push(path)
      return route.fulfill({ json: { epoch: 42 } })
    }
    if (path === '/admin/users' && req.method() === 'GET') {
      userQueries.push(url.search)
      return route.fulfill({
        json: {
          total: 1,
          data: [
            {
              id: 1,
              username: 'alice',
              email: 'alice@example.com',
              role: 1,
              status: 1,
              balance_micro: 1_000_000,
              admin_role_id: null,
              price_multiplier: '1',
            },
          ],
        },
      })
    }
    if (path === '/admin/usage/entities') {
      return route.fulfill({ json: { data: [] } })
    }
    return route.fulfill({ json: { data: [], total: 0 } })
  })

  // 1. 冷启动引导卡出现（channels=0, priced=0）
  await page.goto('/admin')
  const onboarding = page.locator('[data-slot="admin-onboarding"]')
  await expect(onboarding).toBeVisible()
  await expect(onboarding).toContainText('开始配置你的 AI 网关')
  await expect(onboarding.getByRole('link', { name: /新建渠道/ })).toHaveAttribute('href', '/admin/channels?tab=create')

  // 2. 定价规则变更后弹出原地发布条，确认后才发布。
  await page.goto('/admin/rules')
  await page.getByRole('button', { name: '停用' }).first().click()
  const publishAlert = page.getByRole('status').filter({ hasText: '计费规则已改动' })
  await expect(publishAlert).toBeVisible()
  await publishAlert.getByRole('button', { name: '立即发布定价' }).click()
  const check = page.getByRole('alertdialog')
  await expect(check).toBeVisible()
  expect(publishCalls).toEqual([])
  await check.getByRole('button', { name: '取消' }).click()
  await expect(publishAlert).toBeVisible()
  await publishAlert.getByRole('button', { name: '立即发布定价' }).click()
  await check.getByRole('button', { name: '立即发布定价' }).click()
  await expect.poll(() => publishCalls).toEqual(['/admin/pricing/publish'])
  await expect(publishAlert).toHaveCount(0)

  // 3. SearchInput 点清空按钮立即清除 URL q 并重新查询
  await page.goto('/admin/users?q=alice')
  await expect(page.locator('#u-search')).toHaveValue('alice')
  await expect.poll(() => userQueries.some((s) => s.includes('q=alice'))).toBe(true)
  await page.getByRole('button', { name: '清空', exact: true }).click()
  await expect(page).toHaveURL(/\/admin\/users$/)
  await expect.poll(() => userQueries.at(-1)).not.toContain('q=alice')
})

test('Phase 2: 门户模型广场留壳、顶栏余额/套餐余量快捷入口、套餐说明常驻与缺口充值联动', async ({ page }) => {
  await installAuth(page)
  await page.route('**/*', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 7,
          username: 'demo',
          key_id: 1,
          role: 1,
          group: 'pro',
          permissions: [],
          balance_micro: 5_000_000,
          balance_expires_at: null,
          subscription_remaining_micro: 12_500_000,
          subscription_until_unix: 1_900_000_000,
          has_web_session: true,
        },
      })
    }
    if (path === '/api/notice') return route.fulfill({ json: { notice: null } })
    if (path === '/api/pricing/summary') {
      return route.fulfill({
        json: {
          epoch: 1,
          base_price_per_1m_micro: 2_000_000,
          total_models: 1,
          available_models: 1,
          vendors: [{ vendor: 'openai', count: 1 }],
          groups: [{ code: 'pro', ratio: '1.0', description: 'Pro tier', self_select: true }],
        },
      })
    }
    if (path === '/api/pricing') {
      return route.fulfill({
        json: {
          epoch: 1,
          base_price_per_1m_micro: 2_000_000,
          total: 1,
          models: [
            {
              model_name: 'gpt-5',
              vendor: 'openai',
              billing_type: 'ratio',
              input_ratio: '1',
              output_ratio: '4',
              per_call_micro: 0,
              available: true,
              groups: ['pro'],
              tags: [],
              aliases: [],
            },
          ],
          groups: [{ code: 'pro', ratio: '1.0', description: 'Pro tier', self_select: true }],
        },
      })
    }
    if (path === '/api/me/subscription') {
      return route.fulfill({ json: { subscription: null, history: [] } })
    }
    if (path === '/api/plans') {
      return route.fulfill({
        json: {
          data: [
            {
              plan_code: 'starter',
              display_name: '入门套餐',
              description: '轻度使用',
              group_code: 'pro',
              period: 3,
              quota_micro: 20_000_000,
              duration_days: 30,
              price_micro: 10_000_000,
              purchasable: true,
              window_hours: null,
              weekly_quota_micro: null,
            },
            {
              plan_code: 'pro-max',
              display_name: '专业套餐',
              description: '高频开发',
              group_code: 'pro',
              period: 3,
              quota_micro: 100_000_000,
              duration_days: 30,
              price_micro: 30_000_000,
              purchasable: true,
              window_hours: null,
              weekly_quota_micro: 50_000_000,
            },
          ],
        },
      })
    }
    return route.fulfill({ json: { data: [], total: 0 } })
  })

  // 1. /portal/models 保留门户侧栏与顶栏余额/套餐余量/分组快捷入口
  await page.goto('/portal/models')
  await expect(page.getByRole('navigation', { name: '功能导航' })).toBeVisible()
  const header = page.locator('header').first()
  await expect(header.getByRole('link', { name: /余额/ })).toHaveAttribute('href', '/portal/topup')
  await expect(header.getByRole('link', { name: /套餐/ })).toHaveAttribute('href', '/portal/plans')
  await expect(header.getByRole('link', { name: 'pro', exact: true })).toHaveAttribute('href', /\/portal\/models\?.*group=pro/)

  // 2. /portal/plans 即使有 2 个套餐仍常驻「订阅规则说明」卡，分组徽章可跳模型广场，余额不足带缺口金额跳充值
  await page.goto('/portal/plans')
  await expect(page.getByText('额度', { exact: true }).first().locator('..')).toContainText('$20.00 / 月')
  await expect(page.getByText('售价', { exact: true }).first().locator('..')).toContainText('$10.00')
  const guide = page.locator('summary').filter({ hasText: '订阅规则说明' })
  await expect(guide).toBeVisible()
  await expect(page.getByText('优先扣减周期额度')).toBeHidden()
  const chevron = () => guide.evaluate(el => getComputedStyle(el, '::before').rotate)
  expect(await chevron()).toBe('none')
  await guide.press('Enter')
  await expect(page.getByText('优先扣减周期额度')).toBeVisible()
  await expect.poll(chevron).toBe('90deg')
  await guide.press('Space')
  await expect(page.getByText('优先扣减周期额度')).toBeHidden()
  await expect.poll(chevron).toBe('none')
  await expect(guide).toBeFocused()
  await expect(guide).toHaveCSS('outline-style', 'solid')
  await expect(page.getByRole('link', { name: /含分组 pro/ }).first()).toHaveAttribute('href', /\/portal\/models\?.*group=pro/)
  await expect(page.getByRole('link', { name: /前往充值/ }).first()).toHaveAttribute('href', '/portal/topup?amount=5')
})

test('Phase 2: 门户密钥无会话前置提示、服务端搜索过滤与接入指南跳转演练场', async ({ page }) => {
  await installAuth(page)
  let hasWebSession = false
  await page.route('**/*', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 9,
          username: 'newbie',
          key_id: 1,
          role: 1,
          group: 'default',
          permissions: [],
          balance_micro: 0,
          balance_expires_at: null,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
          has_web_session: hasWebSession,
        },
      })
    }
    if (path === '/api/notice') return route.fulfill({ json: { notice: null } })
    if (path === '/api/pricing') {
      return route.fulfill({
        json: {
          groups: [{ code: 'default', name: null, ratio: '1' }],
          models: [
            {
              model: 'gpt-5',
              display_name: 'GPT-5',
              vendor: 'OpenAI',
              mode: 'ratio',
              model_ratio: '1',
              completion_ratio: '4',
              cache_ratio: '0.1',
              cache_write_ratio: null,
              audio_ratio: null,
              audio_completion_ratio: null,
              image_ratio: null,
              per_call_price_micro: null,
              groups: ['default'],
            },
          ],
        },
      })
    }
    if (path === '/api/me/groups') return route.fulfill({ json: { current: 'default', data: [] } })
    if (path === '/api/me/keys') {
      const data = [
        { id: 1, name: 'cursor-dev', key_prefix: 'sk-cur1', status: 1, used_micro: 0, amount_micro: 0, requests: 0, rpm_limit: null, created_at: '2026-12-01T00:00:00Z', last_used_at: null, group_override: 'vip', ip_allowlist: null, usage_trend: null },
        { id: 2, name: 'prod-bot', key_prefix: 'sk-prd2', status: 1, used_micro: 0, amount_micro: 0, requests: 0, rpm_limit: null, created_at: '2026-12-01T00:00:00Z', last_used_at: null, group_override: null, ip_allowlist: null, usage_trend: null },
      ].filter(k => k.name.includes(new URL(req.url()).searchParams.get('q') ?? ''))
      return route.fulfill({ json: { data, total: data.length } })
    }
    if (path === '/api/me/stats/overview') {
      return route.fulfill({
        json: {
          window_days: 7,
          requests: 0,
          amount_micro: 0,
          input_tokens: 0,
          output_tokens: 0,
          series: [],
          top_models: [],
        },
      })
    }
    if (path === '/api/me/checkin/status') {
      return route.fulfill({ json: { enabled: false, checked_in_today: false, streak_days: 0 } })
    }
    return route.fulfill({ json: { data: [], total: 0 } })
  })

  // 1. has_web_session === false 前置提醒并禁用新建密钥
  await page.goto('/portal/keys')
  await expect(page.getByRole('status').filter({ hasText: '新建密钥需邮箱密码登录' })).toBeVisible()
  await expect(page.getByRole('button', { name: '新建密钥' })).toBeDisabled()

  // 2. 服务端搜索过滤密钥列表
  const search = page.getByPlaceholder('搜索密钥名称、前缀或分组')
  await search.fill('cursor')
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await expect(page.locator('tbody')).toContainText('cursor-dev')
  await page.getByRole('button', { name: '清空', exact: true }).click()
  await expect(page.locator('tbody tr')).toHaveCount(2)

  // 3. 总览页余额为 0 显示充值/套餐快捷入口；接入指南抽屉第 2 步指向 /portal/models，第 4 步含演练场入口
  hasWebSession = true
  await page.goto('/portal')
  await expect(page.getByRole('link', { name: '去充值 / 买套餐' })).toHaveAttribute('href', '/portal/topup')
  await page.getByRole('button', { name: '打开接入指南' }).click()
  const drawer = page.getByRole('dialog', { name: '快速开始' })
  await expect(drawer.getByRole('link', { name: /打开模型广场/ })).toHaveAttribute('href', /\/portal\/models/)
  await expect(drawer.getByRole('link', { name: '前往试用台测试' })).toHaveAttribute('href', '/portal/playground')
})
