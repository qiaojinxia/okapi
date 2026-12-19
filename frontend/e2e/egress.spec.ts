import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

// 出口代理（IMPLEMENTATION §11.41）：代理页、系统设置里的全局默认出口与后台探测、渠道抽屉与批量设置出口。接口全部打桩。

type Json = Record<string, unknown>

const proxies = [
  {
    id: 1, name: 'hk-1', owner_id: 1, scheme: 'socks5h', host: '10.0.0.1', port: 1080, username: 'alice',
    status: 1, max_keys: 2, max_concurrency: 4, failed_count: 0, cooldown_until: null, cooling: false,
    last_error: null, exit_ip: '203.0.113.7', exit_country: 'HK', latency_ms: 120,
    checked_at: new Date().toISOString(), previous_exit_ip: '203.0.113.6',
    exit_ip_changed_at: new Date().toISOString(),
    note: null, url_masked: 'socks5h://alice:***@10.0.0.1:1080', channel_count: 1, assigned_keys: 1,
    groups: ['hk'], is_default: false,
  },
  {
    id: 2, name: 'jp-1', owner_id: 1, scheme: 'http', host: '10.0.0.2', port: 3128, username: null,
    status: 1, max_keys: null, max_concurrency: null, failed_count: 3, cooldown_until: '2099-01-01T00:00:00Z',
    cooling: true, last_error: 'connect_failed', exit_ip: null, exit_country: null, latency_ms: null,
    checked_at: null, previous_exit_ip: null, exit_ip_changed_at: null,
    note: null, url_masked: 'http://10.0.0.2:3128', channel_count: 0, assigned_keys: 0, groups: ['hk'],
    is_default: false,
  },
]
const groups = [{
  code: 'hk', name: '香港固定', mode: 'pinned', owner_id: 1, description: null,
  members: [
    { proxy_id: 1, name: 'hk-1', status: 1, cooling: false, priority: 0, weight: 1, max_keys: 2, assigned_keys: 1 },
    { proxy_id: 2, name: 'jp-1', status: 1, cooling: true, priority: 0, weight: 1, max_keys: null, assigned_keys: 0 },
  ],
  channel_count: 1, unassigned_keys: 0, is_default: false,
}]
const channel = {
  id: 42, name: 'claude-max-a', provider: 'openai', api_base: 'https://api.openai.com/v1', status: 1,
  priority: 0, models: ['gpt-5'], pools: ['default'],
  pool_members: [{ pool_code: 'default', priority_override: null, weight_override: null }],
  keys: [{ id: 7, status: 1, failed_count: 0, cooldown_until: null, last_error: null, weight: 1,
    max_concurrency: null, credential_kind: 0, egress_proxy_id: null }],
  cost_milli: 1000, last_test: null, last_balance: null, settings: {},
  egress: { mode: 'proxy', proxy_id: 1 },
}

/// 近 24 小时 hk-1 有流量（两个 5 分钟桶），jp-1 没有。
function traffic(range: string | null) {
  const bucket = range === '1h' ? 60 : range === '7d' ? 3600 : 300
  const now = Math.floor(Date.now() / 1000 / bucket) * bucket
  return {
    range: range ?? '24h', bucket_secs: bucket, span_secs: range === '1h' ? 3600 : range === '7d' ? 604_800 : 86_400,
    proxies: [{
      proxy_id: 1, up_bytes: 3 * 1024 * 1024, down_bytes: 45 * 1024 * 1024, requests: 120,
      points: [
        { t: now - bucket, up_bytes: 1024 * 1024, down_bytes: 15 * 1024 * 1024, requests: 40 },
        { t: now, up_bytes: 2 * 1024 * 1024, down_bytes: 30 * 1024 * 1024, requests: 80 },
      ],
    }],
  }
}

async function prepare(page: Page, path: string, language = 'zh-CN') {
  await page.addInitScript(lang => {
    localStorage.setItem('okapi.key', 'egress-ui-fixture')
    localStorage.setItem('okapi.lang', lang)
  }, language)
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.isNavigationRequest()) return route.fulfill({
      path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html',
    })
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()
    expect(request.method(), `unmocked write: ${url.pathname}`).toBe('GET')
    const json: Json = url.pathname === '/api/me'
      ? { user_id: 1, key_id: 1, group: 'default', balance_micro: 10_000_000, role: 100, permissions: ['*'] }
      : url.pathname === '/api/notice' ? { notice: null }
        : url.pathname === '/admin/proxies' ? { data: proxies, total: proxies.length }
        : url.pathname === '/admin/proxies/traffic' ? traffic(url.searchParams.get('range'))
          : url.pathname === '/admin/proxy-groups' ? { data: groups, total: groups.length }
            : url.pathname === '/admin/egress/default' ? { egress: { mode: 'direct' } }
              : url.pathname === '/admin/channels' ? { data: [channel], total: 1, enabled: 1 }
                : url.pathname === '/admin/pools' ? { data: [], total: 0 }
                  : url.pathname === '/admin/settings/egress_probe_policy' ? { value: null }
                    : url.pathname.startsWith('/admin/settings/') ? { value: null } : { data: [] }
    return route.fulfill({ json })
  })
  await page.goto(path)
}

/// 抽屉打开后焦点才进第一个输入框；在那之前 fill 会被抢焦点打断。
async function openedDialog(page: Page) {
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator(':focus')).toHaveCount(1)
  return dialog
}

