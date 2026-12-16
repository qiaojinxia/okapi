import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

// 运维监控（IMPLEMENTATION §11.43）：实时概况、趋势、告警日志三个页签。接口全部打桩。
// 设 MONITOR_SHOTS=<目录> 时顺手截图（亮 / 暗 / 窄屏），供人工看布局。

type Json = Record<string, unknown>
const GB = 1024 ** 3

const overview = {
  collected_at: new Date().toISOString(),
  node: 'okapi-all-1',
  host: {
    cpus: 4, load: [1.2, 0.9, 0.7],
    memory: { total_bytes: 8 * GB, available_bytes: 1.5 * GB, swap_total_bytes: 2 * GB, swap_free_bytes: 1.8 * GB },
    disk: { total_bytes: 80 * GB, free_bytes: 6 * GB },
    uptime_secs: 3 * 86400 + 4 * 3600,
    process: { rss_bytes: 210 * 1024 ** 2, threads: 18, open_fds: 64 },
  },
  rates: { cpu_percent: 37.5, net_rx_bps: 1.2 * 1024 ** 2, net_tx_bps: 380 * 1024 },
  postgres: {
    ok: true, version: '16.4', uptime_secs: 86400, connections: 42, active: 3, idle_in_transaction: 1,
    max_connections: 100, longest_query_secs: 0.8, database_bytes: 1.4 * GB, cache_hit_ratio: 0.9987, deadlocks: 0,
    pool: { size: 12, idle: 9, max: 20 },
    tables: [{ name: 'usage_logs', bytes: 900 * 1024 ** 2, rows: 3_200_000 }, { name: 'billing_events', bytes: 210 * 1024 ** 2, rows: 820_000 }],
  },
  redis: {
    ok: true, version: '7.2.4', uptime_secs: 86400, clients: 37, used_memory: 380 * 1024 ** 2, used_memory_rss: 420 * 1024 ** 2,
    maxmemory: 512 * 1024 ** 2, fragmentation_ratio: 1.1, ops_per_sec: 812, hit_ratio: 0.94, evicted_keys: 0, keys: 18_233,
    rdb_last_bgsave_status: 'ok',
  },
  clickhouse: { ok: false, error: 'timeout' },
  nats: { ok: false, configured: false },
}

const now = Math.floor(Date.now() / 1000)
const samples = Array.from({ length: 30 }, (_, i) => ({
  t: now - (29 - i) * 60, node: 'okapi-all-1', cpu: 20 + (i % 7) * 5, load1: 1, mem_used: 6 * GB, mem_total: 8 * GB,
  disk_used: 74 * GB, disk_total: 80 * GB, net_rx: 1_000_000 + i * 10_000, net_tx: 300_000, pg_conns: 40 + (i % 3),
  pg_active: 2, redis_mem: 380 * 1024 ** 2, redis_clients: 37, redis_ops: 800, ch_mem: 1.1 * GB, ch_queries: 1,
  gw_rps: 14.2 + (i % 5), gw_5xx_rate: 0.4, gw_p95_ms: 185 + i * 2, ttft_p95_ms: 420 + i * 3,
  failovers_pm: i % 3, settle_backlog: 4 + (i % 4),
}))