test('出口代理页：按需查看掩码地址与使用情况，出口变化与熔断常显；新建代理提交地址与容量', async ({ page }) => {
  await prepare(page, '/admin/proxies')
  const hk = page.getByRole('row').filter({ hasText: 'hk-1' })
  const jp = page.getByRole('row').filter({ hasText: 'jp-1' })
  const endpoint = hk.locator('button[data-slot=proxy-endpoint]')
  const tip = page.getByRole('tooltip')
  await expect(endpoint).toBeVisible()
  await expect(endpoint).toContainText(/socks5h/i, { useInnerText: true })
  await expect(endpoint).toContainText(/10\.0\.0\.1\s*:1080/, { useInnerText: true })
  await expect(hk).not.toContainText(/alice|\*\*\*|并发上限 4/, { useInnerText: true })
  await expect(hk.getByText('203.0.113.7', { exact: true })).toBeVisible()
  await expect(hk.getByText('HK', { exact: true })).toBeVisible()
  // 出口 IP 七天内变过：标出来，悬停看变化前后
  await expect(hk.getByText('出口 IP 变过')).toHaveAttribute('title', /203\.0\.113\.6 → 203\.0\.113\.7/)
  await expect(jp.getByText('熔断中')).toBeVisible()
  await expect(jp.locator('[data-slot=proxy-usage]')).not.toContainText(/0 把密钥|密钥 0/, { useInnerText: true })
  for (const reveal of ['hover', 'focus', 'click'] as const) {
    await endpoint[reveal]()
    await expect(tip.getByText(proxies[0].url_masked, { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(tip).toBeHidden()
  }
  await hk.locator('button[data-slot=proxy-usage]').click()
  await expect(tip).toBeVisible()
  for (const detail of ['直接绑定 1 个渠道', '并发上限 4', '密钥 1 / 2', '所在组：hk']) {
    await expect(tip).toContainText(detail, { useInnerText: true })
  }
  await page.keyboard.press('Escape')
  // 被渠道直接绑定的代理删不掉：按钮直接禁用，而不是等后端 409
  await expect(hk.getByRole('button', { name: '删除', exact: true })).toBeDisabled()
  // 全局默认出口与后台探测是站点级配置，在系统设置里；本页只留直达按钮
  await expect(page.getByRole('button', { name: '保存默认出口' })).toHaveCount(0)
  await expect(page.getByRole('switch', { name: '开启后台探测' })).toHaveCount(0)

  let created: Json | undefined
  await page.route('**/admin/proxies', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    created = route.request().postDataJSON()
    return route.fulfill({ json: { id: 3, url_masked: 'http://10.0.0.3:3128' } })
  })
  await page.getByRole('button', { name: '添加代理' }).first().click()
  const drawer = await openedDialog(page)
  await drawer.locator('#px-url').fill('ftp://nope')
  await expect(drawer.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  // 选 http 协议、地址只填主机端口，提交的是拼好的完整 URL
  await drawer.locator('#px-scheme').selectOption('http')
  await drawer.locator('#px-url').fill('10.0.0.3:3128')
  await expect(drawer.getByText('推荐 socks5h')).toHaveCount(0)
  await drawer.locator('#px-cap').fill('3')
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => created).toEqual({ url: 'http://10.0.0.3:3128', max_keys: 3, status: 1 })
})

test('代理地址：粘贴完整 URL 后切换协议，显示、测试和提交一致', async ({ page }) => {
  await prepare(page, '/admin/proxies')
  const probes: Json[] = []
  let created: Json | undefined
  await page.route('**/admin/proxies/test', route => {
    expect(route.request().method()).toBe('POST')
    probes.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true, exit_ip: `203.0.113.${probes.length}`, target: 'https://example.test/' } })
  })
  await page.route('**/admin/proxies', route => {
    if (route.request().method() !== 'POST') return route.fallback()
    created = route.request().postDataJSON()
    return route.fulfill({ json: { id: 3 } })
  })
  await page.getByRole('button', { name: '添加代理' }).click()
  const drawer = await openedDialog(page)
  const scheme = drawer.locator('#px-scheme')
  const address = drawer.locator('#px-url')
  const probe = drawer.getByRole('button', { name: '测试', exact: true })
  const save = drawer.getByRole('button', { name: '保存', exact: true })
  await address.fill('ftp://proxy.example.test:80')
  await scheme.selectOption('socks5')
  await expect(address).toHaveValue('ftp://proxy.example.test:80')
  await expect(address).toHaveAttribute('aria-invalid', 'true')
  await expect(address).toHaveAccessibleDescription('请求参数有误（url）')
  await expect(probe).toBeDisabled()
  await expect(save).toBeDisabled()
  await address.fill('Proxy.Example.test:80')
  await scheme.selectOption('http')
  await expect(address).toHaveValue('Proxy.Example.test:80')

  const endpoint = 'Alice%40hk:p%3Ass%2F%23@Proxy.Example.test:80/'
  await address.fill(`  HTTPS://${endpoint}  `)
  await expect(scheme).toHaveValue('https')
  await expect(address).toHaveAccessibleDescription(/选择协议并填写/)
  await probe.click()
  await expect(drawer.getByRole('status')).toContainText('203.0.113.1')
  await scheme.selectOption('http')
  await expect(address).toHaveValue(`  http://${endpoint}  `)
  await expect(drawer.getByText('203.0.113.1')).toHaveCount(0)
  await probe.click()
  await expect(drawer.getByRole('status')).toContainText('203.0.113.2')
  expect(probes).toEqual([{ url: `HTTPS://${endpoint}` }, { url: `http://${endpoint}` }])
  await save.click()
  await expect(drawer).toHaveCount(0)
  expect(created).toEqual({ url: `http://${endpoint}`, status: 1 })
})

test('编辑代理：常用分区直接可见，容量在窄屏换行，空地址保存不替换原凭证', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  await prepare(page, '/admin/proxies')
  const row = page.getByRole('row').filter({ hasText: 'hk-1' })
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  const dialog = await openedDialog(page)
  const sections = dialog.locator('[data-slot=drawer-body] > [data-slot=field-group]')
  await expect(sections).toHaveCount(3)
  await expect(dialog.locator('#px-name')).toBeFocused()
  await expect(dialog.locator('#px-url')).toHaveValue('')
  await expect(dialog.locator('#px-url')).toHaveAttribute('placeholder', '留空保留当前地址')
  await dialog.locator('#px-scheme').selectOption('https')
  await expect(dialog.locator('#px-url')).toHaveValue('')
  await expect(dialog.getByRole('button', { name: '测试', exact: true })).toBeDisabled()
  await expect(dialog.getByText(proxies[0].url_masked, { exact: false })).toBeVisible()
  const cap = dialog.locator('#px-cap')
  const concurrent = dialog.locator('#px-concurrency')
  await expect(cap).toBeVisible()
  await expect(concurrent).toBeVisible()
  await expect(dialog.locator('#px-note')).toBeVisible()
  const flat = async () => {
    expect(await sections.evaluateAll(nodes => nodes.map(node => {
      const style = getComputedStyle(node)
      return [style.borderTopWidth, style.borderInlineStartWidth, style.borderRadius, style.boxShadow, style.backgroundColor]
    }))).toEqual(['0px', '1px', '1px'].map(top => [top, '0px', '0px', 'none', 'rgba(0, 0, 0, 0)']))
    expect(await dialog.locator('[data-slot=drawer-body]').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  }
  await flat()
  const left = (await cap.boundingBox())!
  const right = (await concurrent.boundingBox())!
  expect(right.x).toBeGreaterThan(left.x + left.width)
  expect(Math.abs(left.y - right.y)).toBeLessThan(1)
  await cap.fill('0')
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeDisabled()
  await expect(cap).toHaveAttribute('aria-invalid', 'true')
  await cap.fill('6')
  await page.setViewportSize({ width: 320, height: 720 })
  await expect(dialog).toHaveAttribute('data-placement', 'fullscreen')
  await expect(dialog).toHaveCSS('transform', 'none')
  await flat()
  await expect(cap).toHaveValue('6')
  expect((await concurrent.boundingBox())!.y).toBeGreaterThan((await cap.boundingBox())!.y)
  await expect(save).toBeVisible()
  await expect.poll(() => save.evaluate(button => {
    const box = button.getBoundingClientRect()
    return box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth
      && box.height >= 44 && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  })).toBe(true)
  let changed: Json | undefined
  await page.route('**/admin/proxies/1', route => {
    expect(route.request().method()).toBe('PATCH')
    changed = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect(changed).toEqual({ name: 'hk-1', max_keys: 6, max_concurrency: 4, note: null, status: 1 })
})

test('全局默认出口在系统设置：代理页页头直达「出口代理」页签，选代理组后整体 PUT；再回代理组页签看成员', async ({ page }) => {
  await prepare(page, '/admin/proxies')
  await page.getByRole('link', { name: '默认出口与探测' }).click()
  await expect(page).toHaveURL(/\/admin\/settings\?tab=egress$/)
  await expect(page.getByRole('tab', { name: '代理', exact: true })).toHaveAttribute('aria-selected', 'true')
  let saved: Json | undefined
  await page.route('**/admin/egress/default', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback()
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true, assignment: { assigned: 0, released: 0, unassigned: 2 } } })
  })
  await page.locator('#egress-default-mode').selectOption('group')
  await page.locator('#egress-default-group').selectOption('hk')
  await page.getByRole('button', { name: '保存默认出口' }).click()
  await expect.poll(() => saved).toEqual({ mode: 'group', group_code: 'hk' })
  // 有 key 分不到代理时要提示，别让人以为都分好了
  await expect(page.getByRole('status').filter({ hasText: '2 把 key' })).toBeVisible()

  await page.getByRole('link', { name: '管理代理与代理组' }).click()
  await expect(page).toHaveURL(/\/admin\/proxies$/)
  await page.getByRole('tab', { name: '代理组' }).click()
  const row = page.getByRole('row').filter({ hasText: '香港固定' })
  await expect(row).toContainText('固定分配')
  await expect(row).toContainText('hk-1')
  await expect(row).toContainText('jp-1')
})

test('渠道：列表只列出口目标名，类型在悬停提示里；编辑抽屉单独保存出口；批量设置出口', async ({ page }) => {
  await prepare(page, '/admin/channels')
  const row = page.getByRole('row').filter({ hasText: 'claude-max-a' })
  await expect(row.getByTitle('代理 hk-1', { exact: true })).toHaveText('hk-1')
  // 出口在渠道格的第二行：地球图标（悬停是「出口」）+ 目标名；近 24h 那一行是带字的一句，不靠图标
  await expect(row.locator('[data-slot="channel-egress"]').getByTitle('出口', { exact: true }).locator('svg')).toHaveCount(1)
  await expect(row.locator('[data-slot="health-24h"]')).toContainText('近 24h')

  let bound: Json | undefined
  await page.route('**/admin/channels/42/egress', async (route) => {
    bound = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true, assignment: { assigned: 1, released: 0, unassigned: 0 } } })
  })
  await row.locator('[data-slot="channel-egress"]').click()
  const drawer = await openedDialog(page)
  await expect(drawer.locator('#edit-egress-mode')).toHaveValue('proxy')
  await expect(drawer.locator('#edit-egress-proxy')).toHaveValue('1')
  const save = drawer.getByRole('button', { name: '保存出口' })
  await expect(save).toBeDisabled()
  await drawer.locator('#edit-egress-mode').selectOption('group')
  await expect(save).toBeDisabled()
  await drawer.locator('#edit-egress-group').selectOption('hk')
  await save.click()
  await expect.poll(() => bound).toEqual({ mode: 'group', group_code: 'hk' })
  await expect(save).toBeDisabled()
  await drawer.locator('footer').getByRole('button', { name: '关闭', exact: true }).click()

  let batch: Json | undefined
  await page.route('**/admin/channels/batch', async (route) => {
    batch = route.request().postDataJSON()
    return route.fulfill({ json: { affected: 1, assignment: null } })
  })
  await row.getByRole('checkbox').check()
  await page.getByRole('button', { name: '设置出口' }).click()
  const batchDrawer = page.getByRole('dialog')
  await batchDrawer.locator('#batch-egress-mode').selectOption('direct')
  await batchDrawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => batch).toEqual({ ids: [42], action: 'set_egress', egress: { mode: 'direct' } })
})