const metricsResp = {
  collected_at: new Date().toISOString(),
  source: 'shared',
  node_count: 2,
  prometheus_path: '/metrics',
  summary: {
    gateway_rps: 18.4,
    console_rps: 1.2,
    gateway_in_flight: 11,
    console_in_flight: 2,
    gateway_requests_total: 42_500,
    gateway_5xx_total: 120,
    gateway_5xx_rate: 0.28,
    auth_cache_hits: 39_800,
    auth_cache_misses: 2_700,
    auth_cache_hit_ratio: 93.65,
    upstream_failovers: 37,
    failovers_per_min: 1.4,
    settle_backlog: 6,
    settle_in_flight: 2,
    settle_shedding: false,
    settle_batches_ok: 1_920,
    settle_batches_fallback: 3,
    settle_batch_size: { count: 1_923, avg: 12.4, p50: 10, p95: 32, p99: 48 },
    settle_batch_duration_ms: { count: 1_923, avg: 9.2, p50: 7.5, p95: 22.4, p99: 45 },
    pool_quality_events_total: 8,
    routing_invalidations_local: 14,
    routing_invalidations_broadcast: 22,
    gateway_latency_ms: { count: 42_500, avg: 95.3, p50: 72.1, p95: 245.8, p99: 680.2 },
    upstream_ttft_ms: { count: 38_000, avg: 312.5, p50: 260.0, p95: 620.4, p99: 1420.0 },
    recent_gw_p95_ms: 210.5,
    recent_ttft_p95_ms: 540.0,
  },
  providers: [
    {
      provider: 'anthropic',
      total: 24_000,
      ok: 23_760,
      errors: 240,
      success_ratio: 99.0,
      outcomes: { ok: 23_760, http_429: 180, http_5xx: 60 },
      ttft_ms: { count: 23_760, avg: 340, p50: 280, p95: 650, p99: 1480 },
    },
  ],
  routes: [
    {
      role: 'gateway',
      route: '/v1/chat/completions',
      total: 35_000,
      s2xx: 34_400,
      s4xx: 500,
      s5xx: 100,
      latency_ms: { count: 35_000, avg: 102.4, p50: 78.2, p95: 256.0, p99: 710.5 },
    },
  ],
  pool_quality_events: [
    { pool: 'default', action: 'demote_error_rate', count: 6 },
    { pool: 'default', action: 'eject_error_rate', count: 2 },
  ],
  worker_jobs: [
    { job: 'reconcile', total: 120, outcomes: { ran: 118, skipped: 2 } },
  ],
  nodes: [
    {
      node: 'okapi-gw-1',
      role: 'gateway',
      ts: now,
      gateway_rps: 18.4,
      console_rps: 0,
      in_flight: 11,
      runtime: {
        pg_pool_size: 16,
        pg_pool_idle: 11,
        pg_pool_active: 5,
        pricebook_epoch: 19,
        settle_backlog: 6,
        settle_in_flight: 2,
        settle_shedding: false,
        caches: { models: 48, candidates: 92, channel_cost: 12, channel_control: 8, pool_policies: 5, settings: 24 },
      },
    },
  ],
}

const rawPrometheusText = [
  '# HELP okapi_http_in_flight Current in-flight HTTP requests.',
  '# TYPE okapi_http_in_flight gauge',
  'okapi_http_in_flight{role="gateway"} 11',
  'okapi_upstream_failovers_total 37',
].join('\n')

const logs = {
  source: 'shared', total: 2, errors: 1,
  data: [
    { ts: new Date().toISOString(), level: 'ERROR', target: 'okapi::worker::chsink', message: 'clickhouse insert failed error=timeout', node: 'okapi-all-1', role: 'all' },
    { ts: new Date().toISOString(), level: 'WARN', target: 'okapi::gateway::key_health', message: 'upstream 429 channel=7', node: 'okapi-all-1', role: 'all' },
  ],
}

async function prepare(page: Page, seen: string[]) {
  await page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'monitor-ui-fixture')
    localStorage.setItem('okapi.lang', 'zh-CN')
  })
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.isNavigationRequest()) return route.fulfill({
      path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html',
    })
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()
    expect(request.method(), `unmocked write: ${url.pathname}`).toBe('GET')
    seen.push(url.pathname + url.search)
    if (url.pathname === '/admin/monitor/metrics/raw') {
      return route.fulfill({ contentType: 'text/plain; version=0.0.4; charset=utf-8', body: rawPrometheusText })
    }
    const json: Json = url.pathname === '/api/me'
      ? { user_id: 1, key_id: 1, group: 'default', balance_micro: 10_000_000, role: 100, permissions: ['*'] }
      : url.pathname === '/api/notice' ? { notice: null }
        : url.pathname === '/admin/monitor/overview' ? overview
          : url.pathname === '/admin/monitor/metrics' ? metricsResp
            : url.pathname === '/admin/monitor/history' ? { hours: 6, interval_secs: 60, data: samples }
              : url.pathname === '/admin/monitor/logs' ? (url.searchParams.get('level') === 'error'
                ? { ...logs, data: logs.data.filter((l) => l.level === 'ERROR') } : logs)
                : { data: [] }
    return route.fulfill({ json })
  })
  await page.goto('/admin/monitor')
}