test('渠道：出口是代理组时，列表只列组名，类型与分配方式在悬停提示里', async ({ page }) => {
  await prepare(page, '/admin/channels')
  await page.route((url) => url.pathname === '/admin/channels', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    return route.fulfill({ json: { data: [{ ...channel, egress: { mode: 'group', group_code: 'hk' } }], total: 1, enabled: 1 } })
  })
  await page.reload()
  const row = page.getByRole('row').filter({ hasText: 'claude-max-a' })
  await expect(row.getByTitle('代理组 香港固定（固定分配）', { exact: true })).toHaveText('香港固定')
  await expect(row).not.toContainText('代理组')
})

test('代理工作区：组成员快改无损展开，组与导入草稿互不覆盖，回执前不泄露凭据', async ({ page }) => {
  await prepare(page, '/admin/proxies?tab=groups')
  const posts: Json[] = []
  await page.route('**/admin/proxy-groups', route => {
    if (route.request().method() === 'GET') return route.fallback()
    posts.push(route.request().postDataJSON())
    return route.fulfill({ json: { assignment: { assigned: 1, released: 0, unassigned: 0 } } })
  })
  await page.getByRole('button', { name: '调整 香港固定 的成员' }).click()
  const quick = await openedDialog(page)
  await expect(quick.locator('#pg-code')).toHaveCount(0)
  await quick.locator('#pg-pri-1').fill('8')
  await quick.getByRole('button', { name: '转到完整配置' }).click()
  const full = page.locator('[data-slot="proxy-group-workspace"]')
  await expect(full.locator('#pg-code')).toHaveAttribute('readonly', '')
  await expect(full.locator('#pg-pri-1')).toHaveValue('8')
  await full.locator('#pg-mode').selectOption('rotate')
  await full.locator('#pg-w-1').fill('0')
  await expect(full.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await full.locator('#pg-w-1').fill('12')
  await page.locator('#proxy-tabs-import').click()
  const panel = page.locator('[data-slot="proxy-import-workspace"]')
  const raw = 'http://example:secret-test-only@proxy.example.test:3128'
  await panel.locator('#px-import').fill(raw)
  await panel.locator('#px-import-group').selectOption('hk')
  await expect(panel.getByRole('button', { name: '导入 1 行' })).toBeDisabled()
  await expect(panel.locator('aside')).not.toContainText('secret-test-only')
  await expect(page).not.toHaveURL(/secret-test-only/)
  await page.locator('#proxy-tabs-edit').click()
  await expect(full.locator('#pg-w-1')).toHaveValue('12')
  await page.getByRole('button', { name: '返回列表' }).click()
  await page.getByRole('button', { name: '新建代理组', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  await page.locator('#proxy-tabs-edit').click()
  expect(posts).toEqual([])
  await full.getByRole('button', { name: '保存', exact: true }).click()
  await expect(full).toHaveCount(0)
  expect(posts).toEqual([{ code: 'hk', name: '香港固定', mode: 'rotate', members: [
    { proxy_id: 1, priority: 8, weight: 12 }, { proxy_id: 2, priority: 0, weight: 1 },
  ] }])
  await page.locator('#proxy-tabs-import').click()
  await expect(panel.locator('#px-import')).toHaveValue(raw)
  await expect(panel.getByRole('button', { name: '导入 1 行' })).toBeEnabled()
  await page.getByRole('link', { name: '模型定价', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  await expect(panel.locator('#px-import')).toHaveValue(raw)
})

test('代理组成员：逐项校验，数字框与删除对齐，留空按默认值提交', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, '/admin/proxies?tab=groups')
  await page.getByRole('button', { name: '香港固定', exact: true }).click()
  const work = page.locator('[data-slot="proxy-group-workspace"]')
  const priority = work.locator('#pg-pri-1')
  const weight = work.locator('#pg-w-1')
  const save = work.getByRole('button', { name: '保存', exact: true })
  const row = work.getByRole('listitem').filter({ has: page.locator('#pg-pri-1') })
  await weight.fill('0')
  await expect(save).toBeDisabled()
  await expect(work.locator('input[aria-invalid=true]')).toHaveCount(1)
  await expect(weight).toHaveAttribute('aria-invalid', 'true')
  await expect(weight).toHaveAccessibleDescription(/1 至 1000000/)
  await expect(row.getByRole('alert')).toBeVisible()
  for (const [width, height, minWidth] of [[390, 44, 120], [320, 44, 80], [1366, 36, 100]]) {
    await page.setViewportSize({ width, height: 844 })
    await expect(priority).toHaveCSS('height', `${height}px`)
    const [left, right, remove] = await row.locator('input, button').evaluateAll(nodes => nodes.map(node => {
      const { x, y, width, height } = node.getBoundingClientRect()
      return { x, y, width, height }
    }))
    expect(left.width).toBeGreaterThanOrEqual(minWidth)
    expect(right.width).toBeCloseTo(left.width, 0)
    expect(right.x - left.x - left.width).toBeCloseTo(12, 0)
    expect([right.y, remove.y]).toEqual([left.y, left.y])
    expect([right.height, remove.height]).toEqual([height, height])
    expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  }
  await priority.fill('-1001')
  await expect(row.getByRole('alert')).toHaveCount(2)
  await weight.fill('1000000')
  await expect(weight).not.toHaveAttribute('aria-invalid', 'true')
  await expect(priority).toHaveAccessibleDescription(/-1000 至 1000/)
  await expect(save).toBeDisabled()
  await priority.fill('-1000')
  await work.locator('#pg-pri-2').fill(' ')
  await work.locator('#pg-w-2').fill('')
  await expect(work.getByRole('alert')).toHaveCount(0)
  await expect(save).toBeEnabled()
  let saved: Json | undefined
  await page.route('**/admin/proxy-groups', route => {
    if (route.request().method() !== 'POST') return route.fallback()
    saved = route.request().postDataJSON()
    return route.fulfill({ json: {} })
  })
  await save.click()
  await expect.poll(() => saved?.members).toEqual([
    { proxy_id: 1, priority: -1000, weight: 1000000 }, { proxy_id: 2, priority: 0, weight: 1 },
  ])
})

test('代理工作区：同码不能覆盖，窄屏可编辑成员，只读账号只能查看', async ({ page }) => {
  await prepare(page, '/admin/proxies?tab=groups')
  await page.setViewportSize({ width: 320, height: 800 })
  await page.getByRole('button', { name: '新建代理组', exact: true }).click()
  const work = page.locator('[data-slot="proxy-group-workspace"]')
  await work.locator('#pg-code').fill('hk')
  await expect(work.getByText(/该组代码已存在/)).toBeVisible()
  await expect(work.getByRole('button', { name: '保存' })).toBeDisabled()
  await work.locator('#pg-code').fill('europe')
  await work.locator('#pg-add').selectOption('1')
  await work.getByRole('button', { name: '添加代理' }).click()
  await expect(work.locator('#pg-pri-1')).toHaveValue('0')
  await expect(work.getByRole('button', { name: '保存' })).toBeEnabled()
  expect(await work.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await work.getByRole('button', { name: '取消' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '放弃修改' }).click()
  await page.route('**/api/me', route => route.fulfill({ json: { user_id: 1, key_id: 1, role: 10, permissions: ['channel.read'], group: 'default', balance_micro: 0 } }))
  await page.reload()
  await expect(page.getByText('香港固定', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /新建代理组|编辑|删除|调整 .* 的成员/ })).toHaveCount(0)
  await expect(page.locator('#proxy-tabs-import')).toHaveCount(0)
  await page.locator('#proxy-tabs-proxies').click()
  await expect(page.getByText('hk-1', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /批量导入|新建代理|编辑|删除/ })).toHaveCount(0)
})

for (const width of [320, 390, 768, 1440]) test(`代理列表 ${width}px：出口、状态和操作不横滚，代理组也能直接调整`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 })
  await prepare(page, '/admin/proxies')
  const list = page.locator('#proxy-list')
  const first = list.getByRole('row').filter({ hasText: 'hk-1' })
  const viewport = page.locator('[data-slot=table-viewport]:visible').first()
  await expect(first).toContainText('203.0.113.7')
  const address = first.locator('button[data-slot=proxy-endpoint]')
  const total = first.locator('button[data-slot=proxy-traffic]')
  await expect(address).toContainText(/10\.0\.0\.1\s*:1080/, { useInnerText: true })
  await expect(total).toContainText('48 MB', { useInnerText: true })
  for (const trigger of [address, first.locator('button[data-slot=proxy-usage]'), total]) {
    await expect(trigger).toBeInViewport({ ratio: 1 })
  }
  expect(await address.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await expect(first.getByRole('button', { name: '测试', exact: true })).toBeInViewport({ ratio: 1 })
  await expect(first.getByRole('button', { name: '删除', exact: true })).toBeDisabled()
  await expect(list.getByText(/最近连续失败 3 次/)).toBeVisible()
  await expect(list.getByRole('button', { name: '批量导入' })).toHaveCount(0)
  await expect(page.locator('#proxy-tabs-import')).toBeVisible()
  expect(await viewport.evaluate(n => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
  await page.locator('#proxy-tabs-groups').click()
  const row = page.getByRole('row').filter({ hasText: '香港固定' })
  await expect(row.getByRole('button', { name: '编辑' })).toBeInViewport({ ratio: 1 })
  await expect(row).toContainText('熔断中')
  await expect(row).toContainText('1 把密钥')
  expect(await viewport.evaluate(n => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
  await row.getByRole('button', { name: '调整 香港固定 的成员' }).click()
  await expect(page.getByRole('dialog').locator('#pg-pri-1')).toBeVisible()
})

test('代理列表：检测失败不沿用旧延迟，提示保留检测日期、原始错误与上次成功延迟', async ({ page }) => {
  await prepare(page, '/admin/proxies?tab=groups')
  const failed = {
    ...proxies[0], exit_ip: proxies[0].host, previous_exit_ip: null, exit_ip_changed_at: null,
    checked_at: new Date(2025, 5, 19, 12).toISOString(), last_error: 'unexpected EOF',
  }
  const recovered = { ...proxies[1], cooling: false, cooldown_until: null, failed_count: 0 }
  await page.route('**/admin/proxies?*', route => route.fulfill({ json: { data: [failed, recovered], total: 2 } }))
  await page.locator('#proxy-tabs-proxies').click()
  const other = page.getByRole('row').filter({ hasText: recovered.name })
  await expect(other.getByText('启用', { exact: true })).toBeVisible()
  await expect(other.getByText('最近错误', { exact: true })).toBeVisible()
  await expect(other).not.toContainText(/检测失败|熔断中|连续失败/)
  const row = page.getByRole('row').filter({ hasText: failed.name })
  const endpoint = row.locator('button[data-slot=proxy-endpoint]')
  await expect(endpoint).toContainText(/socks5h.*1080/is, { useInnerText: true })
  await expect(endpoint).not.toContainText(failed.host, { useInnerText: true })
  await expect(row.getByText(failed.host, { exact: true })).toBeVisible()
  const probe = row.locator('button[data-slot=proxy-probe]')
  await expect(probe).toHaveText('最近错误', { useInnerText: true })
  await expect(row).not.toContainText(/120\s*ms/, { useInnerText: true })
  await probe.focus()
  const tip = page.getByRole('tooltip')
  await expect(tip).toBeVisible()
  for (const detail of ['2025-06-19', failed.last_error, '上次成功延迟：120 ms']) {
    await expect(tip).toContainText(detail, { useInnerText: true })
  }
})

test('代理测试：分别锁定、重试清掉旧错误，缺少延迟时不显示 0 ms', async ({ page }) => {
  await prepare(page, '/admin/proxies')
  let release!: () => void
  const gate = new Promise<void>(done => { release = done })
  const ids: number[] = []
  await page.route('**/admin/proxies/*/test', async route => {
    const id = Number(route.request().url().split('/').at(-2))
    ids.push(id)
    if (id === 1 && ids.length === 1) {
      await gate
      return route.fulfill({ json: { ok: false, error_code: 'probe_timeout' } })
    }
    return route.fulfill({ json: { ok: true, exit_ip: '203.0.113.9' } })
  })
  const probe = (name: string) => page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: '测试', exact: true })
  const first = probe('hk-1'), second = probe('jp-1')
  await first.evaluate(btn => { btn.click(); btn.click() })
  const notices = page.locator('[data-slot=toaster]')
  try {
    await expect(first).toHaveAttribute('aria-busy', 'true')
    await second.click()
    await expect(notices.getByRole('status')).toContainText('jp-1')
    await expect(second).toBeEnabled()
    await expect(first).toBeDisabled()
  } finally {
    release()
  }
  await expect(notices.getByRole('alert')).toContainText('hk-1')
  await first.click()
  await expect(notices.getByRole('alert')).toHaveCount(0)
  await expect(notices.getByRole('status').filter({ hasText: 'hk-1' })).toContainText('203.0.113.9')
  await expect(notices).not.toContainText('0 ms')
  expect(ids).toEqual([1, 2, 1])
})

test('代理工作区：导入、流量与代理组切换恢复各自的页码', async ({ page }) => {
  await prepare(page, '/admin/proxies')
  await page.route('**/admin/proxies?*', route => route.request().isNavigationRequest() ? route.fallback() : route.fulfill({ json: { data: proxies, total: 40 } }))
  await page.route('**/admin/proxy-groups?*', route => route.fulfill({ json: { data: groups, total: 40 } }))
  await page.goto('/admin/proxies?page=3&limit=10')
  await expect(page.getByText('hk-1', { exact: true })).toBeVisible()
  await page.locator('#proxy-tabs-import').click()
  await page.locator('#px-import-prefix').fill('my-prefix')
  await page.getByRole('button', { name: '返回列表' }).click()
  await expect(page).toHaveURL(/page=3/)
  await page.locator('#proxy-tabs-groups').click()
  await expect(page).not.toHaveURL(/page=3/)
  await page.getByRole('button', { name: '2', exact: true }).click()
  await expect(page).toHaveURL(/page=2/)
  await page.locator('#proxy-tabs-traffic').click()
  await page.locator('#proxy-tabs-proxies').click()
  await expect(page).toHaveURL(/page=3/)
  await page.locator('#proxy-tabs-groups').click()
  await expect(page).toHaveURL(/page=2/)
  await page.locator('#proxy-tabs-import').click()
  await expect(page.locator('#px-import-prefix')).toHaveValue('my-prefix')
})

test('代理工作区：导入失败保留原输入，回到列表后可继续重试', async ({ page }) => {
  await prepare(page, '/admin/proxies')
  let attempts = 0
  await page.route('**/admin/proxies/import', route => {
    attempts++
    return attempts === 1 ? route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }) : route.fulfill({ json: {
      created: [{ line: 1, id: 22, name: 'fx', url_masked: 'http://safe:***@example.test:3128' }], skipped: [], assignment: null,
    } })
  })
  await page.locator('#proxy-tabs-import').click()
  const editor = page.locator('[data-slot="proxy-import-workspace"]')
  const input = editor.locator('#px-import')
  const raw = 'http://safe:client-fixture@example.test:3128'
  await input.fill(raw)
  await editor.locator('#px-import-cap').fill('-1')
  const submit = editor.getByRole('button', { name: /导入 \d+ 行/ })
  await expect(submit).toBeDisabled()
  await editor.locator('#px-import-cap').fill('3')
  await submit.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await expect(input).toHaveValue(raw)
  await page.getByRole('button', { name: '返回列表' }).click()
  await expect(page.getByRole('row').filter({ hasText: 'hk-1' })).toBeVisible()
  await page.locator('#proxy-tabs-import').click()
  await expect(input).toHaveValue(raw)
  await submit.click()
  await expect(input).toHaveValue('')
  await expect(editor.locator('aside')).toContainText('safe:***')
  await expect(editor).not.toContainText('client-fixture')
  expect(attempts).toBe(2)
})

test('批量导入：按行提交、带上缺省协议与统一设置，逐行回显跳过原因', async ({ page }) => {
  await prepare(page, '/admin/proxies')
  let imported: Json | undefined
  await page.route('**/admin/proxies/import', async (route) => {
    imported = route.request().postDataJSON()
    return route.fulfill({ json: {
      created: [{ line: 1, id: 9, name: 'hk-1', url_masked: 'http://1.2.3.4:8080' }],
      skipped: [{ line: 4, reason: 'duplicate' }, { line: 5, reason: 'invalid' }],
      assignment: { assigned: 1, released: 0, unassigned: 0 },
    } })
  })
  await page.locator('#proxy-tabs-import').click()
  const drawer = page.locator('[data-slot="proxy-import-workspace"]')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const submit = drawer.getByRole('button', { name: /导入 \d+ 行/ })
  await expect(submit).toBeDisabled()
  await drawer.locator('#px-import').fill('1.2.3.4:8080\n# 注释\n\n1.2.3.4:8080\nnope')
  await expect(submit).toHaveText('导入 3 行')
  await expect(drawer.locator('aside')).toContainText('第 4 行：批内可能重复')
  await expect(drawer.locator('aside')).toContainText('第 5 行：疑似格式错误')
  await drawer.locator('#px-import-scheme').selectOption('http')
  await drawer.locator('#px-import-prefix').fill('hk')
  await drawer.locator('#px-import-cap').fill('2')
  await drawer.locator('#px-import-group').selectOption('hk')
  await submit.click()
  await expect.poll(() => imported).toEqual({
    text: '1.2.3.4:8080\n# 注释\n\n1.2.3.4:8080\nnope', default_scheme: 'http', name_prefix: 'hk',
    max_keys: 2, group_code: 'hk',
  })
  await expect(drawer.locator('aside').getByRole('status')).toContainText('新建 1 个')
  await expect(drawer).toContainText('第 4 行：已存在相同地址')
  await expect(drawer).toContainText('第 5 行：格式认不出')
  await expect(drawer.locator('#px-import')).toHaveValue('')
  await expect(submit).toBeDisabled()
})