async function shot(page: Page, name: string) {
  const dir = process.env.MONITOR_SHOTS
  if (!dir) return
  // 主题切换与页签下划线有过渡动画，等它走完再截
  await page.waitForTimeout(600)
  await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true })
}

test('运维监控：侧栏直达；概况显示服务器占用与状态文字，中间件不可达 / 未配置分开标出', async ({ page }) => {
  const seen: string[] = []
  await prepare(page, seen)
  // 页内断言都限定在主内容区：侧栏与顶栏同名文字不该让用例误判
  const main = page.locator('#main-content')
  await expect(page.getByRole('heading', { name: '运维监控', level: 1 })).toBeVisible()
  await expect(page.getByRole('link', { name: '运维监控' })).toBeVisible()
  await expect(main.getByText('37.5%')).toBeVisible()
  // 磁盘 92.5%：告急，状态有文字不只靠颜色
  await expect(main.getByText('92.5%')).toBeVisible()
  await expect(main.getByText('告急').first()).toBeVisible()
  await expect(main.getByText('42 / 100', { exact: false }).first()).toBeVisible()
  await expect(main.locator('[data-slot="monitor-attention"]')).toContainText('ClickHouse')
  await expect(main.locator('[data-slot="monitor-attention"]')).toContainText('磁盘')
  await expect(main.locator('[data-slot="monitor-attention"]')).not.toContainText('NATS')
  await expect(main.getByText('usage_logs')).toBeHidden()
  await shot(page, 'overview-light')
  await main.getByText('查看 PostgreSQL 详情', { exact: true }).click()
  await expect(main.getByText('usage_logs')).toBeVisible()
  await expect(main.getByText('查询失败：timeout')).toBeVisible()
  await expect(main.getByText('未配置', { exact: true })).toBeVisible()
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await shot(page, 'overview-dark')
})

test('运维监控：NATS 已连接但 JetStream 采集失败时，概况保留提醒和失败原因', async ({ page }) => {
  await prepare(page, [])
  await page.route('**/admin/monitor/overview', route => route.fulfill({ json: {
    ...overview, clickhouse: { configured: false, ok: false },
    host: { ...overview.host, disk: null, memory: null },
    nats: { configured: true, ok: true, state: 'connected', jetstream: { error: 'request timed out' } },
  } }))
  await page.reload()
  const attention = page.locator('[data-slot=monitor-attention]')
  await expect(attention).toContainText('JetStream 查询失败')
  await expect(attention).not.toContainText('不可达')
  await page.getByText('查看 NATS 详情', { exact: true }).click()
  await expect(page.getByText('request timed out')).toBeVisible()
})

test('运维监控：运行时指标展示集群 Prometheus 汇总、图形化路由/延迟图表、调度降级与原文查看', async ({ page }) => {
  const seen: string[] = []
  await prepare(page, seen)
  const main = page.locator('#main-content')
  await page.getByRole('tab', { name: '运行时指标' }).click()
  await expect(main.getByText('18.4 req/s')).toBeVisible()
  await expect(main.getByText('93.7%', { exact: true })).toBeVisible()
  await expect(main.locator('[data-slot="metrics-latency-chart"]')).toBeInViewport()
  await expect(main.locator('[data-slot="metrics-core"]')).toContainText('210.5 ms')
  const views = main.locator('[data-slot="metric-views"]')
  await expect(main.getByRole('table')).toHaveCount(0)
  await expect(main.locator('[data-slot="metrics-providers-chart"]')).toHaveCount(0)
  expect(seen.some(url => url.endsWith('/metrics/raw'))).toBe(false)
  await shot(page, 'metrics')
  await views.getByRole('button', { name: '上游', exact: true }).click()
  await expect(main.locator('[data-slot="metrics-providers-chart"]')).toBeVisible()
  await main.locator('#provider-metrics summary').click()
  await expect(main.getByRole('table', { name: '上游 Provider 表现' })).toContainText('anthropic')
  await views.getByRole('button', { name: '路由', exact: true }).click()
  await expect(main.locator('[data-slot="metrics-routes-latency-chart"]')).toBeVisible()
  await main.getByRole('button', { name: '状态码分布' }).click()
  await expect(main.locator('[data-slot="metrics-routes-status-chart"]')).toBeVisible()
  await main.getByRole('button', { name: '延迟分位' }).click()
  await expect(main.locator('[data-slot="metrics-routes-latency-chart"]')).toBeVisible()
  await main.getByLabel('排序方式').selectOption('p95')
  await main.locator('#route-metrics summary').click()
  await expect(main.getByRole('table', { name: /HTTP 路由延迟与状态/ })).toContainText('/v1/chat/completions')
  await views.getByRole('button', { name: '调度与结算' }).click()
  await expect(main.getByText('demote_error_rate')).toBeVisible()
  await views.getByRole('button', { name: '节点' }).click()
  await expect(main.getByText('okapi-gw-1')).toBeVisible()
  await expect(page).toHaveURL(/view=nodes/)
  const raw = page.getByRole('button', { name: '查看 Prometheus 原文' })
  await raw.click()
  await expect(page.getByRole('dialog')).toContainText('okapi_upstream_failovers_total 37')
  await page.keyboard.press('Escape')
  await expect(raw).toBeFocused()
  await views.getByRole('button', { name: '路由', exact: true }).click()
  await expect(main.getByLabel('排序方式')).toHaveValue('p95')
})