test('后台探测（系统设置「出口代理」页签）：缺省值回显；改间隔与探测地址后整体保存，关掉开关立即生效', async ({ page }) => {
  await prepare(page, '/admin/settings?tab=egress')
  const posts: Json[] = []
  await page.route('**/admin/settings', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  await expect(page.locator('#egress-probe-interval')).toHaveValue('10')
  await page.locator('#egress-probe-interval').fill('0')
  await expect(page.getByText('请求参数有误（interval_secs）')).toBeVisible()
  await page.locator('#egress-probe-interval').fill('30')
  await page.locator('#egress-probe-target').fill('https://ip.example.com/json')
  await page.locator('#egress-probe-target').locator('xpath=ancestor::div[contains(@class,"flex-wrap")][1]')
    .getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => posts[0]).toEqual({ key: 'egress_probe_policy', value: {
    enabled: true, interval_secs: 1800, target: 'https://ip.example.com/json', concurrency: 4,
  } })
  await page.getByRole('switch', { name: '开启后台探测' }).click()
  await expect.poll(() => posts.length).toBe(2)
  expect((posts[1].value as Json).enabled).toBe(false)
})

test('高级设置里的出口配置键给「前往设置」，跳到「出口代理」页签而不是通用编辑器', async ({ page }) => {
  await prepare(page, '/admin/settings?tab=values')
  await page.route('**/admin/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    return route.fulfill({ json: { data: [
      { key: 'egress_default', value: { mode: 'group', group_code: 'hk' }, is_secret: false, configured: true, updated_at: null },
      { key: 'egress_probe_policy', value: { enabled: true, interval_secs: 600, target: null, concurrency: 4 },
        is_secret: false, configured: true, updated_at: null },
    ] } })
  })
  await page.reload()
  const traffic = page.getByRole('region', { name: '流量控制' })
  await expect(traffic.getByRole('article', { name: '全局默认出口' })).toBeVisible()
  const probe = traffic.getByRole('article', { name: '后台探测' })
  await expect(probe.getByRole('button')).toHaveText('前往设置')
  await probe.getByRole('button').click()
  await expect(page.getByRole('tab', { name: '代理', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: '代理', exact: true })).toBeFocused()
  await expect(page.getByRole('switch', { name: '开启后台探测' })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('代理流量：三项合计并排，窄屏英文和长数字不溢出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, '/admin/proxies?tab=groups', 'en')
  await page.route('**/admin/proxies/traffic?*', route => {
    const data = traffic('24h')
    data.proxies[0].requests = Number.MAX_SAFE_INTEGER
    return route.fulfill({ json: data })
  })
  await page.locator('#proxy-tabs-traffic').click()
  const totals = page.locator('#proxy-traffic dl')
  await expect(totals.locator('dt')).toHaveText(['Download', 'Upload', 'Requests'])
  await expect(totals.locator('dd')).toHaveText(['45 MB', '3 MB', /9,?007\.2T/])
  await expect(page.getByRole('group', { name: 'Traffic trend' })).toBeInViewport()
  for (const width of [390, 320, 1366]) {
    await page.setViewportSize({ width, height: 844 })
    const cells = await totals.locator('dd').evaluateAll(nodes => nodes.map(node => {
      const { x, y } = node.getBoundingClientRect()
      return { x, y }
    }))
    expect(cells[0].x).toBeLessThan(cells[1].x)
    expect(cells[1].x).toBeLessThan(cells[2].x)
    expect(cells.map(cell => cell.y)).toEqual(Array(3).fill(cells[0].y))
    expect(await totals.evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll('dt, dd')].every(cell => cell.scrollWidth <= cell.clientWidth))).toBe(true)
  }
})

test('代理流量：切换范围不显示旧数据，无流量时保留选择并可查看全部', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, '/admin/proxies?tab=groups')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/admin/proxies/traffic?*', async route => {
    const range = new URL(route.request().url()).searchParams.get('range')
    const data = traffic(range)
    if (range === '1h') {
      await gate
      const point = data.proxies[0].points[1]
      const { up_bytes, down_bytes, requests } = point
      data.proxies = [{ proxy_id: 2, up_bytes, down_bytes, requests, points: [point] }]
    }
    if (range === '7d') data.proxies.push({ ...data.proxies[0], proxy_id: 91 })
    return route.fulfill({ json: data })
  })
  await page.locator('#proxy-tabs-traffic').click()
  const panel = page.locator('#proxy-traffic')
  const filter = panel.getByRole('combobox', { name: '代理' })
  const chart = panel.getByRole('group', { name: '流量趋势' })
  const totals = panel.locator('dl dd')
  const hk = panel.getByRole('button', { name: 'hk-1' })
  await expect(filter.locator('option[value="2"]')).toHaveText('jp-1')
  await hk.click()
  await expect(filter).toHaveValue('1')
  await expect(totals).toHaveText(['45 MB', '3 MB', '120'])
  await panel.getByRole('button', { name: '近 1 小时' }).click()
  try {
    await expect(panel.getByRole('status')).toHaveText('加载中…')
    await expect(filter).toHaveValue('1')
    await expect(totals).toHaveCount(0)
    await expect(chart).toHaveCount(0)
    await expect(panel.getByRole('row')).toHaveCount(0)
  } finally {
    release()
  }
  await expect(panel.getByText('hk-1 在这段时间没有流量')).toBeVisible()
  await expect(filter.locator('option:checked')).toHaveText('hk-1')
  await page.locator('#proxy-tabs-import').click()
  await page.locator('#px-import-prefix').fill('west')
  await page.getByRole('button', { name: '返回流量' }).click()
  await expect(page.locator('#proxy-tabs-traffic')).toHaveAttribute('aria-selected', 'true')
  await expect(filter).toHaveValue('1')
  await expect(totals).toHaveCount(0)
  await expect(chart).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'jp-1' })).toBeVisible()
  await page.setViewportSize({ width: 320, height: 720 })
  const summary = panel.getByRole('table', { name: '各代理流量' })
  await expect(summary).toContainText('jp-1')
  expect(await summary.evaluate(n => n.scrollWidth - n.parentElement!.clientWidth)).toBeLessThanOrEqual(1)
  await panel.getByRole('button', { name: '查看全部代理' }).click()
  await expect(filter).toHaveValue('')
  await expect(totals).toHaveText(['30 MB', '2 MB', '80'])
  await expect(chart.getByRole('button', { name: '导出全部 CSV' })).toBeVisible()
  await expect(panel.getByText(/每分钟统计一次，保留 7 天/)).toBeVisible()

  await panel.getByRole('button', { name: '近 7 天' }).click()
  await filter.selectOption('91')
  await expect(filter.locator('option:checked')).toHaveText('#91')
  await panel.getByRole('button', { name: '近 24 小时' }).click()
  await expect(panel.getByText('#91 在这段时间没有流量')).toBeVisible()
  await expect(filter.locator('option:checked')).toHaveText('#91')
  await hk.click()
  await expect(filter).toHaveValue('1')
  await hk.click()
  await expect(filter).toHaveValue('')
})