test('运维监控：趋势含宿主机与网关指标图；日志可切「仅错误」，带级别徽章与来源', async ({ page }) => {
  const seen: string[] = []
  await prepare(page, seen)
  await page.getByRole('tab', { name: '趋势' }).click()
  const subjects = page.locator('[data-slot="trend-subjects"]')
  await expect(page.getByRole('group', { name: '网关吞吐与 5xx 率' })).toBeVisible()
  await expect(page.getByRole('group', { name: '网关与上游延迟（P95）' })).toBeVisible()
  await shot(page, 'trends')
  await expect(page.getByRole('group', { name: '资源占用率' })).toHaveCount(0)
  await subjects.getByRole('button', { name: '主机资源' }).click()
  await expect(page.getByRole('group', { name: '资源占用率' })).toBeVisible()
  await expect(page.getByRole('group', { name: '网络流量' })).toBeVisible()
  await subjects.getByRole('button', { name: '中间件' }).click()
  await expect(page.getByRole('group', { name: '中间件内存' })).toBeVisible()
  await subjects.getByRole('button', { name: '切渠与结算' }).click()
  await expect(page.getByRole('group', { name: '上游切渠频率' })).toBeVisible()
  expect(seen.filter(u => u.includes('/history?'))).toHaveLength(1)
  await page.getByRole('button', { name: '24 小时' }).click()
  await expect.poll(() => seen.some((u) => u === '/admin/monitor/history?hours=24')).toBe(true)

  await page.getByRole('tab', { name: '告警日志' }).click()
  const logs = page.locator('#main-content')
  await expect(logs.getByText('clickhouse insert failed error=timeout')).toBeVisible()
  await expect(logs.getByText('upstream 429 channel=7')).toBeVisible()
  await shot(page, 'logs')
  await page.getByRole('button', { name: '仅错误' }).click()
  await expect(logs.getByText('upstream 429 channel=7')).toHaveCount(0)
  await expect.poll(() => seen.some((u) => u.includes('level=error'))).toBe(true)
})