test('代理列表：区分真实 0 B 和未统计，仅非零流量绘制趋势', async ({ page }) => {
  await prepare(page, '/admin/proxies?tab=groups')
  const series = traffic('24h')
  const [active] = series.proxies
  const now = active.points[1].t
  await page.clock.setFixedTime(new Date((now + 60) * 1000))
  active.points[0].t = now - 6 * 3600
  series.proxies.push({
    proxy_id: 3, up_bytes: 0, down_bytes: 0, requests: active.requests,
    points: active.points.map(point => ({ ...point, up_bytes: 0, down_bytes: 0 })),
  })
  const data = [...proxies, { ...proxies[0], id: 3, name: 'zero-bytes', max_keys: null, assigned_keys: 0 }]
  await page.route('**/admin/proxies?*', route => route.fulfill({ json: { data, total: data.length } }))
  await page.route('**/admin/proxies/traffic?*', route => route.fulfill({ json: series }))
  await page.locator('#proxy-tabs-proxies').click()
  const rows = page.locator('#proxy-list').getByRole('row')
  const zero = rows.filter({ hasText: 'zero-bytes' })
  const missing = rows.filter({ hasText: 'jp-1' })
  const line = rows.filter({ hasText: 'hk-1' }).locator('[data-slot=sparkline] polyline')
  await expect(line).toBeVisible()
  const hourly = await line.evaluate((el: SVGPolylineElement) => Array.from(el.points, point => point.y))
  expect(hourly).toHaveLength(24)
  expect(hourly.flatMap((y, i) => y < hourly[0] ? [i] : [])).toEqual([17, 23])
  expect(hourly[23]).toBeLessThan(hourly[17])
  const zeroTotal = zero.locator('button[data-slot=proxy-traffic]')
  await expect(zeroTotal).toBeVisible()
  await expect(zeroTotal).toContainText(/\b0 B\b/, { useInnerText: true })
  await expect(zero.locator('[data-slot=proxy-usage]')).not.toContainText('0', { useInnerText: true })
  await expect(missing.getByText('—', { exact: true })).toBeVisible()
  await expect(zero.locator('[data-slot=sparkline]')).toHaveCount(0)
  await expect(missing.locator('[data-slot=sparkline]')).toHaveCount(0)
})

test('流量：列表带近 24 小时流量；流量页签有上下行合计、趋势图和各代理汇总，换范围重新取数', async ({ page }) => {
  const ranges: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/admin/proxies/traffic') ranges.push(url.searchParams.get('range') ?? '')
  })
  await prepare(page, '/admin/proxies')
  const hk = page.getByRole('row').filter({ hasText: 'hk-1' })
  const total = hk.locator('button[data-slot=proxy-traffic]')
  await expect(total).toContainText('48 MB', { useInnerText: true })
  await expect(total.locator('[data-slot=sparkline]')).toBeVisible()
  await expect(hk).not.toContainText(/45 MB|3 MB/, { useInnerText: true })
  await expect(page.getByRole('row').filter({ hasText: 'jp-1' }).getByText('—', { exact: true })).toBeVisible()
  const tip = page.getByRole('tooltip')
  for (const reveal of ['focus', 'click'] as const) {
    await total[reveal]()
    await expect(tip).toBeVisible()
    await expect(tip).toContainText(/下行\s*45 MB/, { useInnerText: true })
    await expect(tip).toContainText(/上行\s*3 MB/, { useInnerText: true })
    await expect(tip).toContainText(/请求数\s*120\b/, { useInnerText: true })
    await page.keyboard.press('Escape')
    await expect(tip).toBeHidden()
  }

  await page.getByRole('tab', { name: '流量' }).click()
  await expect(page.getByText('下行').first()).toBeVisible()
  await expect(page.getByText('45 MB').first()).toBeVisible()
  await expect(page.getByText('120', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('group', { name: '流量趋势' })).toBeVisible()
  const row = page.getByRole('row').filter({ hasText: 'hk-1' })
  await expect(row).toContainText('48 MB')
  await expect(page.getByText(/订阅渠道（Claude Code 外形）按连接字节统计/)).toBeVisible()
  await page.screenshot({ path: process.env.TRAFFIC_SHOT ?? 'test-results/proxy-traffic.png', fullPage: true })
  await page.getByRole('button', { name: '近 7 天' }).click()
  await expect.poll(() => ranges).toContain('7d')
})