test('运维监控：首屏不随路由数量变长，错误优先归因，明细与视图可以恢复', async ({ page }) => {
  const seen: string[] = []
  await prepare(page, seen)
  const routes = Array.from({ length: 30 }, (_, i) => ({ ...metricsResp.routes[0], route: `/v1/service/${i}`,
    role: i === 0 ? 'console' : 'gateway', s5xx: i === 0 ? 5000 : i === 22 ? 5 : 1, s4xx: i === 1 ? 4500 : 0 }))
  await page.route('**/admin/monitor/metrics', route => route.fulfill({ json: {
    ...metricsResp, routes, summary: { ...metricsResp.summary, gateway_5xx_rate: 5.12, settle_shedding: true },
  } }))
  await page.getByRole('tab', { name: '运行时指标' }).click()
  const main = page.locator('[data-slot=runtime-metrics]')
  await expect(main.locator('[data-slot=metrics-core] > button')).toHaveCount(4)
  await expect(main.getByText('过载保护中')).toBeVisible()
  await expect(main.getByText('5.12%')).toBeVisible()
  await expect(main.locator('[data-slot=metrics-latency-chart]')).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(850)
  await main.getByRole('button', { name: '排查 5xx 路由' }).click()
  await expect(main.getByRole('button', { name: 'gateway', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(main.getByLabel('排序方式')).toHaveValue('errors')
  const chart = main.locator('[data-slot=metrics-routes-status-chart]')
  await expect(chart).toBeVisible()
  const topHeight = (await chart.boundingBox())!.height
  await main.getByRole('button', { name: '展开全部 29 条' }).click()
  await expect.poll(async () => (await chart.boundingBox())!.height).toBeGreaterThan(topHeight * 2)
  await main.getByRole('button', { name: '仅看 Top 6' }).click()
  await expect.poll(async () => (await chart.boundingBox())!.height).toBe(topHeight)
  await main.locator('#route-metrics summary').click()
  const rows = main.getByRole('table').locator('tbody tr')
  await expect(rows).toHaveCount(29)
  await expect(rows.first()).toContainText('/v1/service/22')
  await main.getByRole('button', { name: '查看结算任务' }).click()
  await expect(main.getByText('demote_error_rate')).toBeVisible()
  await main.locator('[data-slot=metric-views]').getByRole('button', { name: '路由', exact: true }).click()
  await expect(rows.first()).toBeVisible()
  await expect(page).toHaveURL(/view=routes/)
  await page.reload()
  await expect(main.locator('[data-slot=metric-views]').getByRole('button', { name: '路由', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(main.getByLabel('排序方式')).toHaveValue('errors')
  await expect(main.getByRole('button', { name: 'gateway', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(main.locator('[data-slot=metrics-routes-status-chart] li').first()).toContainText('/v1/service/22')
  expect(seen.some(url => url.includes('/metrics/raw'))).toBe(false)
})

test('运维监控：局部采样无延迟或错误数据不显示成健康或零耗时，告警入口只在异常时出现', async ({ page }) => {
  await prepare(page, [])
  await page.locator('[data-slot=monitor-attention]').getByRole('button', { name: '查看告警' }).click()
  await expect(page.getByText('upstream 429 channel=7')).toBeVisible()
  await page.route('**/admin/monitor/metrics', route => route.fulfill({ json: {
    ...metricsResp, source: 'local', providers: [], routes: [], nodes: [],
    summary: { ...metricsResp.summary, gateway_5xx_rate: null, recent_gw_p95_ms: null, recent_ttft_p95_ms: null,
      gateway_latency_ms: { count: 0 }, upstream_ttft_ms: { count: 0 } },
  } }))
  await page.goto('/admin/monitor?tab=metrics&view=invalid')
  const main = page.locator('[data-slot=runtime-metrics]')
  await expect(main).toContainText('仅显示本控制台进程指标')
  await expect(main).toContainText('暂无延迟采样数据')
  await expect(main.locator('[data-slot=metrics-core] > button').nth(1)).toContainText('—')
  await expect(main.locator('[data-slot=metrics-core] > button').nth(2)).not.toContainText('0 ms')
  await expect(main.getByRole('button', { name: /排查 5xx 路由/ })).toHaveCount(0)
  await expect(main.locator('[data-slot=metrics-core] > button').first()).toContainText('本机未采集速率')
  await expect(main.locator('[data-slot=gateway-rank]')).toContainText('热门路由中没有网关样本')
  await main.getByRole('button', { name: '节点', exact: true }).click()
  await expect(main).toContainText('暂无节点数据')
  await main.getByRole('button', { name: '上游', exact: true }).click()
  await expect(main).toContainText('暂无上游请求记录')
  await main.getByRole('button', { name: '路由', exact: true }).click()
  await expect(main).toContainText('暂无 HTTP 路由指标')
})

test('运维监控：从关键读数定位网关累计样本，排序与筛选在后退、刷新后仍对应当前视图', async ({ page }) => {
  const seen: string[] = []
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, seen)
  const route = metricsResp.routes[0]
  await page.route('**/admin/monitor/metrics', r => r.fulfill({ json: {
    ...metricsResp, summary: { ...metricsResp.summary, gateway_5xx_rate: 2.4 },
    routes: [
      { ...route, role: 'console', route: '/admin/other', s5xx: 900 },
      { ...route, route: '/missing', s5xx: 1, latency_ms: { count: 0, p95: null } },
      { ...route, route: '/fast', s4xx: 1, s5xx: 3, latency_ms: { count: 1, p95: 0 } },
      { ...route, route: '/slow', s5xx: 0, latency_ms: { ...route.latency_ms, p95: 987 } },
    ],
  } }))
  await page.getByRole('tab', { name: '运行时指标' }).click()
  const rank = page.locator('[data-slot=gateway-rank]')
  await expect(rank.locator('li')).toHaveCount(2)
  await expect(rank.locator('li').first()).toContainText('/fast')
  await expect(rank).not.toContainText('/admin/other')
  await expect(rank.locator('li').first()).toBeInViewport()
  const rankTop = (await rank.boundingBox())!.y
  await rank.getByRole('button', { name: 'P95', exact: true }).click()
  await expect(rank.locator('li').first()).toContainText('/slow')
  expect(Math.abs((await rank.boundingBox())!.y - rankTop)).toBeLessThanOrEqual(1)
  await expect(rank.locator('li').last()).toContainText('0 ms')
  await expect(rank).not.toContainText('/missing')
  await rank.getByRole('button', { name: '查看路由对比' }).press('Enter')
  const routeView = page.locator('[data-slot=metric-views]').getByRole('button', { name: '路由', exact: true })
  await expect(routeView).toBeFocused()
  await expect(page.getByLabel('排序方式')).toHaveValue('p95')
  await page.locator('#route-metrics summary').click()
  await expect(page.locator('#route-metrics tbody tr').last()).toContainText('/missing')
  await page.goBack()
  await expect(rank).toBeVisible()
  await expect(rank.getByRole('button', { name: 'P95', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(rank.locator('li').first()).toContainText('/slow')
  await page.getByRole('button', { name: /排查 5xx 路由/ }).click()
  await expect(page.locator('[data-slot=metrics-routes-status-chart] li').first()).toContainText('/fast')
  expect(seen.filter(url => url.includes('/history'))).toEqual([])
  await page.getByRole('button', { name: /网关吞吐/ }).press('Enter')
  await expect(page.getByRole('tab', { name: '趋势', exact: true })).toBeFocused()
  await page.getByRole('button', { name: '24 小时' }).click()
  await page.getByRole('button', { name: '主机资源', exact: true }).click()
  await page.reload()
  await expect(page.getByRole('button', { name: '24 小时' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: '主机资源', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('group', { name: '资源占用率' })).toBeVisible()
})

test('运维监控：不同量级的网络与内存用未舍入的采样选峰值，时间和单位同步', async ({ page }) => {
  await prepare(page, [])
  const points = [1, 4, 2].map((mb, i) => ({ ...samples[i], net_rx: 2 * GB, net_tx: mb * 1024 ** 2,
    ch_mem: 2 * GB, redis_mem: mb * 1024 ** 2 }))
  await page.route('**/admin/monitor/history?*', r => r.fulfill({ json: { data: points } }))
  await page.goto('/admin/monitor?tab=trends&group=resource')
  for (const [group, label, value] of [['主机资源', '出站', '4 MB/s'], ['中间件', 'Redis', '4 MB']] as const) {
    await page.locator('[data-slot=trend-subjects]').getByRole('button', { name: group }).click()
    const peak = page.locator('[data-slot=trend-peaks] > div').filter({ has: page.getByText(`${label} · 采样峰值`, { exact: true }) })
    await expect(peak.locator('b')).toHaveText(value)
    const when = await peak.locator('time').getAttribute('title')
    const expected = await page.evaluate(t => {
      const dt = new Date(t * 1000)
      return [dt.getHours(), dt.getMinutes()].map(v => String(v).padStart(2, '0')).join(':')
    }, points[1].t)
    expect(when?.slice(-5)).toBe(expected)
  }
})

test('运维监控：趋势按同一采样时刻联动，缺失值不参与峰值，实报零保留', async ({ page }) => {
  await prepare(page, [])
  await page.route('**/admin/monitor/history?*', r => r.fulfill({ json: { data: samples.map((s, i) => ({
    ...s, gw_rps: 0, gw_5xx_rate: i === 7 ? 3.25 : null, ttft_p95_ms: null,
  })) } }))
  await page.goto('/admin/monitor?tab=trends&group=traffic')
  const charts = page.locator('[data-slot=monitor-trends]')
  const peaks = charts.locator('[data-slot=trend-peaks]')
  await expect(peaks.first()).toContainText('3.25%')
  await expect(peaks.first()).toContainText('0 req/s')
  await expect(peaks.last()).not.toContainText('TTFT')
  const plots = charts.locator('.recharts-surface')
  await expect(plots).toHaveCount(2)
  await plots.first().hover({ position: { x: 180, y: 100 } })
  const tips = charts.locator('.recharts-tooltip-wrapper:visible p')
  await expect(tips).toHaveCount(2)
  const time = await tips.first().innerText()
  expect(time).toMatch(/\d{2}:\d{2}/)
  await expect(tips.last()).toHaveText(time)
})

test('运维监控：窄屏不出横向滚动', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, [])
  await expect(page.locator('#main-content').getByText('37.5%')).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
  await shot(page, 'mobile')
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 })
    await page.getByRole('tab', { name: '运行时指标' }).click()
    const core = page.locator('[data-slot=metrics-core]')
    await expect(core).toBeInViewport({ ratio: 1 })
    const views = page.locator('[data-slot=metric-views]')
    await expect(views).toBeInViewport()
    await expect(page.locator('[data-slot=metrics-latency-chart]')).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThan(1600)
    if (width === 390) {
      const disclosure = page.getByRole('button', { name: /请求分布与缓存/ })
      await expect(disclosure).toContainText('93.7%')
      await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
      await disclosure.click()
      await expect(page.getByText('鉴权缓存命中率', { exact: true })).toBeVisible()
      await disclosure.click()
      await expect(page.getByText('鉴权缓存命中率', { exact: true })).toBeHidden()
      await page.evaluate(() => window.scrollTo(0, 0))
    }
    for (const view of ['上游', '路由', '调度与结算', '节点', '核心指标']) {
      const entry = views.getByRole('button', { name: view, exact: true })
      await entry.click()
      await expect(entry).toHaveAttribute('aria-pressed', 'true')
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    }
    await page.getByRole('tab', { name: '趋势', exact: true }).click()
    await expect(page.locator('[data-slot=monitor-trends]')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThan(1600)
  }
})

test('运维监控：指标页长表格存在横向滚动时，鼠标停在表内仍可向页面外层上下滚动', async ({ page }) => {
  await page.setViewportSize({ width: 920, height: 800 })
  await prepare(page, [])
  const manyRoutes = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 === 0 ? 'gateway' : 'console',
    route: `/v1/long/endpoint/route/path/item/${i + 1}/details`,
    total: 1000 - i * 20,
    s2xx: 950 - i * 20,
    s4xx: 40,
    s5xx: i % 5 === 0 ? 10 : 0,
    latency_ms: { avg: 42.3, p50: 18.1, p95: 120.4, p99: 280.9 },
  }))
  await page.route('**/admin/monitor/metrics', (route) =>
    route.fulfill({ json: { ...metricsResp, routes: manyRoutes } }),
  )
  await page.getByRole('tab', { name: '指标' }).click()
  await page.locator('[data-slot=metric-views]').getByRole('button', { name: '路由', exact: true }).click()
  await page.locator('#route-metrics summary').click()
  const table = page.getByRole('table', { name: /HTTP 路由延迟与状态/ })
  await expect(table).toBeVisible()
  const viewport = table.locator('..')
  await table.scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, 500))
  const before = await page.evaluate(() => window.scrollY)
  expect(before).toBeGreaterThan(200)

  const styles = await viewport.evaluate((el) => ({
    x: getComputedStyle(el).overscrollBehaviorX,
    y: getComputedStyle(el).overscrollBehaviorY,
    horizontalOverflow: el.scrollWidth > el.clientWidth,
  }))
  expect(styles.x).toBe('contain')
  expect(styles.y).toBe('auto')
  expect(styles.horizontalOverflow).toBe(true)

  const box = (await viewport.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, Math.max(120, Math.min(box.y + box.height / 2, 500)))
  await page.mouse.wheel(0, -400)
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(before - 100)
})
