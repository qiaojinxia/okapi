import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { channelCreatePanel, toModelsStep } from './channel-steps'

// 写操作表单回归（接口桩，不碰数据库）：渠道抽屉的注入字段 / 出站代理 / 额外请求头、
// 门户安全页的会话吊销卡、找回与重置密码页。断言的重点是提交给后端的请求体形状——
// 这些字段后端有写校验用例，但此前没有任何用例证明前端真的把它们按约定形状送出去。

type Json = Record<string, unknown>

/// 通用桩：导航一律回 SPA 壳；未被更具体路由接住的接口只允许 GET，回空列表。
/// 写请求必须由各用例自己注册的路由承接，否则这里会把它当成"意外写入"直接报红。
async function prepare(page: Page, { permissions = ['*'], signedIn = true } = {}) {
  const requests: string[] = []
  await page.addInitScript(
    ({ signedIn }) => {
      if (signedIn) localStorage.setItem('okapi.key', 'interaction-test-key')
      else localStorage.removeItem('okapi.key')
      localStorage.setItem('okapi.lang', 'zh-CN')
    },
    { signedIn },
  )
  await page.route('**/*', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.isNavigationRequest()) {
      await route.fulfill({
        path: fileURLToPath(new URL('../dist/index.html', import.meta.url)),
        contentType: 'text/html',
      })
    } else if (/^\/(api|admin|auth|pay)\//.test(path)) {
      requests.push(`${request.method()} ${path}`)
      expect(request.method(), `未被桩接住的写请求：${path}`).toBe('GET')
      const json: Json =
        path.match(/^\/admin\/channels\/\d+\/usage$/)
          ? { timezone: 'UTC', usage: { window_start: '2026-10-01T00:00:00Z', window_end: '2026-10-02T00:00:00Z', requests: 0, tokens: 0, cost_micro: 0, unknown_cost_requests: 0 }, quotas: [] }
          : path === '/api/me'
          ? {
              user_id: 1,
              key_id: 1,
              group: 'default',
              balance_micro: 10_000_000,
              balance_expires_at: null,
              role: permissions.length ? 100 : 1,
              permissions,
            }
          : path === '/api/notice'
            ? { notice: null }
            : path.startsWith('/admin/settings/')
              ? { value: null }
              : { data: [], next_before: null }
      await route.fulfill({ json })
    } else {
      await route.continue()
    }
  })
  return requests
}

/// 抽屉打开后 30ms 才把焦点送进第一个输入框（`use-modal-focus`）。在那之前 fill 会被这次聚焦
/// 打断，字打进别的框——并行负载下偶发的"display_name 里多了 30.9"就是它。等焦点进了对话框再动手。
async function openedDialog(page: Page) {
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator(':focus')).toHaveCount(1)
  return dialog
}

async function dismissToasts(page: Page) {
  const close = page.getByRole('status').getByRole('button', { name: '关闭', exact: true })
  while ((await close.count()) > 0) {
    await close.first().click()
  }
}

function apiError(status: number, code: string, param?: string) {
  return { status, json: { error: { code, ...(param === undefined ? {} : { param }) } } }
}

const CHANNEL = {
  id: 42,
  name: 'openai-main',
  provider: 'openai',
  api_base: 'https://api.openai.com/v1',
  status: 1,
  priority: 0,
  models: ['gpt-5'],
  keys: [],
  settings: {
    strip_request_fields: ['logit_bias'],
    proxy_url: 'socks5://127.0.0.1:1080',
    extra_headers: { 'OpenAI-Organization': 'org-1' },
  },
  pools: ['default'],
  pool_members: [{ pool_code: 'default', priority_override: null, weight_override: null }],
  cost_milli: 1000,
  last_test: null,
  last_balance: null,
}

test('渠道抽屉：注入字段按 JSON 解析、额外头可改可清、退役的 proxy_url 不回写，保存体只含有值的键；受保护键的 400 以错误码文案提示', async ({ page }) => {
  await prepare(page)
  const patches: Json[] = []
  await page.route('**/admin/channels?*', (route) =>
    route.fulfill({ json: { data: [CHANNEL], total: 1, enabled: 1 } }),
  )
  await page.route('**/admin/channels/42', async (route) => {
    const body = route.request().postDataJSON() as { settings: Json }
    patches.push(body)
    const inject = body.settings.inject_request_fields as Json | undefined
    if (inject && 'model' in inject) {
      await route.fulfill(apiError(400, 'bad_request', 'inject_request_fields'))
    } else {
      await route.fulfill({ json: { ok: true } })
    }
  })

  await page.goto('/admin/channels')
  await page
    .getByRole('row')
    .filter({ hasText: 'openai-main' })
    .getByRole('button', { name: '编辑', exact: true })
    .click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await expect(drawer.getByRole('heading', { name: /编辑渠道/ })).toBeVisible()
  // 行为是该页签的主体内容，默认展开
  await drawer.getByRole('tab', { name: '请求与计费行为' }).click()
  await expect(drawer.locator('#channel-behavior-options')).toHaveAttribute('open', '')

  // 已有配置原样回显；出站代理已改由「接入」页签的出口绑定表达，行为页签不再有代理输入框
  await expect(drawer.locator('#d-proxy')).toHaveCount(0)
  const headerName = drawer.getByPlaceholder('OpenAI-Organization')
  await expect(headerName).toHaveValue('OpenAI-Organization')
  await expect(drawer.getByPlaceholder('org-…')).toHaveValue('org-1')
  // 工具无法转换时：未配置显示缺省「安全」，改成「严格」后随 settings 提交
  await expect(drawer.locator('#d-tool-loss')).toHaveValue('safe')
  await drawer.locator('#d-tool-loss').selectOption('strict')

  // 注入两行：数字按 JSON 解析成 number，带引号的字面量解析成 string
  await drawer.getByRole('button', { name: '添加字段' }).click()
  await drawer.getByPlaceholder('temperature').nth(0).pressSequentially('temperature')
  await expect(drawer.getByPlaceholder('temperature').nth(0)).toBeFocused()
  await expect(drawer.getByPlaceholder('temperature').nth(0)).toHaveValue('temperature')
  await drawer.getByPlaceholder('0.2 or "forced"').nth(0).fill('0.2')
  await drawer.getByRole('button', { name: '添加字段' }).click()
  await drawer.getByPlaceholder('temperature').nth(1).fill('user')
  await drawer.getByPlaceholder('0.2 or "forced"').nth(1).fill('"forced"')

  // 删掉唯一一条额外头：对象为空时键应从 settings 里消失，而不是送一个 {}
  await headerName.locator('..').getByRole('button', { name: '移除 OpenAI-Organization', exact: true }).click()

  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: '已保存' })).toBeVisible()
  expect(patches).toHaveLength(1)
  expect(patches[0].settings).toEqual({
    thinking_to_content: false,
    bill_by_response_model: false,
    strip_request_fields: ['logit_bias'],
    inject_request_fields: { temperature: 0.2, user: 'forced' },
    tool_loss_policy: 'strict',
  })
  expect(patches[0]).toMatchObject({ name: 'openai-main', models: ['gpt-5'], priority: 0 })

  // 受保护键交给后端拒绝：错误码 + param 渲染成可读文案，抽屉保持打开可改
  await drawer.getByRole('button', { name: '添加字段' }).click()
  await drawer.getByPlaceholder('temperature').nth(2).fill('model')
  await drawer.getByPlaceholder('0.2 or "forced"').nth(2).fill('hijack')
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('inject_request_fields')
  await expect(drawer).toBeVisible()
  expect(patches).toHaveLength(2)
  expect((patches[1].settings as Json).inject_request_fields).toEqual({
    temperature: 0.2,
    user: 'forced',
    model: 'hijack',
  })

  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/channels/42', (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
})

test('安全页会话卡：列出会话并标出当前浏览器，单条吊销与全部吊销各打对应端点，空态文案随之出现', async ({ page }) => {
  await prepare(page, { permissions: [] })
  let sessions = [
    { sid: 'sid-current', ip: '203.0.113.7', ua: 'Mozilla/5.0 Chrome/128', created_at: 1_757_000_000, current: true },
    { sid: 'sid-phone', ip: '198.51.100.9', ua: 'okapi-ios/1.0', created_at: 1_756_900_000, current: false },
  ]
  const deletes: string[] = []
  await page.route(/\/api\/me\/sessions(\/[^/?]+)?$/, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET') {
      await route.fulfill({ json: { data: sessions } })
      return
    }
    expect(request.method()).toBe('DELETE')
    deletes.push(path)
    if (path === '/api/me/sessions') {
      sessions = []
    } else {
      const sid = decodeURIComponent(path.slice('/api/me/sessions/'.length))
      sessions = sessions.filter((s) => s.sid !== sid)
    }
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/portal/security')
  // Card > CardHeader > h3：从标题上溯两层拿到卡片根，空态与列表态都稳定
  const card = page.getByRole('heading', { name: '有效登录会话' }).locator('xpath=../..')
  await expect(card.getByRole('listitem')).toHaveCount(2)
  const current = card.getByRole('listitem').filter({ hasText: '203.0.113.7' })
  await expect(current.getByText('当前浏览器')).toBeVisible()
  await expect(card.getByRole('listitem').filter({ hasText: '198.51.100.9' }).getByText('当前浏览器')).toHaveCount(0)

  await card.getByRole('link', { name: '查看全部会话' }).click()
  await expect(page).toHaveURL(/profile\?tab=signins#profile-sessions$/)
  await card.getByRole('listitem').filter({ hasText: '198.51.100.9' }).getByRole('button', { name: '吊销', exact: true }).click()
  const revokeDialog = page.getByRole('alertdialog')
  await expect(revokeDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
  await revokeDialog.getByRole('button', { name: '吊销', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: '已吊销该会话' })).toBeVisible()
  await expect(card.getByRole('listitem')).toHaveCount(1)
  expect(deletes).toEqual(['/api/me/sessions/sid-phone'])

  await card.getByRole('button', { name: '吊销全部会话' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '吊销全部会话', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: '已吊销全部 web 会话' })).toBeVisible()
  await expect(card.getByText(/没有有效的 web 会话/)).toBeVisible()
  await expect(card.getByRole('button', { name: '吊销全部会话' })).toHaveCount(0)
  expect(deletes).toEqual(['/api/me/sessions/sid-phone', '/api/me/sessions'])

  await page.route(/\/api\/me\/sessions(\/[^/?]+)?$/, async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        json: {
          data: [
            { sid: 'sid-current', ip: '203.0.113.7', ua: 'Mozilla/5.0 Chrome/128', created_at: 1_757_000_000, current: true },
          ],
        },
      })
      return
    }
    await route.fulfill(apiError(500, 'internal_error'))
  })
  await page.reload()
  await page.getByRole('heading', { name: '有效登录会话' }).locator('xpath=../..').getByRole('button', { name: '吊销', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '吊销', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
})

test('找回密码：登录页链接带上已填邮箱，提交体含邮箱与语言，成功态不暴露账号存在性，未配 SMTP 给站长向文案', async ({ page }) => {
  await prepare(page, { signedIn: false })
  const posts: Json[] = []
  let smtpConfigured = true
  await page.route('**/auth/password/forgot', async (route) => {
    posts.push(route.request().postDataJSON() as Json)
    if (smtpConfigured) await route.fulfill({ json: { ok: true } })
    else await route.fulfill(apiError(501, 'smtp_not_configured'))
  })

  await page.goto('/')
  await page.getByRole('button', { name: /邮箱登录/ }).click()
  await page.locator('#email').fill('who@ok.test')
  await page.getByRole('link', { name: '忘记密码？' }).click()
  await expect(page).toHaveURL(/\/forgot-password\?email=who(%40|@)ok\.test$/)
  const email = page.locator('#forgot-email')
  await expect(email).toHaveValue('who@ok.test')

  const send = page.getByRole('button', { name: '发送重置链接' })
  await email.fill('not-an-email')
  await expect(send).toBeDisabled()
  await email.fill('who@ok.test')
  await send.click()
  const sent = page.getByRole('status').filter({ hasText: 'who@ok.test' })
  await expect(sent).toBeVisible()
  await expect(sent).toContainText('30 分钟')
  expect(posts).toEqual([{ email: 'who@ok.test', lang: 'zh-CN' }])

  smtpConfigured = false
  await page.goto('/forgot-password')
  await page.locator('#forgot-email').fill('who@ok.test')
  await page.getByRole('button', { name: '发送重置链接' }).click()
  await expect(page.getByRole('alert')).toContainText('尚未配置邮件服务')
  expect(posts).toHaveLength(2)

  await page.route('**/auth/password/forgot', (route) => route.fulfill(apiError(500, 'internal_error')))
  await page.getByRole('button', { name: '发送重置链接' }).click()
  await expect(page.getByRole('alert')).toContainText('服务内部错误')
})

test('用户工作区：快改转完整管理、跨分区独立保存，换对象和离开有保护', async ({ page }) => {
  const requests = await prepare(page)
  const data = ['alice', 'alina'].map((username, i) => ({ id: 7 + i, username, email: null, role: 1, status: 1, balance_micro: 5000000, admin_role_id: null, price_multiplier: '1' }))
  await page.route('**/admin/users?*', route => route.request().isNavigationRequest()
    ? route.fallback() : route.fulfill({ json: { total: 12, data } }))
  await page.route(/\/admin\/users\/[78]\/overview$/, route => {
    const user = data.find(row => route.request().url().endsWith(`/${row.id}/overview`))
    return route.fulfill({ json: { user, groups: [], keys: [] } })
  })
  await page.route('**/admin/users/*/usage?*', route => route.fulfill({ json: { days: 7, stats_available: true, daily: [], by_model: [], ledger: [] } }))
  const bodies: Json[] = []
  const keys: (string | undefined)[] = []
  await page.route('**/admin/users/7/credit', route => {
    const req = route.request()
    keys.push(req.headers()['idempotency-key'])
    bodies.push(req.postDataJSON())
    return bodies.length === 1 ? route.fulfill(apiError(500, 'internal_error')) : route.fulfill({ json: { balance_after_micro: 3750000 } })
  })
  await page.goto('/admin/users?q=ali&page=2')
  const alice = page.getByRole('row').filter({ hasText: 'alice' })
  const alina = page.getByRole('row').filter({ hasText: 'alina' })
  const quick = page.getByRole('dialog')
  await alice.locator('[data-slot="user-quick-balance"]').click()
  await expect(quick.locator('#multiplier')).toHaveCount(0)
  await quick.locator('#amt').fill('-1.25')
  await quick.locator('#reason').fill('invoice-7')
  const check = page.getByRole('alertdialog')
  await quick.getByRole('button', { name: '入账', exact: true }).click()
  await expect(check).toContainText('alice (#7)')
  await expect(check).toContainText('US$1.25')
  await check.getByRole('button', { name: '取消' }).click()
  expect(bodies).toHaveLength(0)
  await quick.getByRole('button', { name: '进入用户管理' }).click()
  const work = page.locator('[data-slot="user-workspace"]')
  const tab = (name: string) => work.getByRole('tab', { name, exact: true })
  await expect(quick).toHaveCount(0)
  await expect(tab('余额与倍率')).toHaveAttribute('aria-selected', 'true')
  await expect(work.locator('#amt')).toHaveValue('-1.25')
  await work.locator('#multiplier').fill('0.88')
  await tab('角色').click()
  await work.locator('#role').selectOption('10')
  await work.getByRole('button', { name: '应用角色' }).click()
  await expect(check).toContainText('alice (#7)')
  await check.getByRole('button', { name: '取消' }).click()
  await tab('余额与倍率').click()
  for (let i = 0; i < 2; i++) {
    await expect(work.locator('#reason')).toHaveValue('invoice-7')
    await expect(work.locator('#amt')).toHaveValue('-1.25')
    await work.getByRole('button', { name: '入账', exact: true }).click()
    await check.getByRole('button', { name: '确认扣减' }).click()
    if (!i) await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  }
  await expect(work.locator('#amt')).toHaveValue('')
  expect(keys[0]).toBeTruthy()
  expect(keys[0]).toEqual(keys[1])
  expect(bodies).toEqual(Array(2).fill({ amount_micro: -1250000, reason: 'invoice-7' }))
  await expect(work.locator('#multiplier')).toHaveValue('0.88')
  await expect(work.locator('[data-slot="tab-dirty"]')).toHaveCount(2)
  await page.getByRole('button', { name: '返回列表' }).click()
  await expect(page.locator('#u-search')).toHaveValue('ali')
  await expect(page).toHaveURL(/page=2/)
  await alina.getByRole('button', { name: '管理' }).click()
  await check.getByRole('button', { name: '取消' }).click()
  await page.getByRole('tab', { name: /alice/ }).click()
  await tab('角色').click()
  await expect(work.locator('#role')).toHaveValue('10')
  await work.getByRole('link', { name: /近 7 天调用明细/ }).click()
  await check.getByRole('button', { name: '取消' }).click()
  await page.getByRole('button', { name: '返回列表' }).click()
  await alina.locator('[data-slot="user-quick-price"]').click()
  await check.getByRole('button', { name: '放弃修改' }).click()
  await expect(quick).toContainText('alina')
  await expect(quick.locator('#multiplier')).toHaveValue('1')
  await expect(quick.locator('#amt')).toHaveCount(0)
  expect(requests.filter(r => !r.startsWith('GET'))).toEqual([])
})

test('用户工作区：只读账号能看订阅，不显示不可用的操作或请求无权访问的资料', async ({ page }) => {
  const requests = await prepare(page, { permissions: ['user.read'] })
  await page.route('**/admin/users?*', route => route.fulfill({ json: { total: 1, data: [{ id: 8, username: 'alina', role: 1, status: 1, price_multiplier: '1', balance_micro: 0 }] } }))
  await page.route('**/admin/users/8/subscription', route => route.fulfill({ json: { subscription: null, history: [] } }))
  await page.goto('/admin/users')
  await expect(page.locator('[data-slot^="user-quick-"]')).toHaveCount(0)
  await page.getByRole('row').filter({ hasText: 'alina' }).getByRole('button', { name: '管理' }).click()
  const work = page.locator('[data-slot="user-workspace"]')
  await expect(work.getByText('当前没有激活的订阅。')).toBeVisible()
  await expect(work.getByRole('tab')).toHaveCount(1)
  await expect(work.locator('input, select')).toHaveCount(0)
  await expect(work.getByRole('link', { name: /调用明细/ })).toHaveCount(0)
  expect(requests.filter(r => /\/(roles|overview|plans|usage|groups)$/.test(r))).toEqual([])
})

test('用户工作区：入账按 USD 输入换成 micro 整数，系数按字符串提交并前置校验，分组全量按顺序定优先级，封禁经确认框', async ({ page }) => {
  await prepare(page)
  const posts: { path: string; body: Json }[] = []
  let status = 1
  let creditFail = false
  let manageFail = false
  let multiplierFail = false
  let groupsFail = false
  const overview = () => ({
    user: { id: 7, username: 'alice', role: 1, status, balance_micro: 5_000_000, price_multiplier: '1' },
    groups: [{ code: 'default', priority: 1 }],
    keys: [],
  })
  await page.route('**/admin/users?*', (route) =>
    route.fulfill({
      json: {
        total: 1,
        data: [{ id: 7, username: 'alice', email: 'alice@ok.test', role: 1, status: 1, balance_micro: 5_000_000, admin_role_id: null, price_multiplier: '1' }],
      },
    }),
  )
  await page.route('**/admin/users/7/overview', (route) => route.fulfill({ json: overview() }))
  await page.route('**/admin/users/7/usage?*', (route) =>
    route.fulfill({ json: { days: 7, stats_available: false, daily: [], by_model: [], ledger: [] } }),
  )
  await page.route(/\/admin\/users\/7\/(credit|multiplier|groups|manage)$/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const body = route.request().postDataJSON() as Json
    if (path.endsWith('/credit') && creditFail) {
      await route.fulfill(apiError(500, 'internal_error'))
      return
    }
    if (path.endsWith('/multiplier') && multiplierFail) {
      await route.fulfill(apiError(500, 'internal_error'))
      return
    }
    if (path.endsWith('/groups') && groupsFail) {
      await route.fulfill(apiError(500, 'internal_error'))
      return
    }
    if (path.endsWith('/manage') && manageFail) {
      await route.fulfill(apiError(500, 'internal_error'))
      return
    }
    posts.push({ path, body })
    if (path.endsWith('/credit')) {
      await route.fulfill({ json: { balance_after_micro: 5_000_000 + Number(body.amount_micro) } })
      return
    }
    if (path.endsWith('/manage') && body.action === 'ban') status = 2
    if (path.endsWith('/manage') && body.action === 'unban') status = 1
    await route.fulfill({ json: path.endsWith('/groups') ? { ok: true, keys_reset: 2 } : { ok: true } })
  })

  await page.goto('/admin/users')
  await page.getByRole('row').filter({ hasText: 'alice' }).getByRole('button', { name: '管理', exact: true }).click()
  const drawer = page.locator('[data-slot="user-workspace"]')
  await expect(drawer.getByRole('heading', { name: '用户 #7' })).toBeVisible()

  // 余额：界面填 USD，提交 micro 整数；浮点边界值也必须落到整数
  await drawer.getByRole('tab', { name: '余额与倍率', exact: true }).click()
  const credit = drawer.getByRole('button', { name: '入账', exact: true })
  await expect(credit).toBeDisabled()
  await drawer.locator('#amt').fill('12.34')
  await drawer.locator('#reason').fill('refund ticket 42')
  await credit.click()
  await page.getByRole('alertdialog').getByRole('button', { name: /^确认(入账|扣减)$/ }).click()
  await expect(page.getByRole('status').filter({ hasText: '入账后余额' })).toBeVisible()
  await expect(drawer.locator('#amt')).toHaveValue('')
  await drawer.locator('#amt').fill('0.29')
  await credit.click()
  await page.getByRole('alertdialog').getByRole('button', { name: /^确认(入账|扣减)$/ }).click()
  await expect(page.getByRole('status').filter({ hasText: '入账后余额' })).toHaveCount(2)
  // 写不成金额的不放行：`Number('1e3')` 是 1000、`Number('abc')` 兜成 0，以前都会照发
  for (const junk of ['1e3', 'abc', '1.0000001', '0', '--1']) {
    await drawer.locator('#amt').fill(junk)
    await expect(credit, junk).toBeDisabled()
  }
  await drawer.locator('#amt').fill('-2.5')
  await credit.click()
  await page.getByRole('alertdialog').getByRole('button', { name: /^确认(入账|扣减)$/ }).click()
  // 成功后清空输入框
  await expect(drawer.locator('#amt')).toHaveValue('')
  expect(posts.filter((p) => p.path.endsWith('/credit')).map((p) => p.body)).toEqual([
    { amount_micro: 12_340_000, reason: 'refund ticket 42' },
    { amount_micro: 290_000, reason: 'refund ticket 42' },
    { amount_micro: -2_500_000, reason: 'refund ticket 42' },
  ])

  creditFail = true
  await drawer.locator('#amt').fill('1')
  await credit.click()
  await page.getByRole('alertdialog').getByRole('button', { name: /^确认(入账|扣减)$/ }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  creditFail = false

  // 个人系数：十进制字符串原样提交（计费链路不吃浮点）；负数 / 未改动不放行
  const multiplier = drawer.locator('#multiplier')
  const saveMultiplier = drawer.getByRole('button', { name: '保存', exact: true })
  await expect(saveMultiplier).toBeDisabled()
  await multiplier.fill('-1')
  await expect(saveMultiplier).toBeDisabled()
  await multiplier.fill('0.8')
  await saveMultiplier.click()
  await expect(page.getByRole('status').filter({ hasText: '已保存' })).toBeVisible()
  expect(posts.find((p) => p.path.endsWith('/multiplier'))?.body).toEqual({ multiplier: '0.8' })

  multiplierFail = true
  await multiplier.fill('0.9')
  await saveMultiplier.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  multiplierFail = false

  // 分组：全量覆盖，先出现的优先级高
  await page.route('**/admin/groups', (route) => route.fulfill({ json: { data: [
    { group_code: 'default', group_ratio: '1', description: '默认分组', self_select: false },
    { group_code: 'vip', group_ratio: '0.85', description: 'VIP', self_select: false },
    { group_code: 'draft', group_ratio: '1', description: '草稿', self_select: false, published: false },
  ] } }))
  await drawer.getByRole('tab', { name: '分组', exact: true }).click()
  const groupSearch = drawer.getByRole('combobox', { name: '添加系统分组' })
  // 还没发布的分组：选项里标出来，选了也不加进去（后端会 409 拒绝）
  await groupSearch.fill('draft')
  await drawer.getByRole('option', { name: /draft.*未发布/ }).click()
  await expect(page.getByText('draft 还没发布：先到「模型定价」发布一次定价，再分配给用户。')).toBeVisible()
  await expect(drawer.getByRole('list', { name: /已选分组/ }).getByText('draft', { exact: true })).toHaveCount(0)
  await groupSearch.fill('vip')
  await drawer.getByRole('option', { name: /vip/ }).click()
  const groupsSaved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/groups'))
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await groupsSaved
  await expect(page.getByText('已保存；2 把绑在其他分组上的密钥已改回跟随分组。')).toBeVisible()
  expect(posts.find((p) => p.path.endsWith('/groups'))?.body).toEqual({
    groups: [
      { group_code: 'default', priority: 2 },
      { group_code: 'vip', priority: 1 },
    ],
  })

  groupsFail = true
  await expect(drawer.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await groupSearch.fill('vip')
  await drawer.getByRole('option', { name: /vip/ }).click()
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  groupsFail = false

  // 封禁：会吊销全部令牌，必须过确认框；成功后按钮翻成解封
  await drawer.getByRole('tab', { name: '用户动作', exact: true }).click()
  await drawer.getByRole('button', { name: '封禁', exact: true }).click()
  expect(posts.some((p) => p.path.endsWith('/manage'))).toBe(false)
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: '取消', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(confirm).toBeHidden()
  await expect(drawer).toBeVisible()
  expect(posts.some((p) => p.path.endsWith('/manage'))).toBe(false)
  await drawer.getByRole('button', { name: '封禁', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(confirm).toBeHidden()
  await expect(drawer).toBeVisible()
  await drawer.getByRole('button', { name: '封禁', exact: true }).click()
  await confirm.getByRole('button', { name: '封禁', exact: true }).click()
  await expect(drawer.getByRole('button', { name: '解封', exact: true })).toBeVisible()
  expect(posts.filter((p) => p.path.endsWith('/manage')).map((p) => p.body)).toEqual([{ action: 'ban' }])

  await drawer.getByRole('button', { name: '解封', exact: true }).click()
  await expect(drawer.getByRole('button', { name: '封禁', exact: true })).toBeVisible()
  await drawer.getByRole('button', { name: '提为管理员', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '提为管理员', exact: true }).click()
  await drawer.getByRole('button', { name: '降为普通用户', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '降为普通用户', exact: true }).click()

  manageFail = true
  await drawer.getByRole('button', { name: '封禁', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '封禁', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  manageFail = false

  await drawer.getByRole('button', { name: '软删除', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click()
  expect(posts.filter((p) => p.path.endsWith('/manage')).map((p) => p.body)).toEqual([
    { action: 'ban' },
    { action: 'unban' },
    { action: 'promote' },
    { action: 'demote' },
    { action: 'delete' },
  ])
})

// 删掉中间一行后，点过的删除键随整行消失：曾以下标作 key，后一行接过那个已聚焦的删除键，
// 紧接着按回车（或继续打字）就落到了另一行上。
test('渠道抽屉键值行：删掉中间一行后剩余行与焦点都不串行，保存体只剩首尾两行', async ({ page }) => {
  await prepare(page)
  const patches: Json[] = []
  await page.route('**/admin/channels?*', (route) => route.fulfill({ json: { data: [CHANNEL], total: 1, enabled: 1 } }))
  await page.route('**/admin/channels/42', async (route) => {
    patches.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/admin/channels')
  await page.getByRole('row').filter({ hasText: 'openai-main' }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '请求与计费行为' }).click()

  const headerNames = drawer.getByPlaceholder('OpenAI-Organization')
  // 头名带首尾空格：输入框保留原样，提交时去掉（后端按原样校验 HeaderName，带空格会 400）
  for (const [name, value] of [['X-B', 'b'], [' X-C ', 'c']]) {
    await drawer.getByRole('button', { name: '添加请求头' }).click()
    await headerNames.last().fill(name)
    await drawer.getByPlaceholder('org-…').last().fill(value)
  }
  await headerNames.nth(1).locator('..').getByRole('button', { name: '移除 X-B', exact: true }).click()
  await page.keyboard.press('Enter')
  await expect(headerNames).toHaveCount(2)
  expect(await headerNames.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual(['OpenAI-Organization', ' X-C '])

  const fieldNames = drawer.getByPlaceholder('temperature')
  for (const [name, value] of [['a', '1'], ['b', '2'], ['c', '3']]) {
    await drawer.getByRole('button', { name: '添加字段' }).click()
    await fieldNames.last().fill(name)
    await drawer.getByPlaceholder('0.2 or "forced"').last().fill(value)
  }
  await fieldNames.nth(1).locator('..').getByRole('button', { name: '移除 b', exact: true }).click()
  await page.keyboard.press('Enter')
  await expect(fieldNames).toHaveCount(2)
  expect(await fieldNames.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual(['a', 'c'])

  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => patches.length).toBe(1)
  const settings = (patches[0] as { settings: Json }).settings
  expect(settings.extra_headers).toEqual({ 'OpenAI-Organization': 'org-1', 'X-C': 'c' })
  expect(settings.inject_request_fields).toEqual({ a: 1, c: 3 })
})

test('模型抽屉档位行：删掉中间一档后倍率不串到别的档位，保存体只剩首尾两档', async ({ page }) => {
  await prepare(page)
  const posts: Json[] = []
  const model = {
    model_name: 'gpt-5', vendor: 'OpenAI', status: 1, pricing_mode: 'ratio',
    model_ratio: '1', completion_ratio: '1', cache_ratio: null, cache_write_ratio: null, tier_expr: null,
    audio_ratio: null, audio_completion_ratio: null, image_ratio: null, per_call_price_micro: null, fallback_models: [],
  }
  await page.route('**/admin/models?*', (route) => route.fulfill({ json: { data: [model], total: 1, unpriced: 0 } }))
  await page.route('**/admin/models', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/admin/pricing')
  await page.getByRole('row').filter({ hasText: 'gpt-5' }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="model-workspace"]')
  await drawer.locator('#model-advanced-section > summary').click()
  await drawer.locator('[role=tab][aria-controls=model-tiers-section]').click()
  const names = drawer.getByLabel('档位名', { exact: true })
  const ratios = drawer.getByLabel('命中倍率', { exact: true })
  for (const [name, ratio] of [['flex', '0.5'], ['batch', '0.6'], ['priority', '2']]) {
    await drawer.getByRole('button', { name: '添加档位' }).click()
    await names.last().fill(name)
    await ratios.last().fill(ratio)
  }
  await names.nth(1).locator('../..').getByRole('button', { name: '删除', exact: true }).click()
  await page.keyboard.press('Enter')
  await expect(names).toHaveCount(2)
  expect(await names.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual(['flex', 'priority'])
  expect(await ratios.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual(['0.5', '2'])
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => posts.length).toBe(1)
  expect(posts[0]).toMatchObject({ tier_ratios: { flex: '0.5', priority: '2' } })
})

test('模型定价抽屉：倍率轴按十进制字符串提交，空档位行被过滤，阶梯表达式与降级链显式回传', async ({ page }) => {
  await prepare(page)
  const posts: Json[] = []
  const gpt5 = {
    model_name: 'gpt-5', vendor: 'OpenAI', status: 1, pricing_mode: 'ratio',
    model_ratio: '1.25', completion_ratio: '8', cache_ratio: '0.1', cache_write_ratio: null, tier_expr: null,
    audio_ratio: null, audio_completion_ratio: null, image_ratio: null, per_call_price_micro: null,
    fallback_models: ['gpt-4o-mini'],
  }
  await page.route('**/admin/models?*', (route) => route.fulfill({ json: { data: [gpt5], total: 1, unpriced: 0 } }))
  await page.route('**/admin/models', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/admin/pricing')
  await page.getByRole('row').filter({ hasText: 'gpt-5' }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="model-workspace"]')
  await expect(drawer.getByRole('heading', { name: '编辑 gpt-5' })).toBeVisible()
  await expect(drawer.locator('#m-name')).toHaveValue('gpt-5')
  await expect(drawer.locator('#m-name')).toHaveAttribute('readonly', '')
  await drawer.locator('#model-advanced-section > summary').click()
  await drawer.locator('[role=tab][aria-controls=model-ratio-editor]').click()
  await expect(drawer.locator('#ax-model_ratio')).toHaveValue('1.25')
  await drawer.locator('#ax-model_ratio').fill('1.5')
  await drawer.locator('[role=tab][aria-controls=model-cache-section]').click()
  await expect(drawer.locator('#ax-cache_write_ratio')).toHaveValue('1')
  await drawer.locator('#ax-cache_ratio').fill('0.125')
  await drawer.locator('[role=tab][aria-controls=model-tiers-section]').click()
  await drawer.getByRole('button', { name: '添加档位' }).click()
  await drawer.locator('#tier-0').fill('flex')
  await drawer.locator('#tratio-0').fill('0.5')
  // 第二行只加不填：空档位名不该变成 "" 键
  await drawer.getByRole('button', { name: '添加档位' }).click()
  const saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/models'))
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await saved
  await expect(drawer).toBeHidden()
  expect(posts).toMatchObject([
    {
      model_name: 'gpt-5',
      model_ratio: '1.5',
      completion_ratio: '8',
      cache_ratio: '0.125',
      cache_write_ratio: '1',
      audio_ratio: '1',
      audio_completion_ratio: '1',
      image_ratio: '1',
      tier_ratios: { flex: '0.5' },
      fallback_models: ['gpt-4o-mini'],
      tier_expr: '',
    },
  ])

  // 新建 + 阶梯表：模式提示随表达式切换；空对象显式清除档位。
  await page.getByRole('button', { name: '新建模型' }).click()
  const create = page.locator('[data-slot="model-workspace"]')
  await create.locator('#m-name').fill('my-model')
  await create.locator('#m-pricing-mode').selectOption('tiered')
  await create.locator('#m-tier-expr').fill(' 0:2.5,128000:5 ')
  await expect(create.locator('#m-pricing-mode')).toHaveValue('tiered')
  await page.route('**/admin/models', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await create.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await dismissToasts(page)
  await page.route('**/admin/models', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  const created = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/models'))
  await create.getByRole('button', { name: '保存', exact: true }).click()
  await created
  await expect(create).toBeHidden()
  expect(posts).toHaveLength(2)
  expect(posts[1]).toMatchObject({
    model_name: 'my-model',
    model_ratio: '1',
    completion_ratio: '1',
    cache_ratio: '1',
    cache_write_ratio: '1',
    audio_ratio: '1',
    audio_completion_ratio: '1',
    image_ratio: '1',
    fallback_models: [],
    tier_expr: '0:2.5,128000:5',
  })
  expect(posts[1].tier_ratios).toEqual({})
})

test('套餐工作区：充值模板与订阅两种形态字段互斥，USD 换 micro、天数取整、空值不发键，订阅缺有效期不放行', async ({ page }) => {
  await prepare(page)
  const posts: Json[] = []
  const plans: Json[] = [{
    id: 1, plan_code: 'starter', display_name: 'Starter', kind: 0, grant_micro: 10_000_000, group_code: 'vip',
    balance_valid_days: 90, price_micro: 0, period: null, duration_days: null, sort_order: 5, description: null,
    status: 1, code_count: 3, active_subscribers: 0,
  }]
  await page.route('**/admin/plans?*', (route) => route.fulfill({ json: { data: plans, total: plans.length } }))
  await page.route('**/admin/plans', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { plan_id: 9 } })
  })
  await page.route('**/admin/groups', (route) =>
    route.fulfill({ json: { data: [{ group_code: 'default' }, { group_code: 'vip' }] } }),
  )

  // 编辑既有充值模板：代码锁定、金额回填为 USD，改有效期与分组后提交
  await page.goto('/admin/plans')
  await page.getByRole('row').filter({ hasText: 'starter' }).getByRole('button', { name: '编辑', exact: true }).click()
  const edit = await openedDialog(page)
  await expect(edit.getByRole('heading', { name: '编辑套餐 starter' })).toBeVisible()
  await expect(edit.locator('#p-code')).toBeDisabled()
  await expect(edit.locator('#p-grant')).toHaveValue('10')
  await expect(edit.locator('#p-days')).toHaveValue('90')
  await edit.locator('#p-grant').fill('12.5')
  await edit.locator('#p-days').fill('30.9')
  await edit.locator('#p-group').selectOption('default')
  let saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/plans'))
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await saved
  await expect(edit).toBeHidden()
  expect(posts[0]).toEqual({
    plan_code: 'starter',
    display_name: 'Starter',
    kind: 0,
    grant_micro: 12_500_000,
    group_code: 'default',
    balance_valid_days: 30,
    price_micro: 0,
    sort_order: 5,
  })
  expect('period' in posts[0] || 'duration_days' in posts[0] || 'description' in posts[0]).toBe(false)

  // 新建订阅：切到订阅形态后字段区替换；有效期为空不放行；售价空 = 不售卖（0）
  await page.getByRole('button', { name: '新建套餐' }).click()
  const create = page.locator('[data-slot="plan-workspace"]')
  await create.locator('#p-code').fill('pro-monthly')
  await create.locator('#p-name').fill('Pro')
  await create.getByRole('group', { name: '类型', exact: true }).getByRole('button', { name: '订阅', exact: true }).click()
  await expect(create.locator('#p-grant')).toHaveCount(0)
  await expect(create.locator('#p-quota')).toHaveValue('10')
  const save = create.getByRole('button', { name: '保存', exact: true })
  await create.locator('#p-duration').fill('')
  await expect(create.getByText('订阅必须填写有效期天数。')).toBeVisible()
  await expect(save).toBeDisabled()
  await create.locator('#p-duration').fill('30')
  await create.locator('#p-quota').fill('20')
  await create.getByRole('group', { name: '周期', exact: true }).getByRole('button', { name: '每周', exact: true }).click()
  await expect(create.getByText(/每周重置 .*额度，有效 30 天/)).toBeVisible()
  await create.locator('#p-price').fill('9.99')
  await create.locator('#p-desc').fill('  best value  ')
  await expect(save).toBeEnabled()
  await page.route('**/admin/plans', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await save.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/plans', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/plans'))
  await save.click()
  await saved
  expect(posts[1]).toEqual({
    plan_code: 'pro-monthly',
    display_name: 'Pro',
    kind: 1,
    grant_micro: 20_000_000,
    price_micro: 9_990_000,
    period: 2,
    duration_days: 30,
    sort_order: 0,
    description: 'best value',
  })
  expect('balance_valid_days' in posts[1] || 'group_code' in posts[1]).toBe(false)
})

test('角色工作区：切换语言保留勾选和本人范围，授权确认用名称与原码，保存只发编码', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page)
  const grants: Json[] = []
  const permissions = ['audit.read', 'billing.refund', 'channel.read', 'channel.write', 'user.balance_adjust', 'future.inspect']
  await page.route('**/admin/permissions', route => route.fulfill({ json: { data: permissions } }))
  await page.route('**/admin/roles', route => {
    if (route.request().method() !== 'POST') return route.fallback()
    grants.push(route.request().postDataJSON())
    return route.fulfill({ json: { admin_role_id: 5 } })
  })
  await page.goto('/admin/roles')
  await page.locator('#roles-tabs-create').click()
  const editor = page.locator('[data-slot=role-workspace]')
  await editor.locator('#rcode').fill('ops_local')
  await editor.locator('#rname').fill('运营组')
  await expect(editor.getByRole('heading', { name: '审计日志', exact: true })).toBeVisible()
  await expect(editor.getByRole('checkbox')).toHaveCount(permissions.length)
  await expect(editor).not.toContainText('audit.read')
  await editor.getByRole('checkbox', { name: '查看和导出审计日志' }).check()
  await editor.getByRole('button', { name: '管理渠道与代理（仅本人）' }).click()
  await page.getByRole('button', { name: '语言', exact: true }).click()
  await page.getByRole('menuitem', { name: 'English', exact: true }).click()
  await expect(editor.getByRole('heading', { name: 'Audit logs', exact: true })).toBeVisible()
  await expect(editor.getByRole('checkbox', { name: 'View and export audit logs' })).toBeChecked()
  await expect(editor.getByRole('checkbox', { name: 'Manage channels and proxies', exact: true })).not.toBeChecked()
  await expect(editor.getByRole('button', { name: 'Manage channels and proxies (Own only)' })).toHaveAttribute('aria-pressed', 'true')
  await expect(editor.getByRole('checkbox', { name: 'future.inspect' })).toBeVisible()
  await expect(editor.locator('#rname')).toHaveValue('运营组')
  await editor.getByRole('switch', { name: 'Show permission codes' }).check()
  await expect(editor.locator('aside')).toContainText('channel.write.own')
  await expect(editor.getByText('user.balance_adjust', { exact: true })).toBeVisible()
  expect(await editor.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await editor.getByRole('button', { name: 'Create', exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('Manage channels and proxies (Own only)')
  await expect(dialog).toContainText('channel.write.own')
  expect(grants).toHaveLength(0)
  await dialog.getByRole('button', { name: 'Confirm access', exact: true }).click()
  await expect(editor).toHaveCount(0)
  expect(grants).toEqual([{ role_code: 'ops_local', display_name: '运营组', permissions: ['audit.read', 'channel.write.own'] }])
})

test('角色工作区：摘要不写入，按域核对权限差异，风险授权前取消及提交保留原范围', async ({ page }) => {
  await prepare(page)
  const rows = [{ id: 3, role_code: 'ops', display_name: 'Support', permissions: ['billing.read', 'channel.read.own'] }]
  const posts: Json[] = []
  await page.route('**/admin/roles?*', route => route.fulfill({ json: { data: rows, total: 1 } }))
  await page.route('**/admin/permissions', route => route.fulfill({ json: { data: ['billing.read', 'billing.refund', 'channel.read', 'channel.write'] } }))
  await page.route('**/admin/roles', route => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'GET') return route.fulfill({ json: { data: rows, total: 1 } })
    posts.push(route.request().postDataJSON())
    return route.fulfill({ json: { admin_role_id: 3 } })
  })
  await page.goto('/admin/roles')
  await page.getByRole('button', { name: 'ops', exact: true }).click()
  const summary = page.getByRole('dialog')
  await expect(summary).toContainText('查看渠道与代理（仅本人）')
  await expect(summary.getByRole('checkbox')).toHaveCount(0)
  await summary.getByRole('switch', { name: '显示权限码' }).check()
  await expect(summary).toContainText('channel.read.own')
  await summary.getByRole('button', { name: '配置权限' }).click()
  const editor = page.locator('[data-slot="role-workspace"]')
  await expect(summary).toHaveCount(0)
  await editor.getByRole('checkbox', { name: '查看账单与统计', exact: true }).uncheck()
  await editor.getByRole('checkbox', { name: '处理退款与账单写入异常', exact: true }).check()
  await expect(editor.locator('aside')).toContainText('查看账单与统计')
  await expect(editor.locator('aside')).toContainText('处理退款与账单写入异常')
  await expect(editor.locator('aside')).toContainText('billing.read')
  await expect(editor.locator('aside')).toContainText('billing.refund')
  await page.getByRole('button', { name: '返回列表' }).click()
  await expect(page.getByRole('button', { name: '删除', exact: true })).toBeDisabled()
  await page.getByRole('tab', { name: '新建角色' }).click()
  const check = page.getByRole('alertdialog')
  await check.getByRole('button', { name: '取消' }).click()
  await page.locator('#roles-tabs-edit').click()
  const save = editor.getByRole('button', { name: '保存权限' })
  await save.click()
  await expect(check).toContainText('处理退款与账单写入异常')
  await expect(check).toContainText('billing.refund')
  await expect(check.getByRole('button', { name: '取消' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(save).toBeFocused()
  expect(posts).toEqual([])
  await save.click()
  await check.getByRole('button', { name: '确认授权' }).click()
  await expect(editor).toHaveCount(0)
  expect(posts).toEqual([{role_code:'ops', display_name:'Support', permissions:['channel.read.own', 'billing.refund']}])
  await page.getByRole('tab', { name: '新建角色' }).click()
  await editor.locator('#rcode').fill('ops')
  await editor.getByRole('checkbox', { name: '查看账单与统计' }).check()
  await expect(editor.getByRole('button', { name: '新建', exact: true })).toBeDisabled()
  await expect(editor.getByRole('alert')).toContainText('角色代码已存在')
})

test('角色工作区：非超管仅查看摘要，不请求编辑权限清单', async ({ page }) => {
  const requests = await prepare(page)
  await page.route('**/api/me', route => route.fulfill({ json: { role: 10, user_id: 1, key_id: 1, balance_micro: 0, group: 'default', permissions: ['role.manage'] } }))
  await page.route('**/admin/roles?*', route => route.fulfill({ json: { total: 1, data: [{id: 3, role_code: 'ops', display_name: 'Ops', permissions: ['user.read']}] } }))
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto('/admin/roles')
  const row = page.getByRole('row').filter({ hasText: 'ops' })
  await row.getByRole('button', { name: /权限摘要/ }).click()
  const summary = page.getByRole('dialog')
  await expect(summary).toContainText('查看用户与令牌')
  await summary.getByRole('switch', { name: '显示权限码' }).check()
  await expect(summary).toContainText('user.read')
  await expect(page.getByRole('button', { name: /新建角色|配置权限|删除|编辑/ })).toHaveCount(0)
  expect(requests).not.toContain('GET /admin/permissions')
})

test('权限 P1：侧栏按 anyOf 与 .own 裁剪、角色抽屉切换 .own、解绑自定义角色发 null 并警示全权', async ({ page }) => {
  // 1. 侧栏 anyOf + allowOwnScope：channel.read.own 仅见渠道不见渠道池；pricing.read 见套餐/兑换码；cache.flush 见运维
  await prepare(page)
  await page.route('**/api/me', route => route.fulfill({
    json: { user_id: 2, key_id: 2, role: 10, group: 'default', balance_micro: 0, permissions: ['channel.read.own', 'pricing.read', 'cache.flush'] },
  }))
  await page.goto('/admin')
  const nav = page.locator('aside nav').first()
  await expect(nav.locator('a[href="/admin/channels"]')).toBeVisible()
  await expect(nav.locator('a[href="/admin/pools"]')).toHaveCount(0)
  await expect(nav.locator('a[href="/admin/plans"]')).toBeVisible()
  await expect(nav.locator('a[href="/admin/codes"]')).toBeVisible()
  await expect(nav.locator('a[href="/admin/ops"]')).toBeVisible()
  await expect(nav.locator('a[href="/admin/users"]')).toHaveCount(0)
  await expect(nav.locator('a[href="/admin/settings"]')).toHaveCount(0)

  // 2. RoleDrawer：直接切换 channel.write.own 与 channel.write 互斥
  const rolePosts: Json[] = []
  await page.route('**/api/me', route => route.fulfill({
    json: { user_id: 1, key_id: 1, role: 100, group: 'default', balance_micro: 0, permissions: ['*'] },
  }))
  await page.route('**/admin/roles?*', route => route.fulfill({ json: { total: 0, data: [] } }))
  await page.route('**/admin/permissions', route => route.fulfill({
    json: { data: ['channel.read', 'channel.write'] },
  }))
  await page.route('**/admin/roles', route => {
    if (route.request().method() !== 'POST') return route.fallback()
    rolePosts.push(route.request().postDataJSON())
    return route.fulfill({ json: { admin_role_id: 9 } })
  })
  await page.goto('/admin/roles')
  await page.getByRole('button', { name: '新建角色' }).first().click()
  const editor = page.locator('[data-slot="role-workspace"]')
  await editor.locator('#rcode').fill('ch_owner')
  await editor.locator('#rname').fill('Channel Owner')
  const ownRead = editor.getByRole('button', { name: '查看渠道与代理（仅本人）' })
  const ownWrite = editor.getByRole('button', { name: '管理渠道与代理（仅本人）' })
  const allWrite = editor.getByRole('checkbox', { name: '管理渠道与代理', exact: true })
  await allWrite.check()
  await ownWrite.click()
  await expect(ownWrite).toHaveAttribute('aria-pressed', 'true')
  await expect(allWrite).not.toBeChecked()
  await ownRead.click()
  const savedRole = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/admin/roles'))
  await editor.getByRole('button', { name: '新建', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '确认授权' }).click()
  await savedRole
  expect([...(rolePosts[0].permissions as string[])].sort()).toEqual(['channel.read.own', 'channel.write.own'])

  // 3. RoleSection：解绑自定义角色时（admin role=10）弹出全权警告并显式发送 null
  const assignBodies: Json[] = []
  await page.route('**/admin/users?*', route => route.fulfill({
    json: { total: 1, data: [{ id: 8, username: 'bob', email: null, role: 10, status: 1, balance_micro: 0, admin_role_id: 9, price_multiplier: '1' }] },
  }))
  await page.route('**/admin/users/8/overview', route => route.fulfill({
    json: { user: { id: 8, username: 'bob', role: 10, status: 1, balance_micro: 0, price_multiplier: '1' }, groups: [], keys: [] },
  }))
  await page.route('**/admin/users/8/role', route => {
    assignBodies.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto('/admin/users')
  await page.getByRole('row').filter({ hasText: 'bob' }).getByRole('button', { name: '管理', exact: true }).click()
  const userDrawer = page.locator('[data-slot="user-workspace"]')
  await userDrawer.getByRole('tab', { name: '角色', exact: true }).click()
  await userDrawer.getByRole('button', { name: '清空全部', exact: true }).click()
  await userDrawer.getByRole('button', { name: '应用角色' }).click()
  const alert = page.getByRole('alertdialog')
  await expect(alert).toContainText('默认全权访问')
  const assigned = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/admin/users/8/role'))
  await alert.getByRole('button', { name: '应用角色' }).click()
  await assigned
  expect(assignBodies).toEqual([{ admin_role_ids: [] }])
})

test('权限 Batch 2：monitor.read / conversation.read 独立导航、仅读对话不查日志不显示删除、角色模板一键填充', async ({ page }) => {
  await prepare(page)
  let logCalls = 0
  await page.route('**/api/me', route => route.fulfill({
    json: { user_id: 2, key_id: 2, role: 10, group: 'default', balance_micro: 0, permissions: ['monitor.read', 'conversation.read'] },
  }))
  await page.route('**/admin/logs?*', route => {
    logCalls += 1
    return route.fulfill({ json: { data: [] } })
  })
  await page.route('**/admin/conversations?*', route => route.fulfill({
    json: { data: [], backend: 'postgres', clickhouse_enabled: false },
  }))
  await page.goto('/admin/logs')
  const nav = page.locator('aside nav').first()
  await expect(nav.locator('a[href="/admin/monitor"]')).toBeVisible()
  await expect(nav.locator('a[href="/admin/logs"]')).toBeVisible()
  await expect(nav.locator('a[href="/admin/settings"]')).toHaveCount(0)
  await expect(page.getByRole('tab', { name: '对话存档' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: '日志', exact: true })).toHaveCount(0)
  expect(logCalls).toBe(0)

  // 角色模板：点击「客服支持」自动填充代码、展示名并勾选对应权限
  await page.route('**/api/me', route => route.fulfill({
    json: { user_id: 1, key_id: 1, role: 100, group: 'default', balance_micro: 0, permissions: ['*'] },
  }))
  await page.route('**/admin/roles?*', route => route.fulfill({ json: { total: 0, data: [] } }))
  await page.route('**/admin/permissions', route => route.fulfill({
    json: { data: ['billing.read', 'conversation.read', 'user.assist', 'user.read', 'channel.read'] },
  }))
  await page.goto('/admin/roles')
  await page.getByRole('button', { name: '新建角色' }).first().click()
  const editor = page.locator('[data-slot="role-workspace"]')
  await editor.getByRole('button', { name: '客服支持', exact: true }).click()
  await expect(editor.locator('#rcode')).toHaveValue('support_agent')
  await expect(editor.locator('#rname')).toHaveValue('客服支持')
  await expect(editor.getByRole('checkbox', { name: '查看对话内容', exact: true })).toBeChecked()
  await expect(editor.getByRole('checkbox', { name: '查看用户概况与用量', exact: true })).toBeChecked()
  await expect(editor.getByRole('checkbox', { name: '查看渠道与代理', exact: true })).not.toBeChecked()
})

test('角色工作区：权限点来自后端清单、整组切换、无权限不放行、按 code 提交；删除经确认框且 409 以错误码文案提示', async ({ page }) => {
  await prepare(page)
  const posts: Json[] = []
  const deletes: string[] = []
  await page.route('**/admin/permissions', (route) =>
    route.fulfill({ json: { data: ['billing.read', 'billing.refund', 'channel.read', 'channel.write', 'user.read'] } }),
  )
  await page.route('**/admin/roles?*', (route) =>
    route.fulfill({
      json: { data: [{ id: 3, role_code: 'ops_readonly', display_name: 'Ops', permissions: ['billing.read'] }], total: 1 },
    }),
  )
  await page.route('**/admin/roles', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { role_id: 4 } })
  })
  await page.route('**/admin/roles/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    deletes.push(new URL(route.request().url()).pathname)
    await route.fulfill(apiError(409, 'role_in_use'))
  })

  await page.goto('/admin/roles')
  await page.getByRole('button', { name: '新建角色' }).first().click()
  const drawer = page.locator('[data-slot="role-workspace"]')
  const create = drawer.getByRole('button', { name: '新建', exact: true })
  await drawer.locator('#rcode').fill('finance')
  await drawer.locator('#rname').fill('Finance')
  await expect(create).toBeDisabled()
  await expect(drawer.getByText('已选 0 个权限点')).toBeVisible()

  // 整组切换 billing 两项，再单勾一项，再取消其中一项
  const billing = drawer.getByRole('group', { name: '账务与统计', exact: true })
  await billing.getByRole('button', { name: '整组切换' }).click()
  await expect(drawer.getByText('已选 2 个权限点')).toBeVisible()
  await drawer.getByRole('checkbox', { name: '查看渠道与代理', exact: true }).check()
  await drawer.getByRole('checkbox', { name: '处理退款与账单写入异常', exact: true }).uncheck()
  await expect(drawer.getByText('已选 2 个权限点')).toBeVisible()
  await expect(create).toBeEnabled()
  await page.route('**/admin/roles', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await create.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/roles', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { role_id: 4 } })
  })
  const posted = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/roles'))
  await create.click()
  await posted
  await expect(drawer).toBeHidden()
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({ role_code: 'finance', display_name: 'Finance' })
  expect([...(posts[0].permissions as string[])].sort()).toEqual(['billing.read', 'channel.read'])

  // 编辑既有角色：code 锁定、已有权限预勾
  await page.getByRole('row').filter({ hasText: 'ops_readonly' }).getByRole('button', { name: '编辑', exact: true }).click()
  const edit = page.locator('[data-slot="role-workspace"]')
  await expect(edit.getByRole('heading', { name: '编辑角色 ops_readonly' })).toBeVisible()
  await expect(edit.getByRole('button', { name: '保存权限', exact: true })).toBeDisabled()
  await expect(edit.locator('#rcode')).toBeDisabled()
  await expect(edit.getByRole('checkbox', { name: '查看账单与统计', exact: true })).toBeChecked()
  await edit.getByRole('button', { name: '取消', exact: true }).click()

  // 删除：确认框 → DELETE /admin/roles/{code}；后端 409 role_in_use 渲染成可读文案
  await page.getByRole('row').filter({ hasText: 'ops_readonly' }).getByRole('button', { name: '删除', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('删除 ops_readonly？')
  expect(deletes).toHaveLength(0)
  await page.route('**/admin/roles/*', (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await confirm.getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/roles/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    deletes.push(new URL(route.request().url()).pathname)
    await route.fulfill(apiError(409, 'role_in_use'))
  })
  await page.getByRole('row').filter({ hasText: 'ops_readonly' }).getByRole('button', { name: '删除', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('仍有用户绑定')
  expect(deletes).toEqual(['/admin/roles/ops_readonly'])

  await page.route('**/admin/permissions', (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await page.reload()
  await page.getByRole('button', { name: '新建角色' }).click()
  const failed = page.locator('[data-slot="role-workspace"]')
  await expect(failed.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await expect(failed.getByRole('button', { name: '新建', exact: true })).toBeDisabled()
  await page.route('**/admin/permissions', route => route.fulfill({ json: { data: ['billing.read'] } }))
  await failed.getByRole('button', { name: '重试' }).click()
  await expect(failed.getByRole('checkbox', { name: '查看账单与统计' })).toBeVisible()
  await expect(failed.getByRole('button', { name: '重试' })).toHaveCount(0)
})

test('价格分组抽屉：倍率按字符串提交、有序池列表从后端清单添加并可排序、自选开关落体；编辑态分组码只读；内置默认组不可删', async ({ page }) => {
  await prepare(page)
  const posts: Json[] = []
  const groups = [
    { group_code: 'default', group_ratio: '1', description: null, is_default: true, user_count: 12, channel_count: 3, pools: ['default'], self_select: false, rpm_limit: null, rph_limit: null },
    { group_code: 'vip', group_ratio: '0.8', description: 'VIP', is_default: false, user_count: 2, channel_count: 1, pools: ['premium', 'default'], self_select: true, rpm_limit: 60, rph_limit: null },
    { group_code: 'empty', group_ratio: '1', description: null, is_default: false, user_count: 0, channel_count: 0, pools: ['spare'], self_select: false, rpm_limit: null, rph_limit: null, published: false },
  ]
  await page.route('**/admin/groups?*', (route) => route.fulfill({ json: { data: groups, total: groups.length } }))
  await page.route('**/admin/groups', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/admin/pools', (route) =>
    route.fulfill({ json: { data: [{ pool_code: 'default' }, { pool_code: 'premium' }, { pool_code: 'spare' }, { pool_code: 'cold' }] } }),
  )
  // 抽屉里"选了池就地看可达"的详情：members / models / groups 三个数组必须在
  await page.route('**/admin/pools/*', (route) => {
    const code = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() ?? '')
    return route.fulfill({
      json: {
        pool_code: code, description: null, routing_strategy: 'weighted',
        members: [{ channel_id: 1, name: 'openai-main', provider: 'openai', status: 1, priority: 0, priority_override: null, weight_override: null, models: ['gpt-5'], active_keys: 1 }],
        models: ['gpt-5'], groups: [code === 'premium' ? 'vip' : 'default'],
      },
    })
  })

  await page.goto('/admin/groups')
  // 内置默认组的删除按钮禁用：删掉它等于把没配分组的用户全体断供
  await expect(
    page.getByRole('row').filter({ hasText: 'default' }).first().getByRole('button', { name: '删除', exact: true }),
  ).toBeDisabled()

  // 列表"限流"列：两边都不限显示 —；只配了每分钟则另一边显示 ∞
  await expect(page.getByRole('row').filter({ hasText: 'vip' }).getByText('60 / 分 · ∞ / 时')).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: 'vip' }).getByText('可自选')).toBeVisible()
  // 池列按顺序列出整条池列表
  await expect(page.getByRole('row').filter({ hasText: 'vip' }).getByRole('link', { name: 'premium → default', exact: true })).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: 'empty' }).getByText('空池')).toBeVisible()
  // 新建后还没发布定价的分组：标「未发布」，已发布的不标
  await expect(page.getByRole('row').filter({ hasText: 'empty' }).getByText('未发布')).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: 'vip' }).getByText('未发布')).toHaveCount(0)
  // default 行的描述列也是 —，限流列取该行第二个
  await expect(page.getByRole('row').filter({ hasText: 'default' }).first().getByText('—', { exact: true })).toHaveCount(2)

  await page.getByRole('row').filter({ hasText: 'empty' }).getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByRole('alertdialog')).toContainText('删除 empty？')
  await page.route(/\/admin\/groups\/[^/?]+$/, (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route(/\/admin\/groups\/[^/?]+$/, (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    return route.fulfill({ json: { ok: true, requires_publish: false, epoch: 7 } })
  })
  await page.getByRole('row').filter({ hasText: 'empty' }).getByRole('button', { name: '删除', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: '已删除' })).toBeVisible()
  await dismissToasts(page)

  await page.getByRole('row').filter({ hasText: 'vip' }).getByRole('button', { name: '编辑', exact: true }).click()
  const edit = await openedDialog(page)
  await expect(edit.getByRole('heading', { name: '编辑 vip' })).toBeVisible()
  await expect(edit.locator('#g-code')).toHaveAttribute('readonly', '')
  await expect(edit.locator('#g-ratio')).toHaveValue('0.8')
  const poolList = edit.getByRole('list', { name: '池列表（按顺序）' })
  await expect(poolList.getByRole('listitem')).toHaveText([/^1premium/, /^2default/])
  // 首项不能再上移、末项不能再下移；已在列表里的池不再出现在添加下拉里
  await expect(edit.getByRole('button', { name: '上移 premium', exact: true })).toBeDisabled()
  await expect(edit.getByRole('button', { name: '下移 default', exact: true })).toBeDisabled()
  await expect(edit.locator('#g-pool-add option[value="premium"]')).toHaveCount(0)
  await expect(edit.getByRole('switch', { name: '允许用户自选此分组' })).toBeChecked()
  await edit.locator('#g-ratio').fill(' 0.75 ')
  await edit.locator('#g-desc').fill(' VIP tier ')
  // 排序：default 上移到首位 → 添加 spare → 移除 premium → spare 上移，最终 [spare, default]
  await edit.getByRole('button', { name: '上移 default', exact: true }).click()
  await expect(poolList.getByRole('listitem')).toHaveText([/^1default/, /^2premium/])
  await edit.locator('#g-pool-add').selectOption('spare')
  await expect(poolList.getByRole('listitem')).toHaveText([/^1default/, /^2premium/, /^3spare/])
  await edit.getByRole('button', { name: '移除 premium', exact: true }).click()
  await edit.getByRole('button', { name: '上移 spare', exact: true }).click()
  await expect(poolList.getByRole('listitem')).toHaveText([/^1spare/, /^2default/])
  await edit.getByRole('switch', { name: '允许用户自选此分组' }).click()
  // 分组级限流：回显、负数 / 小数挡在提交前（aria-invalid）、清空 = null、整数原样
  await expect(edit.locator('#g-rpm')).toHaveValue('60')
  await expect(edit.locator('#g-rph')).toHaveValue('')
  await edit.locator('#g-rpm').fill('-1')
  await expect(edit.locator('#g-rpm')).toHaveAttribute('aria-invalid', 'true')
  await expect(edit.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await edit.locator('#g-rpm').fill('1.5')
  await expect(edit.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await edit.locator('#g-rpm').fill('')
  await edit.locator('#g-rph').fill(' 1200 ')
  await expect(edit.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
  await page.route('**/admin/groups', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/groups', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const body = route.request().postDataJSON() as Json
    posts.push(body)
    // 具备发布权限的管理员保存分组时增量热生效（requires_publish: false）；无发布权限的草稿角色仍返回 requires_publish: true
    await route.fulfill({ json: { ok: true, requires_publish: body.group_code === 'team-a', epoch: body.group_code === 'team-a' ? null : 8 } })
  })
  const saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/groups'))
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await saved
  await expect(edit).toBeHidden()
  await expect(page.getByRole('status').filter({ hasText: '分组已保存并立即生效' })).toBeVisible()
  await dismissToasts(page)
  // 只钉这几个字段的形状：分组抽屉还在长新字段（如分组级限流），用 toMatchObject 免得每加一列就红
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject(
    { group_code: 'vip', group_ratio: '0.75', description: 'VIP tier', pools: ['spare', 'default'], self_select: false, rpm_limit: null, rph_limit: 1200 },
  )
  // 池列表顺序即语义：原样按排好的顺序提交；单池字段已废弃
  expect(posts[0].pools).toEqual(['spare', 'default'])
  expect(posts[0]).not.toHaveProperty('pool_code')

  await page.getByRole('row').filter({ hasText: 'vip' }).getByRole('button', { name: '编辑', exact: true }).click()
  const reach = await openedDialog(page)
  // 每个池各自就地显示可达摘要
  await expect(reach.getByText(/条启用渠道/)).toHaveCount(2)
  await page.route('**/admin/pools/*', (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'GET') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  // 此前没查过的池详情拉取失败：该项不显示摘要（不留陈旧数据），已缓存的两项照旧
  await reach.locator('#g-pool-add').selectOption('cold')
  const coldItem = reach.getByRole('listitem').filter({ hasText: 'cold' })
  await expect(coldItem).toBeVisible()
  await expect(coldItem.getByText(/条启用渠道/)).toHaveCount(0)
  await expect(reach.getByText(/条启用渠道/)).toHaveCount(2)
  await page.keyboard.press('Escape')

  await page.route('**/admin/groups?*', (route) => route.fulfill({ json: { data: [], total: 0 } }))
  await page.reload()
  await expect(
    page.locator('div.border-dashed').getByText('分组倍率整体作用于该组用户的所有调用，叠在模型倍率之上。'),
  ).toBeVisible()
  await page.locator('div.border-dashed').getByRole('button', { name: '新建分组' }).click()
  await expect(page.getByRole('dialog').getByRole('heading', { name: '新建分组' })).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()

  await page.route('**/admin/groups?*', (route) => route.fulfill({ json: { data: groups, total: groups.length } }))
  await page.reload()

  // 新建：分组码为空不放行；缺省倍率 1、缺省池 default、不可自选
  await page.getByRole('button', { name: '新建分组' }).click()
  const create = await openedDialog(page)
  const save = create.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeDisabled()
  // 分组码会拼进 Redis 键与 `<group>|<channel_id>` 字段：分隔符当场拦下，不等后端 400
  await create.locator('#g-code').fill('team|a')
  await expect(create.getByRole('alert').filter({ hasText: '只能用字母、数字和 _ . -' })).toBeVisible()
  await expect(save).toBeDisabled()
  await create.locator('#g-code').fill('team-a')
  await expect(create.getByRole('alert')).toHaveCount(0)
  await expect(create.locator('#g-ratio')).toHaveValue('1')
  // 新建缺省池列表 [default]；只剩一个池时不能移除
  await expect(create.getByRole('list', { name: '池列表（按顺序）' }).getByRole('listitem')).toHaveText([/^1default/])
  await expect(create.getByRole('button', { name: '移除 default', exact: true })).toBeDisabled()
  const created = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/groups'))
  await save.click()
  await created
  await expect(page.getByRole('status').filter({ hasText: '已保存为草稿' })).toBeVisible()
  expect(posts[1]).toMatchObject({ group_code: 'team-a', group_ratio: '1', description: '', pools: ['default'], self_select: false, rpm_limit: null, rph_limit: null })

  await page.route('**/admin/groups?*', (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'GET') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await page.reload()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await expect(page.getByRole('button', { name: '重试' })).toBeVisible()
})

test('计费规则工作区：按类型只发该类型字段，阈值 USD 换 micro，空范围不发键，时段星期勾选排序；列表上下线与删除提示需发布', async ({ page }) => {
  await prepare(page)
  const posts: Json[] = []
  const toggles: { path: string; body: Json }[] = []
  const deletes: string[] = []
  const rules = [{
    rule_code: 'night-discount', rule_type: 'time_based', priority: 5, enabled: true, valid_from: null, valid_to: null,
    scope: { groups: ['vip'] },
    params: { multiplier: '0.5', start_minute: 0, end_minute: 359, weekdays: [1, 5], stacking_mode: 'exclusive' },
  }]
  await page.route('**/admin/pricing/rules?*', (route) => route.fulfill({ json: { data: rules, total: 1 } }))
  await page.route('**/admin/pricing/rules', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  await page.route(/\/admin\/pricing\/rules\/[^/?]+(\/toggle)?$/, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST') toggles.push({ path, body: request.postDataJSON() as Json })
    else if (request.method() === 'DELETE') deletes.push(path)
    else return route.fallback()
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/admin/rules')
  // 编辑既有时段规则：类型 / 参数 / 星期 / 范围全部回填，code 锁定
  await page.getByRole('row').filter({ hasText: 'night-discount' }).getByRole('button', { name: '编辑', exact: true }).click()
  const edit = page.locator('[data-slot="rule-workspace"]')
  await expect(edit.getByRole('heading', { name: '编辑规则 night-discount' })).toBeVisible()
  await expect(edit.locator('#r-code')).toBeDisabled()
  await expect(edit.locator('#r-type')).toHaveValue('time_based')
  await expect(edit.locator('#r-mult')).toHaveValue('0.5')
  await expect(edit.locator('#r-start')).toHaveValue('0')
  await expect(edit.locator('#r-end')).toHaveValue('359')
  await expect(edit.getByRole('checkbox', { name: '一', exact: true })).toBeChecked()
  await expect(edit.getByRole('checkbox', { name: '五', exact: true })).toBeChecked()
  await expect(edit.locator('#r-stacking')).toHaveValue('exclusive')
  // 再勾周六：提交时按升序
  await edit.getByRole('checkbox', { name: '六', exact: true }).check()
  await edit.locator('#r-end').fill('420')
  await page.route('**/admin/pricing/rules', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/pricing/rules', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  let saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/pricing/rules'))
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await saved
  await expect(edit).toBeHidden()
  expect(posts[0]).toEqual({
    rule_code: 'night-discount',
    rule_type: 'time_based',
    enabled: true, valid_from: null, valid_to: null,
    multiplier: '0.5',
    priority: 5,
    stacking_mode: 'exclusive',
    start_minute: 0,
    end_minute: 420,
    weekdays: [1, 5, 6],
    scope: { groups: ['vip'] },
  })
  expect('min_monthly_tokens' in posts[0] || 'min_monthly_spend_micro' in posts[0]).toBe(false)

  // 新建阶梯量规则：阈值 USD → micro；时段字段不发；空范围三键都不发
  await page.getByRole('button', { name: '新建规则' }).click()
  const create = page.locator('[data-slot="rule-workspace"]')
  await create.locator('#r-type').selectOption('volume')
  await create.locator('#r-code').fill('heavy-users')
  await create.locator('#r-mult').fill('0.85')
  await create.locator('#r-thr').fill('1000000')
  await create.locator('#r-spend').fill('49.99')
  await create.locator('#r-stacking').selectOption('best_for_user')
  await expect(create.locator('#r-start')).toHaveCount(0)
  saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/pricing/rules'))
  await create.getByRole('button', { name: '保存', exact: true }).click()
  await saved
  expect(posts[1]).toEqual({
    rule_code: 'heavy-users',
    rule_type: 'volume',
    enabled: true, valid_from: null, valid_to: null,
    multiplier: '0.85',
    priority: 0,
    stacking_mode: 'best_for_user',
    min_monthly_tokens: 1_000_000,
    min_monthly_spend_micro: 49_990_000,
    scope: {},
  })

  // 列表：上下线打 toggle 端点并提示需发布；删除经确认框
  const toggled = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/toggle'))
  await page.getByRole('row').filter({ hasText: 'night-discount' }).getByRole('button', { name: '停用', exact: true }).click()
  await toggled
  // 前面两次保存也各弹过一次"需发布"，取最新的一条即可
  await expect(page.getByRole('status').filter({ hasText: '需发布定价 epoch' }).last()).toBeVisible()
  expect(toggles).toEqual([{ path: '/admin/pricing/rules/night-discount/toggle', body: { enabled: false } }])

  await page.route(/\/admin\/pricing\/rules\/[^/?]+\/toggle$/, (route) =>
    route.fulfill(apiError(500, 'internal_error')),
  )
  await page.getByRole('row').filter({ hasText: 'night-discount' }).getByRole('button', { name: '停用', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()

  await page.getByRole('row').filter({ hasText: 'night-discount' }).getByRole('button', { name: '删除', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('删除 night-discount？')
  await page.route(/\/admin\/pricing\/rules\/[^/?]+$/, (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await confirm.getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route(/\/admin\/pricing\/rules\/[^/?]+(\/toggle)?$/, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST') toggles.push({ path, body: request.postDataJSON() as Json })
    else if (request.method() === 'DELETE') deletes.push(path)
    else return route.fallback()
    await route.fulfill({ json: { ok: true } })
  })
  await page.getByRole('row').filter({ hasText: 'night-discount' }).getByRole('button', { name: '删除', exact: true }).click()
  const removed = page.waitForRequest((r) => r.method() === 'DELETE' && r.url().includes('/admin/pricing/rules/'))
  await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click()
  await removed
  expect(deletes).toEqual(['/admin/pricing/rules/night-discount'])
})

const SMTP_FIXTURE = {
  host: 'smtp.example.com', port: 587, security: 'starttls', username: 'mailer', password: 'fixture-password',
  from_address: 'no-reply@example.com', from_name: 'Okapi', reply_to: null, extension: { retained: true },
}

async function prepareSmtp(page: Page, initial: unknown = SMTP_FIXTURE) {
  await prepare(page)
  const writes: Json[] = []
  const tests: Json[] = []
  let stored = initial
  let reads = 0
  await page.route('**/admin/settings/smtp', (route) => {
    reads++
    return route.fulfill({ json: { value: stored } })
  })
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'POST') return route.fallback()
    const body = route.request().postDataJSON() as Json
    writes.push(body)
    stored = body.value
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/admin/settings/smtp/test', async (route) => {
    tests.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  return {
    writes, tests, reads: () => reads,
    panel: page.getByRole('tabpanel', { name: '邮件（SMTP）', exact: true }),
    open: async () => {
      await page.goto('/admin/settings')
      await page.getByRole('tab', { name: '邮件（SMTP）', exact: true }).click()
    },
  }
}

test('SMTP 表单：读取完成前不能覆盖配置，失败可重试，格式错误与未配置分别显示', async ({ page }) => {
  const { open, panel, writes, tests } = await prepareSmtp(page)
  let release: () => void = () => undefined
  const pending = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/admin/settings/smtp', async (route) => {
    await pending
    await route.fulfill(apiError(500, 'internal_error'))
  })
  await open()
  try {
    await expect(panel.getByRole('status')).toBeVisible()
    await expect(panel.getByRole('button', { name: '保存', exact: true })).toHaveCount(0)
    await expect(panel.getByRole('textbox')).toHaveCount(0)
  } finally { release() }
  await expect(panel.getByRole('alert')).toContainText('服务内部错误')
  await page.route('**/admin/settings/smtp', (route) => route.fulfill({ json: { value: { host: 42 } } }))
  await panel.getByRole('button', { name: '重试', exact: true }).click()
  await expect(panel.getByRole('alert')).toContainText('邮件配置格式无法识别')
  await expect(panel.getByRole('button', { name: '发送测试邮件' })).toHaveCount(0)
  await page.route('**/admin/settings/smtp', (route) => route.fulfill({ json: { value: null } }))
  await panel.getByRole('button', { name: '重试', exact: true }).click()
  await expect(panel.locator('#smtp-host')).toHaveValue('')
  await expect(panel.getByRole('button', { name: '发送测试邮件' })).toBeDisabled()
  expect(writes).toHaveLength(0)
  expect(tests).toHaveLength(0)
})

test('SMTP 表单：端口原文与默认值分开，加密切换只更新默认提示，自定义端口不被改写', async ({ page }) => {
  const { open, panel, writes } = await prepareSmtp(page)
  await open()
  const port = panel.getByLabel('端口', { exact: true })
  const save = panel.getByRole('button', { name: '保存', exact: true })
  for (const raw of ['70000', '-1', '25.5', '1e3', 'abc']) {
    await port.fill(raw)
    await expect(port).toHaveValue(raw)
    await expect(port).toHaveAttribute('aria-invalid', 'true')
    await expect(port).toHaveAccessibleDescription(/1–65535/)
    await expect(save).toBeDisabled()
    await port.press('Enter')
  }
  expect(writes).toHaveLength(0)
  await port.fill('')
  await expect(port).toHaveValue('')
  await panel.getByRole('button', { name: '隐式 TLS', exact: true }).click()
  await expect(port).toHaveAttribute('placeholder', '465')
  await expect(port).toHaveAccessibleDescription('留空或填 0 使用默认 465')
  await save.click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0]).toEqual({ key: 'smtp', value: { ...SMTP_FIXTURE, port: 0, security: 'tls' } })
  await expect(save).toBeDisabled()
  await port.fill('2525')
  await panel.getByRole('button', { name: '不加密', exact: true }).click()
  await expect(port).toHaveValue('2525')
  await expect(port).toHaveAttribute('placeholder', '25')
  await panel.getByRole('button', { name: '取消', exact: true }).click()
  await expect(port).toHaveValue('')
  await expect(panel.getByRole('button', { name: '隐式 TLS', exact: true })).toHaveAttribute('aria-pressed', 'true')
})

test('SMTP 表单：发件地址就地校验，主机留空可按说明停用，密码与扩展配置保留', async ({ page }) => {
  const { open, panel, writes, tests } = await prepareSmtp(page)
  await open()
  const save = panel.getByRole('button', { name: '保存', exact: true })
  const from = panel.locator('#smtp-from')
  await from.fill('bad-address')
  await expect(from).toHaveAttribute('aria-invalid', 'true')
  await expect(from).toHaveAccessibleDescription('请输入有效的邮箱地址。')
  await expect(save).toBeDisabled()
  await from.fill('sender@example.com')
  const reply = panel.locator('#smtp-reply-to')
  await reply.fill('bad@@reply')
  await expect(reply).toHaveAttribute('aria-invalid', 'true')
  await expect(save).toBeDisabled()
  await panel.getByRole('button', { name: '取消', exact: true }).click()
  await expect(from).toHaveValue(SMTP_FIXTURE.from_address)
  await panel.locator('#smtp-test-to').fill('ops@example.com')
  await expect(panel.getByRole('button', { name: '发送测试邮件' })).toBeEnabled()
  await panel.locator('#smtp-host').fill('')
  await expect(save).toBeEnabled()
  await expect(panel.getByRole('button', { name: '发送测试邮件' })).toBeDisabled()
  await save.click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0]).toEqual({ key: 'smtp', value: { ...SMTP_FIXTURE, host: '' } })
  await expect(panel.locator('#smtp-host')).toHaveValue('')
  await expect(panel.locator('#smtp-pass')).toHaveValue(SMTP_FIXTURE.password)
  await expect(panel.getByRole('button', { name: '发送测试邮件' })).toBeDisabled()
  expect(tests).toHaveLength(0)
})

test('SMTP 表单：发件人预览跟随输入，已有具名回信地址可保留', async ({ page }) => {
  const replyTo = 'Support Team <reply@example.com>'
  const { open, panel, writes } = await prepareSmtp(page, { ...SMTP_FIXTURE, reply_to: replyTo })
  await open()
  const preview = panel.getByRole('note', { name: '收件人看到的发件人', exact: true })
  await expect(preview).toContainText('Okapi')
  await expect(preview).toContainText('no-reply@example.com')
  await panel.locator('#smtp-from-name').fill('平台运营')
  await expect(preview).toContainText('平台运营')
  await panel.locator('#smtp-from').fill('sender@example.com')
  await expect(preview).toContainText('sender@example.com')
  await expect(panel.locator('#smtp-reply-to')).toHaveAttribute('aria-invalid', 'false')
  await panel.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0]).toEqual({ key: 'smtp', value: { ...SMTP_FIXTURE, from_name: '平台运营', from_address: 'sender@example.com', reply_to: replyTo } })
  await panel.locator('#smtp-from-name').fill('')
  await expect(preview).not.toContainText('平台运营')
  await expect(preview).toContainText('sender@example.com')
})

test('SMTP 表单：保存中不可编辑或测试，失败保留草稿，成功回显快照且不被旧读取覆盖', async ({ page }) => {
  const { open, panel, writes, reads, tests } = await prepareSmtp(page)
  let release: () => void = () => undefined
  const pending = new Promise<void>((resolve) => { release = resolve })
  let fail = true
  let attempts = 0
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'POST') return route.fallback()
    attempts++
    if (!fail) return route.fallback()
    await pending
    await route.fulfill(apiError(500, 'internal_error'))
  })
  await open()
  const name = panel.locator('#smtp-from-name')
  await name.fill('Updated sender')
  await panel.getByRole('button', { name: '保存', exact: true }).click()
  try {
    await expect.poll(() => attempts).toBe(1)
    await expect(panel.getByRole('button', { name: '保存', exact: true })).toHaveAttribute('aria-busy', 'true')
    for (const control of await panel.locator('input, button').all()) await expect(control).toBeDisabled()
    await page.getByRole('tab', { name: '通知多路', exact: true }).click()
    await page.getByRole('tab', { name: '邮件（SMTP）', exact: true }).click()
    await expect(name).toHaveValue('Updated sender')
  } finally { release() }
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await expect(name).toBeEnabled()
  await expect(name).toHaveValue('Updated sender')
  fail = false
  await panel.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  await expect(panel.getByRole('button', { name: '取消', exact: true })).toBeDisabled()
  await expect(name).toHaveValue('Updated sender')
  expect(reads()).toBe(1)
  await name.fill('Later draft')
  await panel.getByRole('button', { name: '取消', exact: true }).click()
  await expect(name).toHaveValue('Updated sender')
  expect(tests).toHaveLength(0)
})

test('SMTP 表单：测试按明确点击时的收件人和语言提交，发送中锁定输入，失败可重试', async ({ page }) => {
  const { open, panel, writes, tests } = await prepareSmtp(page)
  let release: () => void = () => undefined
  const pending = new Promise<void>((resolve) => { release = resolve })
  let fail = true
  const attempted: Json[] = []
  await page.route('**/admin/settings/smtp/test', async (route) => {
    attempted.push(route.request().postDataJSON() as Json)
    if (!fail) return route.fallback()
    await pending
    await route.fulfill(apiError(500, 'internal_error'))
  })
  await open()
  const input = panel.locator('#smtp-test-to')
  const send = panel.getByRole('button', { name: '发送测试邮件', exact: true })
  for (const value of ['not-mail', 'a@', 'a@@example.com']) {
    await input.fill(value)
    await expect(send).toBeDisabled()
  }
  await input.fill(' ops@example.com ')
  await send.click()
  try {
    await expect.poll(() => attempted.length).toBe(1)
    expect(attempted[0]).toEqual({ to: 'ops@example.com', lang: 'zh-CN' })
    await expect(send).toHaveAttribute('aria-busy', 'true')
    for (const control of await panel.locator('input, button').all()) await expect(control).toBeDisabled()
  } finally { release() }
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await expect(input).toBeEnabled()
  await expect(input).toHaveValue('ops@example.com')
  fail = false
  await input.press('Enter')
  await expect.poll(() => tests.length).toBe(1)
  expect(attempted).toHaveLength(2)
  await expect(page.getByRole('status').filter({ hasText: '测试邮件已发送至 ops@example.com' })).toBeVisible()
  expect(writes).toHaveLength(0)
})

for (const width of [320, 390, 1280]) test(`SMTP 表单 ${width}px：连接、身份和测试分区，操作区与长内容不溢出`, async ({ page }) => {
  const { open } = await prepareSmtp(page, { ...SMTP_FIXTURE, host: 'long-smtp-host.mail-relay.example.com', from_address: 'no-reply-platform-operations@example.com' })
  await page.setViewportSize({ width, height: 900 })
  await open()
  if (width === 390) {
    await page.getByRole('button', { name: '语言', exact: true }).click()
    await page.getByRole('menuitem', { name: 'English', exact: true }).click()
    await page.evaluate(() => document.documentElement.classList.add('dark'))
  }
  const panel = page.getByRole('tabpanel')
  await expect(panel.getByRole('region')).toHaveCount(3)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  if (width < 768) {
    for (const input of await panel.locator('input').all()) expect((await input.boundingBox())!.height).toBeGreaterThanOrEqual(43.99)
    expect((await panel.getByRole('button', { name: width === 390 ? 'Send test email' : '发送测试邮件', exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44)
  }
  await page.locator('#main-content').getByRole('heading', { level: 1 }).scrollIntoViewIfNeeded()
  await page.screenshot({ path: `test-results/smtp-${width}.png`, fullPage: true, animations: 'disabled' })
})

test('SMTP 卡：单键回显、去空格与 reply_to 空转 null、非法端口保留并提示、测试信按已保存配置发', async ({ page }) => {
  await prepare(page)
  const writes: Json[] = []
  const tests: Json[] = []
  let saved: Json | null = null
  await page.route('**/admin/settings/smtp', (route) => route.fulfill({ json: { value: saved } }))
  await page.route('**/admin/settings/smtp/test', async (route) => {
    tests.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/admin/settings', async (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'POST') return route.fallback()
    const body = route.request().postDataJSON() as { key: string; value: Json }
    writes.push(body)
    if (body.key === 'smtp') saved = body.value
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/admin/settings')
  await page.getByRole('tab', { name: '邮件（SMTP）' }).click()
  const panel = page.getByRole('tabpanel')
  const save = panel.getByRole('button', { name: '保存', exact: true })
  const send = panel.getByRole('button', { name: '发送测试邮件' })
  await expect(save).toBeDisabled()
  await expect(panel.getByText('先保存主机与发件地址')).toBeVisible()
  await expect(send).toBeDisabled()

  await panel.locator('#smtp-host').fill('  smtp.example.com ')
  await panel.locator('#smtp-port').fill('70000')
  await expect(panel.locator('#smtp-port')).toHaveValue('70000')
  await expect(panel.locator('#smtp-port')).toHaveAttribute('aria-invalid', 'true')
  await expect(save).toBeDisabled()
  await panel.locator('#smtp-port').fill('465')
  await panel.getByRole('button', { name: '隐式 TLS', exact: true }).click()
  await panel.locator('#smtp-user').fill(' mailer ')
  await panel.locator('#smtp-pass').fill('s3cret')
  await panel.locator('#smtp-from').fill(' no-reply@example.com ')
  await panel.locator('#smtp-from-name').fill(' Okapi ')
  await panel.locator('#smtp-reply-to').fill('   ')
  const wrote = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/settings'))
  await save.click()
  await wrote
  await expect(page.getByRole('status').filter({ hasText: 'SMTP 设置已保存' })).toBeVisible()
  expect(writes).toEqual([{
    key: 'smtp',
    value: {
      host: 'smtp.example.com', port: 465, security: 'tls', username: 'mailer', password: 's3cret',
      from_address: 'no-reply@example.com', from_name: 'Okapi', reply_to: null,
    },
  }])

  // 保存后草稿清空并回填已提交配置；测试信只能按已保存配置发。
  await expect(save).toBeDisabled()
  await expect(panel.locator('#smtp-host')).toHaveValue('smtp.example.com')
  await expect(panel.getByText('用已保存的配置发一封测试信')).toBeVisible()
  await panel.locator('#smtp-test-to').fill('not-mail')
  await expect(send).toBeDisabled()
  await panel.locator('#smtp-test-to').fill('me@example.com')
  const tested = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/smtp/test'))
  await send.click()
  await tested
  await expect(page.getByRole('status').filter({ hasText: '测试邮件已发送至 me@example.com' })).toBeVisible()
  expect(tests).toEqual([{ to: 'me@example.com', lang: 'zh-CN' }])

  await page.route('**/admin/settings/smtp/test', (route) => route.fulfill(apiError(500, 'internal_error')))
  await send.click()
  const failures = page.getByRole('alert').filter({ hasText: '服务内部错误' })
  await expect(failures).toHaveCount(1)
  // 关掉这条再触发保存失败：错误提示停留 6s，留着它的话，下面的断言可能在保存请求返回前
  // 就被这条旧提示满足（负载高时则两条同时在，严格模式直接报错）。
  await failures.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(failures).toHaveCount(0)

  // 有未保存草稿时不许发测试信：测的是已保存配置，发了也是误导
  await panel.locator('#smtp-from-name').fill('Okapi Ops')
  await expect(send).toBeDisabled()

  await page.route('**/admin/settings', (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await save.click()
  await expect(failures).toHaveCount(1)
})

test('TOTP 绑定：开始绑定拿 otpauth 与 pending，验证码不足 6 位不放行，错码显示错误并可重试，确认后进入已开启态；无会话时降级提示', async ({ page }) => {
  await prepare(page, { permissions: [] })
  const confirms: Json[] = []
  await page.route('**/auth/totp/enroll', (route) =>
    route.fulfill({ json: { otpauth_url: 'otpauth://totp/Okapi:alice?secret=JBSWY3DPEHPK3PXP&issuer=Okapi', pending: 'pending-blob' } }),
  )
  await page.route('**/auth/totp/confirm', async (route) => {
    const body = route.request().postDataJSON() as { pending: string; code: string }
    confirms.push(body)
    if (body.code === '000000') await route.fulfill(apiError(400, 'totp_invalid'))
    else await route.fulfill({ json: { enabled: true } })
  })

  await page.goto('/portal/security')
  await page.locator('#totp-password').fill('fixture-password')
  await page.getByRole('button', { name: '开始绑定' }).click()
  await expect(page.getByText('otpauth://totp/Okapi:alice?secret=JBSWY3DPEHPK3PXP&issuer=Okapi')).toBeVisible()
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.getByRole('button', { name: '复制 otpauth 链接' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    'otpauth://totp/Okapi:alice?secret=JBSWY3DPEHPK3PXP&issuer=Okapi',
  )
  const code = page.locator('#code')
  const confirm = page.getByRole('button', { name: '确认开启' })
  await code.fill('12345')
  await expect(confirm).toBeDisabled()
  await code.fill('000000')
  await confirm.click()
  await expect(page.getByText('两步验证码错误')).toBeVisible()
  await page.route('**/auth/totp/confirm', (route) => route.fulfill(apiError(500, 'internal_error')))
  await code.fill('111111')
  await confirm.click()
  await expect(page.getByText('服务内部错误')).toBeVisible()
  await page.route('**/auth/totp/confirm', async (route) => {
    const body = route.request().postDataJSON() as { pending: string; code: string }
    confirms.push(body)
    await route.fulfill({ json: { enabled: true } })
  })
  await code.fill('654321')
  await confirm.click()
  // 成功态：卡片切成"已开启"提示（toast 也叫这个名，故按提示正文断言）
  await expect(page.getByText('下次邮箱密码登录时将要求输入验证器上的 6 位数字。')).toBeVisible()
  await expect(code).toHaveCount(0)
  expect(confirms).toEqual([
    { pending: 'pending-blob', code: '000000' },
    { pending: 'pending-blob', code: '654321' },
  ])

  await page.route('**/auth/totp/enroll', (route) => route.fulfill(apiError(500, 'internal_error')))
  await page.reload()
  await page.locator('#totp-password').fill('fixture-password')
  await page.getByRole('button', { name: '开始绑定' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()

  // API Key 单轨登录没有会话 cookie：后端 401 → 引导改用邮箱密码登录，而不是留一个哑按钮
  await page.route('**/auth/totp/enroll', (route) => route.fulfill(apiError(401, 'invalid_api_key')))
  await page.locator('#totp-password').fill('fixture-password')
  await page.getByRole('button', { name: '开始绑定' }).click()
  await expect(page.getByText(/两步验证需邮箱密码登录/)).toBeVisible()
  await expect(page.getByRole('button', { name: '开始绑定' })).toHaveCount(0)
})

test('团队：手机创建居中，Esc 还焦，回车只提交一次，普通成员无管理入口', async ({ page }) => {
  await prepare(page, { permissions: [] })
  await page.setViewportSize({ width: 320, height: 680 })
  const teams = [{ team_id: 6, role: 'member', name: 'Dev', balance_micro: 3000000, member_count: 1 }]
  await page.route('**/api/teams?*', route => route.fulfill({ json: { data: teams, total: 1 } }))
  await page.route('**/api/teams/6/usage', route => route.fulfill({ json: { team_id: 6, balance_micro: 3000000,
    members: [{ member_user_id: 1, username: 'alice', role: 'member', monthly_spend_limit_micro: null, total_spend_micro: 10000, month_spend_micro: 10000 }] } }))
  const creates: Json[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/teams', async route => {
    creates.push(route.request().postDataJSON())
    await gate
    await route.fulfill({ json: { team_id: 7 } })
  })
  await page.goto('/portal/teams')
  const entry = page.getByRole('button', { name: '创建团队', exact: true })
  await expect(page.getByRole('button', { name: 'Dev', exact: true })).toBeVisible()
  await entry.click()
  const modal = page.locator('[data-slot="team-create-dialog"]')
  await expect(modal.locator('#tname')).toBeFocused()
  await expect(modal).toBeInViewport({ ratio: 1 })
  await expect.poll(() => modal.evaluate(el => Math.round(el.getBoundingClientRect().width))).toBe(288)
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  await entry.click()
  await modal.locator('#tname').fill('  Design  ')
  await modal.locator('#tname').press('Enter')
  await expect.poll(() => creates.length).toBe(1)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
  await expect(modal).toBeVisible()
  release()
  await expect(modal).toBeHidden()
  expect(creates).toEqual([{ name: 'Design' }])
  await page.getByRole('button', { name: 'Dev', exact: true }).click()
  const work = page.locator('[data-slot="team-workspace"]')
  await expect(work.getByText('alice')).toBeVisible()
  await expect(work.getByRole('button', { name: /邀请成员|编辑成员/ })).toHaveCount(0)
  await expect(work.getByRole('button', { name: '给自己发团 key' })).toBeEnabled()
  expect(await work.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('团队：建团提交去空格的名字，成员表单把月度上限 USD 换 micro 且空即不限，发团 key 明文只展示一次；无会话时整页降级', async ({ page }) => {
  await prepare(page, { permissions: [] })
  const posts: { path: string; body: Json }[] = []
  let teams: Json[] = []
  const members: Json[] = [
    { member_user_id: 1, username: 'alice', role: 'owner', monthly_spend_limit_micro: null, total_spend_micro: 3_000_000, month_spend_micro: 250_000 },
    { member_user_id: 42, username: 'user-42', role: 'admin', monthly_spend_limit_micro: 19_990_000, total_spend_micro: 0, month_spend_micro: 0 },
  ]
  let teamInvites: Json[] = []
  let nextInviteId = 100
  await page.route('**/api/me/team-invites', (route) => route.fulfill({ json: { data: [] } }))
  await page.route('**/api/teams?*', (route) => route.fulfill({ json: { data: teams, total: teams.length } }))
  await page.route('**/api/teams', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const body = route.request().postDataJSON() as Json
    posts.push({ path: '/api/teams', body })
    teams = [{ team_id: 9, name: body.name, role: 'owner', member_count: 2, monthly_spend_limit_micro: null, balance_micro: 0 }]
    await route.fulfill({ json: { team_id: 9 } })
  })
  await page.route('**/api/teams/9/usage', (route) =>
    route.fulfill({ json: { team_id: 9, balance_micro: 12_500_000, members } }),
  )
  await page.route('**/api/teams/9/invites', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { data: teamInvites } })
    }
    const body = route.request().postDataJSON() as Json
    posts.push({ path: '/api/teams/9/invites', body })
    const id = nextInviteId++
    const hint = typeof body.email === 'string' ? body.email : `#${String(body.user_id)}`
    teamInvites = [
      ...teamInvites,
      {
        invite_id: id,
        invitee_hint: hint,
        role: body.role,
        monthly_spend_limit_micro: body.monthly_spend_limit_micro,
        expires_at: '2026-12-31T00:00:00Z',
        created_at: '2026-12-26T00:00:00Z',
      },
    ]
    await route.fulfill({ json: { invite_id: id, team_id: 9, invitee_hint: hint } })
  })
  await page.route(/\/api\/teams\/9\/(members|keys)$/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const body = route.request().postDataJSON() as Json
    posts.push({ path, body })
    if (path.endsWith('/members')) {
      await route.fulfill({ json: { ok: true } })
    } else {
      await route.fulfill({ json: { api_key: 'sk-okapi-team-plaintext-once' } })
    }
  })

  await page.goto('/portal/teams')
  await expect(page.getByText('还没有团队。创建一个团队，用团钱包给同事统一付费并分账。')).toBeVisible()
  await page.getByRole('button', { name: '创建团队' }).first().click()
  const createDrawer = await openedDialog(page)
  await expect(createDrawer).toHaveAttribute('data-slot', 'team-create-dialog')
  await expect(createDrawer.locator('#tname')).toBeFocused()
  const create = createDrawer.getByRole('button', { name: '创建团队', exact: true })
  await expect(create).toBeDisabled()
  await createDrawer.locator('#tname').fill('团'.repeat(17))
  await expect(create).toBeDisabled()
  await expect(createDrawer).toContainText('48 字节')
  await createDrawer.locator('#tname').fill('  Data Team ')
  await page.route('**/api/teams', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await create.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/api/teams', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const body = route.request().postDataJSON() as Json
    posts.push({ path: '/api/teams', body })
    teams = [{ team_id: 9, name: body.name, role: 'owner', member_count: 2, monthly_spend_limit_micro: null, balance_micro: 0 }]
    await route.fulfill({ json: { team_id: 9 } })
  })
  const created = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/teams'))
  await create.click()
  await created
  expect(posts[0]).toEqual({ path: '/api/teams', body: { name: 'Data Team' } })

  await page.getByRole('row').filter({ hasText: 'Data Team' }).getByRole('button', { name: '管理', exact: true }).click()
  const detail = page.locator('[data-slot="team-workspace"]')
  await expect(detail.getByRole('heading', { name: 'Data Team' })).toBeVisible()
  await expect(detail.getByRole('row').filter({ hasText: 'alice' })).toContainText('所有者')
  const openInvite = detail.getByRole('button', { name: '邀请成员' })
  await openInvite.click()
  const member = await openedDialog(page)
  const sendInvite = member.getByRole('button', { name: '发送邀请' })
  await expect(sendInvite).toBeDisabled()
  await member.locator('#muid').fill('bob@example.com')
  await member.locator('#mrole').selectOption('admin')
  await member.locator('#mlimit').fill('19.99')
  await page.route(/\/api\/teams\/9\/invites$/, (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await sendInvite.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route(/\/api\/teams\/9\/invites$/, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { data: teamInvites } })
    }
    const body = route.request().postDataJSON() as Json
    posts.push({ path: '/api/teams/9/invites', body })
    const id = nextInviteId++
    const hint = typeof body.email === 'string' ? body.email : `#${String(body.user_id)}`
    teamInvites = [
      ...teamInvites,
      {
        invite_id: id,
        invitee_hint: hint,
        role: body.role,
        monthly_spend_limit_micro: body.monthly_spend_limit_micro,
        expires_at: '2026-12-31T00:00:00Z',
        created_at: '2026-12-26T00:00:00Z',
      },
    ]
    await route.fulfill({ json: { invite_id: id, team_id: 9, invitee_hint: hint } })
  })
  const invited = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/invites'))
  await sendInvite.click()
  await invited
  expect(posts[1]).toEqual({ path: '/api/teams/9/invites', body: { email: 'bob@example.com', role: 'admin', monthly_spend_limit_micro: 19_990_000 } })
  await expect(detail.getByRole('row').filter({ hasText: 'bob@example.com' })).toContainText('管理员')
  // 提交后表单清空；支持用户 ID 邀请且上限留空 = 不限（null）
  await expect(member).toBeHidden()
  await openInvite.click()
  await expect(member.locator('#muid')).toHaveValue('')
  await member.locator('#muid').fill('43')
  await sendInvite.click()
  await expect(member).toBeHidden()
  await expect.poll(() => posts.length).toBe(3)
  expect(posts[2].body).toEqual({ user_id: 43, role: 'member', monthly_spend_limit_micro: null })

  await page.route(/\/api\/teams\/9\/keys$/, (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await detail.getByRole('button', { name: '给自己发团 key' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route(/\/api\/teams\/9\/(members|keys)$/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const body = route.request().postDataJSON() as Json
    posts.push({ path, body })
    if (path.endsWith('/members')) {
      await route.fulfill({ json: { ok: true } })
    } else {
      await route.fulfill({ json: { api_key: 'sk-okapi-team-plaintext-once' } })
    }
  })
  await detail.getByRole('button', { name: '给自己发团 key' }).click()
  await expect(detail.getByText('sk-okapi-team-plaintext-once')).toBeVisible()
  await expect(detail.getByText('明文仅此一次可见', { exact: false })).toBeVisible()
  await expect(detail.getByRole('button', { name: '给自己发团 key' })).toBeDisabled()
  await detail.getByRole('button', { name: '关闭管理' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  await expect(detail.getByText('sk-okapi-team-plaintext-once')).toBeVisible()
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await detail.getByRole('button', { name: '复制', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('sk-okapi-team-plaintext-once')
  expect(posts[3]).toEqual({ path: '/api/teams/9/keys', body: { name: 'team' } })
  await detail.getByRole('button', { name: '确认已保存密钥' }).click()
  await expect(detail.getByText('sk-okapi-team-plaintext-once')).toHaveCount(0)
  await expect(detail.getByRole('button', { name: '编辑成员 alice' })).toHaveCount(0)
  await detail.getByRole('button', { name: '编辑成员 user-42' }).click()
  await expect(member.locator('#muid')).toBeDisabled()
  await expect(member.locator('#mrole')).toHaveValue('admin')
  await expect(member.locator('#mlimit')).toHaveValue('19.990000')
  await member.locator('#mlimit').fill('-3')
  await expect(member.getByRole('button', { name: '保存' })).toBeDisabled()
  await member.locator('#mlimit').fill('8.25')
  await member.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  await expect(member.locator('#mlimit')).toHaveValue('8.25')
  await page.route('**/api/teams/9/members', route => {
    posts.push({ path: '/api/teams/9/members', body: route.request().postDataJSON() })
    return route.fulfill({ json: { ok: true } })
  })
  await member.getByRole('button', { name: '保存' }).click()
  await expect(member).toHaveCount(0)
  expect(posts[4]).toEqual({ path: '/api/teams/9/members', body: { user_id: 42, role: 'admin', monthly_spend_limit_micro: 8250000 } })
  await page.getByRole('button', { name: '返回列表' }).click()
  await page.getByRole('tab', { name: 'Data Team' }).click()
  await expect(detail.getByText('sk-okapi-team-plaintext-once')).toHaveCount(0)

  await page.route('**/api/teams?*', (route) => route.fulfill(apiError(500, 'internal_error')))
  await page.reload()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await expect(page.getByRole('button', { name: '重试' })).toBeVisible()
  await page.route('**/api/teams?*', route => route.fulfill({ json: { data: teams, total: teams.length } }))
  await page.getByRole('button', { name: '重试' }).click()
  await expect(page.getByRole('row').filter({ hasText: 'Data Team' })).toBeVisible()
  await expect(page.getByRole('button', { name: '重试' })).toHaveCount(0)

  // API Key 单轨登录没有会话：列表 401 → 整页降级提示，不显示空态或哑按钮
  await page.route('**/api/teams?*', (route) => route.fulfill(apiError(401, 'unauthorized')))
  await page.reload()
  await expect(page.getByText(/团队功能需邮箱密码登录/)).toBeVisible()
  await expect(page.getByRole('button', { name: '创建团队' })).toHaveCount(0)
})

async function mockPoolEntries(page: Page) {
  await prepare(page)
  const writes: string[] = []
  const pool = { pool_code: 'sandbox', description: 'preview', routing_strategy: 'priority_weighted', builtin: false, channel_count: 1, group_count: 0, key_count: 0 }
  const empty = { ...pool, pool_code: 'empty', channel_count: 0 }
  const member = { channel_id: 42, name: 'openai-main', provider: 'openai', status: 1, priority: 0, priority_override: null, weight_override: null, models: ['gpt-5'], active_keys: 1 }
  await page.route('**/admin/pools**', route => {
    const request = route.request()
    if (request.isNavigationRequest()) return route.fallback()
    const path = new URL(request.url()).pathname
    if (request.method() !== 'GET') {
      writes.push(`${request.method()} ${path}`)
      return route.fulfill({ json: { ok: true } })
    }
    if (path === '/admin/pools/empty') return route.fulfill({ json: { ...empty, members: [], models: [], groups: [] } })
    if (path === '/admin/pools/sandbox') return route.fulfill({ json: { ...pool, members: [member], models: member.models, groups: [] } })
    return route.fulfill({ json: { total: 2, data: [pool, empty] } })
  })
  return writes
}

test('调度池：空池与成员加载失败分开提示，重试保留快改草稿', async ({ page }) => {
  const writes = await mockPoolEntries(page)
  let failing = true
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/admin/pools/sandbox', async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    if (failing) return route.fulfill(apiError(500, 'internal_error'))
    await pending
    return route.fallback()
  })
  await page.goto('/admin/pools')
  await page.getByRole('button', { name: '成员渠道 · empty' }).click()
  const empty = await openedDialog(page)
  await expect(empty.getByText(/该调度池暂无成员渠道/)).toBeVisible()
  await expect(empty.getByRole('link', { name: '前往渠道页入池' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(empty).toBeHidden()

  await page.getByRole('button', { name: '成员渠道 · sandbox' }).click()
  const quick = await openedDialog(page)
  await expect(quick.getByRole('alert')).toContainText('服务内部错误')
  await expect(quick.locator('[data-slot="empty-state"]')).toHaveCount(0)
  await quick.getByRole('tab', { name: '基础设置' }).click()
  await quick.locator('#pool-desc').fill('保留输入')
  await quick.getByRole('tab', { name: /成员渠道/ }).click()
  failing = false
  await quick.getByRole('button', { name: '重试' }).click()
  await expect(quick.getByRole('status')).toContainText('加载中')
  release()
  await expect(quick.getByRole('link', { name: 'openai-main' })).toBeVisible()
  await expect(quick.getByRole('alert')).toHaveCount(0)
  await quick.getByRole('tab', { name: '基础设置' }).click()
  await expect(quick.locator('#pool-desc')).toHaveValue('保留输入')
  expect(writes).toEqual([])
})

test('调度池：手机同池反复定位成员和模拟，保留草稿且不提交', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const writes = await mockPoolEntries(page)
  await page.goto('/admin/pools')
  const row = page.getByRole('row').filter({ hasText: 'sandbox' })
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  const workspace = page.locator('[data-slot="pool-workspace"]')
  const description = workspace.locator('#pool-desc')
  const model = workspace.locator('#sim-model')
  const member = workspace.getByRole('link', { name: 'openai-main' })
  const back = page.getByRole('button', { name: '返回列表' })
  await description.fill('未提交的描述')
  await expect(member).toBeHidden()
  await workspace.locator('#policy-canary').fill('35')
  await model.fill('draft-model')
  for (let i = 0; i < 2; i++) {
    await back.click()
    await row.getByRole('button', { name: '成员渠道 · sandbox' }).click()
    await expect(member).toBeInViewport({ ratio: 1 })
    await expect(description).toHaveValue('未提交的描述')
    await expect(workspace.locator('#policy-canary')).toHaveValue('35')
    await workspace.locator('#pool-members summary').click()
    await expect(member).toBeHidden()
    await model.scrollIntoViewIfNeeded()
  }
  for (let i = 0; i < 2; i++) {
    await description.scrollIntoViewIfNeeded()
    await expect(model).not.toBeInViewport()
    await back.click()
    await row.getByRole('button', { name: '策略模拟' }).click()
    await expect(model).toBeInViewport({ ratio: 1 })
    await expect(model).toHaveValue('draft-model')
    await expect(workspace.locator('#sim-tokens')).toBeInViewport({ ratio: 1 })
  }
  await expect(workspace.locator('#policy-canary')).toHaveValue('35')
  await expect(description).toHaveValue('未提交的描述')
  expect(writes).toEqual([])
})

test('调度池工作区：基础快改和策略模拟共用草稿，改参数后不显示旧结果', async ({ page }) => {
  await prepare(page)
  const pool = { pool_code: 'sandbox', description: 'preview', routing_strategy: 'priority_weighted', builtin: false, channel_count: 1, group_count: 0, key_count: 0 }
  const requests: Json[] = []
  const candidate = { channel_id: 2, channel_key_id: 5, channel_name: 'sample', provider: 'openai', pool_rank: 1, pool_role: 'primary', priority: 2, weight: 1, cost_milli: 625, quality_status: 'healthy', error_rate_milli: 1000 }
  const trace = { policy_version: 4, canary_selected: false, effective_policy: { pool_chain: ['sandbox'], strategy: 'priority_weighted', affinity_mode: 'off', matched_rules: [], guardrails: {} }, ordered_candidates: [candidate], rejected_candidates: [] }
  await page.route('**/admin/pools**', route => {
    if (route.request().isNavigationRequest()) return route.fallback()
    const url = new URL(route.request().url())
    if (url.pathname === '/admin/pools/sandbox/simulate') {
      requests.push(route.request().postDataJSON())
      return route.fulfill({ json: { saved: trace, draft: trace } })
    }
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: url.pathname === '/admin/pools/sandbox' ? { ...pool, members: [], models: ['sample-chat'], groups: [] } : { total: 1, data: [pool] } })
  })
  await page.goto('/admin/pools')
  await page.getByRole('button', { name: 'sandbox', exact: true }).click()
  const quick = page.getByRole('dialog')
  await quick.locator('#pool-desc').fill('从抽屉带入')
  await quick.getByRole('button', { name: '策略与模拟' }).click()
  const workspace = page.locator('[data-slot="pool-workspace"]')
  await expect(workspace.locator('#pool-desc')).toHaveValue('从抽屉带入')
  await workspace.locator('#policy-canary').fill('35')
  await workspace.locator('#sim-model').fill('sample-chat')
  await workspace.getByRole('button', { name: '运行模拟' }).click()
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]).toMatchObject({ model: 'sample-chat', draft_policy: { canary_percent: 35 } })
  const side = workspace.locator('aside')
  await expect(side.getByRole('heading', { name: '当前已保存策略' })).toBeVisible()
  await expect(side.getByRole('heading', { name: '未保存草稿预览' })).toBeVisible()
  const savedPolicy = side.locator('section').filter({ has: page.getByRole('heading', { name: '当前已保存策略' }) })
  await expect(savedPolicy.getByText('相对成本 ×0.625')).toBeVisible()
  await expect(savedPolicy.getByText('错误率 100.0%')).toHaveClass(/text-destructive-ink/)
  await expect(savedPolicy.getByText('健康', { exact: true })).toBeVisible()
  await expect(side.getByRole('button', { name: '运行模拟' })).toHaveCSS('background-color', await workspace.locator('#sim-model').evaluate(n => getComputedStyle(n).backgroundColor))
  await page.getByRole('button', { name: '返回列表' }).click()
  await page.getByRole('tab', { name: '配置 sandbox' }).click()
  await expect(workspace.locator('#policy-canary')).toHaveValue('35')
  await workspace.locator('#sim-tokens').fill('6000')
  await expect(workspace.getByText('参数或策略已变更，请重新模拟。')).toBeVisible()
  expect(requests).toHaveLength(1)
})

test('渠道池编辑：选路策略可改，提交不带任何降级字段（池不再配降级）；内置池与被引用的池不可删', async ({ page }) => {
  await prepare(page)
  const posts: Json[] = []
  const deletes: string[] = []
  const pools = [
    { pool_code: 'default', description: null, routing_strategy: 'priority_weighted', builtin: true, channel_count: 3, group_count: 2, key_count: 0 },
    { pool_code: 'premium', description: 'paid', routing_strategy: 'least_latency', builtin: false, channel_count: 1, group_count: 1, key_count: 0 },
    { pool_code: 'spare', description: null, routing_strategy: 'least_concurrency', builtin: false, channel_count: 0, group_count: 0, key_count: 0 },
  ]
  await page.route('**/admin/pools?*', (route) => route.fulfill({ json: { data: pools, total: pools.length } }))
  await page.route('**/admin/pools', async (route) => {
    // 同一路径既是 SPA 深链（导航）又是接口：导航要回应用壳，不能被池 JSON 顶掉
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'GET') return route.fulfill({ json: { data: pools } })
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/admin/pools/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    deletes.push(new URL(route.request().url()).pathname)
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/admin/pools')
  const rowOf = (code: string) => page.getByRole('row').filter({ hasText: code }).first()
  await expect(rowOf('default').getByRole('button', { name: '删除', exact: true })).toBeDisabled()
  await expect(rowOf('premium').getByRole('button', { name: '删除', exact: true })).toBeDisabled()
  await expect(rowOf('spare').getByRole('button', { name: '删除', exact: true })).toBeEnabled()
  await expect(rowOf('premium')).toContainText('最低时延')
  await expect(rowOf('spare')).toContainText('最少并发')
  // 引用数只算分组与令牌
  await expect(rowOf('default')).toContainText('2 个分组 / 0 个令牌')

  await rowOf('premium').getByRole('button', { name: '编辑', exact: true }).click()
  const edit = page.locator('[data-slot="pool-workspace"]')
  await expect(edit.getByRole('heading', { name: '配置 premium' })).toBeVisible()
  await expect(edit.locator('#pool-code')).toHaveAttribute('readonly', '')
  await expect(edit.locator('#pool-strategy')).toHaveValue('least_latency')
  await expect(edit.getByText('降级池链')).toHaveCount(0)
  await expect(edit.locator('#policy-canary')).toBeVisible()
  await expect(edit.locator('#sim-model')).toBeVisible()
  await edit.locator('#pool-strategy').selectOption('priority_weighted')
  await edit.locator('#pool-desc').fill('paid tier')
  await page.route('**/admin/pools', (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/pools', async (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    if (route.request().method() === 'GET') return route.fulfill({ json: { data: pools } })
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true, policy_version: 2 } })
  })
  let saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/pools'))
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await saved
  expect(posts[0]).toMatchObject({
    pool_code: 'premium',
    description: 'paid tier',
    routing_strategy: 'priority_weighted',
    policy: { canary_percent: 0, rules: [] },
  })
  // 后端 PoolPolicy 拒收未知字段：降级字段一个都不能带
  expect(posts[0]).not.toHaveProperty('fallback_pool_code')
  expect(posts[0].policy).not.toHaveProperty('fallback_pools')

  await page.getByRole('button', { name: '新建调度池' }).click()
  const create = page.locator('[data-slot="pool-workspace"]')
  const save = create.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeDisabled()
  await create.locator('#pool-code').fill(' stable ')
  await create.locator('#pool-strategy').selectOption('least_usage')
  await expect(create).toContainText('当日消费最少')
  saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/pools'))
  await save.click()
  await saved
  expect(posts[1]).toMatchObject({
    pool_code: 'stable',
    description: '',
    routing_strategy: 'least_usage',
    policy: { canary_percent: 0, rules: [] },
  })
  expect(posts[1]).not.toHaveProperty('fallback_pool_code')
  expect(posts[1].policy).not.toHaveProperty('fallback_pools')

  await rowOf('spare').getByRole('button', { name: '删除', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('删除 spare？')
  await page.route('**/admin/pools/*', (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await confirm.getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/pools/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    deletes.push(new URL(route.request().url()).pathname)
    await route.fulfill({ json: { ok: true } })
  })
  await rowOf('spare').getByRole('button', { name: '删除', exact: true }).click()
  const removed = page.waitForRequest((r) => r.method() === 'DELETE')
  await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click()
  await removed
  expect(deletes).toEqual(['/admin/pools/spare'])
})

test('渠道调度池：保存中继续勾选，回读和清空同步摘要', async ({ page }) => {
  await prepare(page)
  let members = CHANNEL.pool_members
  const posts: string[][] = []
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/admin/channels?*', route => {
    const pools = members.map(m => m.pool_code)
    const channel = { ...CHANNEL, settings: {}, pools, pool_members: members }
    return route.fulfill({ json: { data: [channel], total: 1, enabled: 1 } })
  })
  await page.route('**/admin/pools', route => route.fulfill({
    json: { data: ['default', 'vip', 'fast'].map(pool_code => ({ pool_code, builtin: pool_code === 'default' })) },
  }))
  await page.route('**/admin/channels/42/pools', async route => {
    expect(route.request().method()).toBe('POST')
    const { pools } = route.request().postDataJSON() as { pools: typeof CHANNEL.pool_members }
    posts.push(pools.map(m => m.pool_code))
    await pending
    members = pools
    await route.fulfill({ json: { ok: true, orphan: pools.length === 0 } })
  })

  await page.goto('/admin/channels')
  await page.getByRole('row').filter({ hasText: CHANNEL.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const editor = page.locator('[data-slot=channel-edit-workspace]')
  const aside = editor.locator('aside')
  const section = editor.locator('#channel-pools')
  const save = section.locator('[data-channel-save=pools]')
  const check = (name: string) => section.getByRole('checkbox', { name, exact: true })
  await editor.getByRole('tab', { name: '模型与调度池' }).click()
  await section.locator('summary').click()
  await expect(aside).toContainText('default')
  await expect(save).toBeDisabled()
  await check('vip').check()
  await expect(aside).toContainText('default, vip')
  await expect(aside).toContainText('未保存')
  await expect(editor.locator('footer').getByRole('button', { name: '保存渠道设置' })).toBeDisabled()
  await save.click()
  await expect(save).toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  await check('fast').check()
  await expect(aside).toContainText('default, vip, fast')
  await expect.poll(() => posts).toEqual([['default', 'vip']])
  const readback = page.waitForResponse('**/admin/channels?*')
  release()
  await readback
  await expect(save).toBeEnabled()
  await expect(section.locator('summary')).toContainText('default, vip, fast')
  await expect(aside).toContainText('default, vip, fast')
  await expect(aside).toContainText('未保存')
  await save.click()
  await expect(aside).not.toContainText('未保存')
  await expect(aside).toContainText('default, vip, fast')
  await expect(save).toBeDisabled()

  for (const name of ['default（内置默认池）', 'vip', 'fast']) await check(name).uncheck()
  await expect(aside).toContainText('未加入')
  await expect(aside).toContainText('未保存')
  await save.click()
  await expect(aside).not.toContainText('未保存')
  await expect(aside).toContainText('未加入')
  await expect(save).toBeDisabled()
  await page.getByRole('button', { name: '返回列表' }).click()
  members = [{ ...CHANNEL.pool_members[0], pool_code: 'vip' }]
  const search = page.getByPlaceholder('按名称或地址搜索')
  await search.fill(CHANNEL.name)
  const updated = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === '/admin/channels' && url.searchParams.get('q') === CHANNEL.name
  })
  await search.press('Enter')
  await updated
  await page.locator('#channels-tabs-edit').click()
  await expect(aside).toContainText('vip')
  await expect(check('vip')).toBeChecked()
  await expect(save).toBeDisabled()
  expect(posts).toEqual([['default', 'vip'], ['default', 'vip', 'fast'], []])
})

test('渠道抽屉其余页签：凭证轮换单独提交且清空输入；拉上游模型并入清单；调度页签的成本随保存走，池成员单独保存并按覆盖值落体；新建同时带池成员', async ({ page }) => {
  // 一条用例走完编辑四个页签再新建两次，含查询失败重试的退避，超出默认 20s
  test.setTimeout(45_000)
  await prepare(page)
  const calls: { path: string; method: string; body: Json }[] = []
  const record = (route: import('@playwright/test').Route) => {
    const r = route.request()
    calls.push({ path: new URL(r.url()).pathname, method: r.method(), body: (r.postDataJSON() ?? null) as Json })
  }
  await page.route('**/admin/channels?*', (route) =>
    route.fulfill({ json: { data: [{ ...CHANNEL, settings: {}, pool_members: [{ pool_code: 'default', priority_override: null, weight_override: null }] }], total: 1, enabled: 1 } }),
  )
  await page.route('**/admin/pools', (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    return route.fulfill({
      json: { data: [
        { pool_code: 'default', description: null, routing_strategy: 'priority_weighted', builtin: true, channel_count: 1, group_count: 1, key_count: 0 },
        { pool_code: 'premium', description: null, routing_strategy: 'least_latency', builtin: false, channel_count: 0, group_count: 0, key_count: 0 },
      ] },
    })
  })
  await page.route('**/admin/channels/42/credential', async (route) => {
    record(route)
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/admin/channels/42/fetch-models', async (route) => {
    record(route)
    // 响应形状正在从 data 迁到 models（上游余额 / 拉模型统一改造中），两把钥匙都给
    const found = ['gpt-5', 'gpt-5-mini', 'o4']
    await route.fulfill({ json: { data: found, models: found } })
  })
  await page.route('**/admin/channels/42/pools', async (route) => {
    record(route)
    const body = (route.request().postDataJSON() ?? {}) as { pools?: unknown[] }
    await route.fulfill({ json: { ok: true, orphan: !(body.pools && body.pools.length > 0) } })
  })
  await page.route('**/admin/channels/42', async (route) => {
    record(route)
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/admin/channels', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    record(route)
    await route.fulfill({ json: { id: 43 } })
  })

  await page.goto('/admin/channels')
  await page.getByRole('row').filter({ hasText: 'openai-main' }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')

  // 接入页签：协议只读；凭证轮换是独立端点，不并进"保存"，成功后输入清空
  await expect(drawer.locator('#d-provider')).toHaveAttribute('readonly', '')
  const rotate = drawer.getByRole('button', { name: '轮换', exact: true })
  await expect(rotate).toBeDisabled()
  await drawer.locator('#d-cred').fill('sk-new-secret')
  const rotated = page.waitForRequest((r) => r.url().endsWith('/credential'))
  await rotate.click()
  await rotated
  await expect(page.getByRole('status').filter({ hasText: '凭证已轮换' })).toBeVisible()
  await expect(drawer.locator('#d-cred')).toHaveValue('')
  expect(calls).toEqual([{ path: '/admin/channels/42/credential', method: 'POST', body: { credential: 'sk-new-secret' } }])

  await drawer.locator('#d-cred').fill('sk-fail')
  await page.route('**/admin/channels/42/credential', (route) => route.fulfill(apiError(500, 'internal_error')))
  await rotate.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()

  // 模型页签：拉上游模型并入清单（手填的保留），并提示发现与新增数量
  await drawer.getByRole('tab', { name: '模型与调度池', exact: true }).click()
  await drawer.getByRole('button', { name: '拉取上游模型' }).click()
  await expect(page.getByRole('status').filter({ hasText: '发现 3 个模型' })).toBeVisible()
  expect(calls[1]).toMatchObject({ path: '/admin/channels/42/fetch-models', method: 'GET' })

  await page.route('**/admin/channels/42/fetch-models', (route) => route.fulfill(apiError(500, 'internal_error')))
  await drawer.getByRole('button', { name: '拉取上游模型' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()

  // 调度页签：成本倍数 → 千分比随主"保存"提交；池成员单独保存，覆盖值按整数、留空 null
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await drawer.locator('#channel-schedule-options > summary').click()
  await drawer.locator('#d-priority').fill('7')
  await drawer.locator('#d-cost').fill('0.5')
  // 池成员与模型同页签；切页签不丢上面未保存的调度草稿
  await drawer.getByRole('tab', { name: '模型与调度池', exact: true }).click()
  await drawer.locator('#channel-pools > summary').click()
  await drawer.getByRole('checkbox', { name: 'premium', exact: true }).check()
  const premiumRow = drawer.getByRole('checkbox', { name: 'premium', exact: true }).locator('xpath=ancestor::div[contains(@class,"rounded-md")][1]')
  await premiumRow.getByLabel('优先级').fill('3')
  await premiumRow.getByLabel('权重').fill('2.5')
  const poolsSaved = page.waitForRequest((r) => r.url().endsWith('/pools'))
  await drawer.getByRole('button', { name: '保存池成员关系' }).click()
  await poolsSaved
  await expect(page.getByRole('status').filter({ hasText: '池成员关系已保存' })).toBeVisible()
  expect(calls[2]).toEqual({
    path: '/admin/channels/42/pools',
    method: 'POST',
    body: { pools: [
      { pool_code: 'default', priority_override: null, weight_override: null },
      { pool_code: 'premium', priority_override: 3, weight_override: null },
    ] },
  })

  await drawer.getByRole('checkbox', { name: 'default（内置默认池）' }).uncheck()
  await drawer.getByRole('checkbox', { name: 'premium', exact: true }).uncheck()
  await expect(drawer.getByText('未加入任何调度池：这条渠道对谁都不可达，直到把它加进至少一个池。')).toBeVisible()
  const poolsOrphaned = page.waitForRequest((r) => r.url().endsWith('/pools'))
  await drawer.getByRole('button', { name: '保存池成员关系' }).click()
  await poolsOrphaned
  await expect(page.getByRole('status').filter({ hasText: '该渠道现在不在任何调度池里' })).toBeVisible()
  expect(calls[3]).toEqual({
    path: '/admin/channels/42/pools',
    method: 'POST',
    body: { pools: [] },
  })

  const poolSave = drawer.getByRole('button', { name: '保存池成员关系' })
  await expect(poolSave).toBeDisabled()
  await drawer.getByRole('checkbox', { name: 'default（内置默认池）' }).check()
  await expect(poolSave).toBeEnabled()
  await page.route('**/admin/channels/42/pools', (route) => route.fulfill(apiError(500, 'internal_error')))
  await poolSave.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await expect(poolSave).toBeEnabled()

  const saved = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/admin/channels/42'))
  await drawer.getByRole('button', { name: '保存渠道设置', exact: true }).click()
  await saved
  expect(calls[4]).toEqual({
    path: '/admin/channels/42',
    method: 'PATCH',
    body: {
      name: 'openai-main', api_base: 'https://api.openai.com/v1', models: ['gpt-5', 'gpt-5-mini', 'o4'], priority: 7,
      settings: { thinking_to_content: false, bill_by_response_model: false, strip_request_fields: [] },
      cost_milli: 500,
    },
  })
  await page.getByRole('tab', { name: /渠道列表/ }).click()
  await expect(drawer).toBeHidden()

  // 新建是页内引导页签：三件必答事（名 / 凭证 / 模型）按步骤放行，池成员随建渠道一起提交，缺省进 default
  await page.getByRole('button', { name: '新建渠道' }).first().click()
  const create = channelCreatePanel(page)
  const next = create.getByRole('button', { name: '下一步', exact: true })
  const submit = create.getByRole('button', { name: '新建', exact: true })
  // API key 渠道只有两步；「新建」在最后一步才出现
  await expect(create.getByRole('navigation', { name: '新建渠道的步骤' }).getByRole('button')).toHaveText(['1接入', '2模型与调度'])
  await expect(submit).toHaveCount(0)
  await create.locator('#d-name').fill('anthropic-eu')
  await create.locator('#d-provider').selectOption('anthropic')
  await expect(next).toBeDisabled()
  await create.locator('#d-cred').fill('sk-ant-1')
  await next.click()
  await expect(submit).toBeDisabled()
  const manual = create.locator('#d-models')
  await manual.fill('claude-sonnet-4')
  await manual.press('Enter')
  await expect(submit).toBeEnabled()
  const createdReq = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/channels'))
  await submit.click()
  await createdReq
  expect(calls[5]).toEqual({
    path: '/admin/channels',
    method: 'POST',
    body: {
      name: 'anthropic-eu', provider: 'anthropic', api_base: '', credential: 'sk-ant-1', models: ['claude-sonnet-4'], priority: 0,
      settings: { thinking_to_content: false, bill_by_response_model: false, strip_request_fields: [] },
      pools: [{ pool_code: 'default', priority_override: null, weight_override: null }],
      cost_milli: 1000,
    },
  })

  await page.route('**/admin/models', (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'GET') return route.fallback()
    if (new URL(route.request().url()).search !== '') return route.fallback()
    return route.fulfill({ json: { data: [], total: 0 } })
  })
  await page.goto('/admin/channels')
  await page.getByRole('button', { name: '新建渠道' }).first().click()
  const emptyPicker = channelCreatePanel(page)
  await toModelsStep(emptyPicker)
  await expect(emptyPicker.getByText('尚无模型，请先在定价页配置。')).toBeVisible()
  await page.getByRole('button', { name: '返回列表', exact: true }).click()

  await page.route('**/admin/models', (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'GET') return route.fallback()
    if (new URL(route.request().url()).search !== '') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await page.goto('/admin/channels')
  await page.getByRole('button', { name: '新建渠道' }).first().click()
  const picker = channelCreatePanel(page)
  await toModelsStep(picker, { name: 'fail-ch', credential: 'sk-fail' })
  await expect(picker.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()

  await picker.locator('#d-models').fill('gpt-5')
  await picker.locator('#d-models').press('Enter')
  await page.route('**/admin/channels', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await picker.getByRole('button', { name: '新建', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
})

test('用户工作区其余页签：角色只发改动项、订阅仅列在售订阅套餐，余额有效期按本地日末提交且清空发 null', async ({ page }) => {
  await prepare(page)
  const calls: { path: string; method: string; body: Json }[] = []
  let subscription: Json | null = null
  let subFail = false
  let roleFail = false
  let cancelFail = false
  let expiryFail = false
  await page.route('**/admin/users?*', (route) =>
    route.fulfill({ json: { total: 1, data: [{ id: 7, username: 'alice', email: null, role: 1, status: 1, balance_micro: 0, admin_role_id: null, price_multiplier: '1' }] } }),
  )
  await page.route('**/admin/users/7/overview', (route) =>
    route.fulfill({ json: { user: { id: 7, username: 'alice', role: 1, status: 1, balance_micro: 0, price_multiplier: '1' }, groups: [], keys: [] } }),
  )
  await page.route('**/admin/users/7/usage?*', (route) =>
    route.fulfill({ json: { days: 7, stats_available: false, daily: [], by_model: [], ledger: [] } }),
  )
  await page.route('**/admin/roles*', (route) => {
    if (route.request().isNavigationRequest()) return route.fallback()
    return route.fulfill({ json: { data: [{ id: 3, role_code: 'ops_readonly', display_name: 'Ops', permissions: ['billing.read'] }], total: 1 } })
  })
  await page.route('**/admin/plans?*', (route) =>
    route.fulfill({
      json: { total: 3, data: [
        { plan_code: 'pro-monthly', display_name: 'Pro', kind: 1, status: 1 },
        { plan_code: 'starter', display_name: 'Starter', kind: 0, status: 1 },
        { plan_code: 'legacy', display_name: 'Legacy', kind: 1, status: 2 },
      ] },
    }),
  )
  await page.route(/\/admin\/users\/7\/(role|subscription|balance-expiry)$/, async (route) => {
    const r = route.request()
    const path = new URL(r.url()).pathname
    if (r.method() === 'GET') return route.fulfill({ json: { subscription, history: [] } })
    if (path.endsWith('/subscription') && r.method() === 'POST' && subFail) {
      await route.fulfill(apiError(500, 'internal_error'))
      return
    }
    if (path.endsWith('/role') && roleFail) {
      await route.fulfill(apiError(500, 'internal_error'))
      return
    }
    if (path.endsWith('/subscription') && r.method() === 'DELETE' && cancelFail) {
      await route.fulfill(apiError(500, 'internal_error'))
      return
    }
    if (path.endsWith('/balance-expiry') && expiryFail) {
      await route.fulfill(apiError(500, 'internal_error'))
      return
    }
    calls.push({ path, method: r.method(), body: (r.postDataJSON() ?? null) as Json })
    if (path.endsWith('/subscription') && r.method() === 'POST') {
      subscription = {
        id: 1, plan_code: 'pro-monthly', display_name: 'Pro', period: 3, status: 1, quota_micro: 20_000_000, remaining_micro: 20_000_000,
        group_code: null, granted_group: false, starts_at: '2026-09-06T00:00:00Z', expires_at: '2026-10-06T00:00:00Z',
        window_start: '2026-09-06T00:00:00Z', window_end: '2026-10-06T00:00:00Z', pool_until_unix: 1_790_000_000, source: 'admin',
      }
      return route.fulfill({ json: { outcome: 'activated' } })
    }
    if (path.endsWith('/subscription') && r.method() === 'DELETE') subscription = null
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/admin/users')
  await page.getByRole('row').filter({ hasText: 'alice' }).getByRole('button', { name: '管理', exact: true }).click()
  const drawer = page.locator('[data-slot="user-workspace"]')
  await expect(drawer.getByText('统计服务未启用（需配置 ClickHouse）')).toBeVisible()
  await expect(drawer.getByText('最近余额变动')).toBeVisible()
  await expect(drawer.getByText('暂无数据').first()).toBeVisible()

  // 角色：两个下拉都"不改动"时按钮禁用；只改内置角色 → 体里只有 role；只改自定义角色 → 只有 admin_role_id
  await drawer.getByRole('tab', { name: '角色', exact: true }).click()
  const apply = drawer.getByRole('button', { name: '应用角色' })
  await expect(apply).toBeDisabled()
  await drawer.locator('#role').selectOption('10')
  roleFail = true
  await apply.click()
  await page.getByRole('alertdialog').getByRole('button', { name: '应用角色' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  roleFail = false
  let done = page.waitForRequest((r) => r.url().endsWith('/role'))
  await apply.click()
  await page.getByRole('alertdialog').getByRole('button', { name: '应用角色' }).click()
  await done
  expect(calls[0]).toEqual({ path: '/admin/users/7/role', method: 'POST', body: { role: 10 } })
  await expect(drawer.locator('#role')).toHaveValue('')
  await expect(apply).toBeDisabled()
  await drawer.getByRole('checkbox', { name: 'Ops (ops_readonly)' }).check()
  done = page.waitForRequest((r) => r.url().endsWith('/role'))
  await apply.click()
  await page.getByRole('alertdialog').getByRole('button', { name: '应用角色' }).click()
  await done
  expect(calls[1].body).toEqual({ admin_role_ids: [3] })

  // 订阅：下拉只列 kind=1 且在售的套餐；发放后当前订阅出现，"立即结束"经确认框走 DELETE
  await drawer.getByRole('tab', { name: '订阅', exact: true }).click()
  await expect(drawer.getByText('当前没有激活的订阅。')).toBeVisible()
  const planSelect = drawer.locator('#sub-plan')
  await expect(planSelect.locator('option[value="pro-monthly"]')).toHaveCount(1)
  await expect(planSelect.locator('option[value="starter"]')).toHaveCount(0)
  await expect(planSelect.locator('option[value="legacy"]')).toHaveCount(0)
  const grantBtn = drawer.getByRole('button', { name: '发放 / 续期' })
  await expect(grantBtn).toBeDisabled()
  await planSelect.selectOption('pro-monthly')
  subFail = true
  await grantBtn.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  subFail = false
  done = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/subscription'))
  await grantBtn.click()
  await done
  expect(calls[2]).toEqual({ path: '/admin/users/7/subscription', method: 'POST', body: { plan_code: 'pro-monthly' } })
  await expect(drawer.getByText('当前没有激活的订阅。')).toHaveCount(0)
  cancelFail = true
  await drawer.getByRole('button', { name: '立即结束', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '立即结束', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  cancelFail = false
  await drawer.getByRole('button', { name: '立即结束', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  done = page.waitForRequest((r) => r.method() === 'DELETE' && r.url().endsWith('/subscription'))
  await confirm.getByRole('button', { name: '立即结束', exact: true }).click()
  await done
  expect(calls[3]).toMatchObject({ path: '/admin/users/7/subscription', method: 'DELETE' })
  await expect(drawer.getByText('当前没有激活的订阅。')).toBeVisible()

  // 余额有效期：日期含当天 → 浏览器本地时间当天结束的 RFC3339；清空 → null（永不过期）
  await drawer.getByRole('tab', { name: '余额与倍率', exact: true }).click()
  await drawer.locator('#uexpiry').fill('2026-12-31')
  expiryFail = true
  await drawer.getByRole('button', { name: '保存', exact: true }).first().click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  expiryFail = false
  done = page.waitForRequest((r) => r.url().endsWith('/balance-expiry'))
  // 余额段在系数段之前：填了日期后它的按钮才叫"保存"，取第一个
  await drawer.getByRole('button', { name: '保存', exact: true }).first().click()
  await done
  expect(calls[4]).toEqual({ path: '/admin/users/7/balance-expiry', method: 'POST', body: { expires_at: new Date('2026-12-31T23:59:59.999').toISOString() } })
  await drawer.locator('#uexpiry').fill('')
  done = page.waitForRequest((r) => r.url().endsWith('/balance-expiry'))
  await drawer.getByRole('button', { name: '取消有效期' }).click()
  await done
  expect(calls[5].body).toEqual({ expires_at: null })

  await page.route(/\/admin\/users\/7\/subscription$/, (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await page.reload()
  await page.getByRole('row').filter({ hasText: 'alice' }).getByRole('button', { name: '管理', exact: true }).click()
  const failed = page.locator('[data-slot="user-workspace"]')
  await failed.getByRole('tab', { name: '订阅', exact: true }).click()
  await expect(failed.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
})

test('渠道 key 级参数：权重与并发上限各自 PATCH（空并发 = null），失效 key 可重新启用；套餐删除经确认框；模型页发布提示新 epoch', async ({ page }) => {
  await prepare(page)
  const calls: { path: string; method: string; body: Json }[] = []
  const rec = (route: import('@playwright/test').Route) => {
    const r = route.request()
    calls.push({ path: new URL(r.url()).pathname, method: r.method(), body: (r.postDataJSON() ?? null) as Json })
  }
  const keys = [
    { id: 501, status: 1, failed_count: 0, cooldown_until: null, last_error: null, weight: 100, max_concurrency: null },
    { id: 502, status: 6, failed_count: 4, cooldown_until: null, last_error: 'invalid_api_key', weight: 50, max_concurrency: 8 },
  ]
  await page.route('**/admin/channels?*', (route) =>
    route.fulfill({ json: { data: [{ ...CHANNEL, keys, settings: {} }], total: 1, enabled: 1 } }),
  )
  await page.route('**/admin/pools', (route) =>
    route.request().isNavigationRequest() ? route.fallback() : route.fulfill({ json: { data: [] } }),
  )
  await page.route(/\/admin\/channels\/42\/keys\/\d+$/, async (route) => {
    rec(route)
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/admin/channels')
  await page.getByRole('row').filter({ hasText: 'openai-main' }).getByRole('button', { name: '编辑', exact: true }).click()
  const drawer = page.locator('[data-slot="channel-edit-workspace"]')
  await drawer.getByRole('tab', { name: '调度', exact: true }).click()
  await drawer.locator('#channel-key-options-501 > summary').click()
  await drawer.locator('#channel-key-options-502 > summary').click()
  await expect(drawer.locator('#kw-501')).toHaveValue('100')
  await expect(drawer.locator('#kc-501')).toHaveValue('')
  await expect(drawer.locator('#kc-502')).toHaveValue('8')
  await expect(drawer.getByText(/已判凭证失效/)).toBeVisible()

  await drawer.locator('#kw-501').fill('30')
  await drawer.locator('#kc-501').fill('4')
  const row501 = drawer.locator('[data-slot=channel-key-row]').filter({ has: page.locator('#kw-501') })
  let done = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/keys/501'))
  await expect(drawer.getByRole('button', { name: '保存渠道设置', exact: true })).toBeDisabled()
  await row501.getByRole('button', { name: '保存并发与权重', exact: true }).click()
  await done
  expect(calls[0]).toEqual({ path: '/admin/channels/42/keys/501', method: 'PATCH', body: { weight: 30, max_concurrency: 4 } })

  const row502 = drawer.locator('[data-slot=channel-key-row]').filter({ has: page.locator('#kw-502') })
  await drawer.locator('#kc-502').fill('')
  done = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/keys/502'))
  await row502.getByRole('button', { name: '保存并发与权重', exact: true }).click()
  await done
  expect(calls[1].body).toEqual({ max_concurrency: null })
  await page.route(/\/admin\/channels\/42\/keys\/\d+$/, (route) => route.fulfill(apiError(500, 'internal_error')))
  await row502.getByRole('button', { name: '重新启用' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route(/\/admin\/channels\/42\/keys\/\d+$/, async (route) => {
    rec(route)
    await route.fulfill({ json: { ok: true } })
  })
  done = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/keys/502'))
  await row502.getByRole('button', { name: '重新启用' }).click()
  await done
  expect(calls[2].body).toEqual({ status: 1 })

  await page.route(/\/admin\/channels\/42\/keys\/\d+$/, (route) => route.fulfill(apiError(500, 'internal_error')))
  await expect(row501.getByRole('button', { name: '保存并发与权重', exact: true })).toBeDisabled()
  await drawer.locator('#kw-501').fill('31')
  await row501.getByRole('button', { name: '保存并发与权重', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.keyboard.press('Escape')

  // 套餐删除：确认框 → DELETE /admin/plans/{code}
  const deletes: string[] = []
  await page.route('**/admin/plans?*', (route) =>
    route.fulfill({
      json: { total: 1, data: [{
        id: 1, plan_code: 'starter', display_name: 'Starter', kind: 0, grant_micro: 10_000_000, group_code: null, balance_valid_days: null,
        price_micro: 0, period: null, duration_days: null, sort_order: 0, description: null, status: 1, code_count: 0, active_subscribers: 0,
      }] },
    }),
  )
  await page.route('**/admin/plans/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    deletes.push(new URL(route.request().url()).pathname)
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/admin/plans')
  await page.getByRole('row').filter({ hasText: 'starter' }).getByRole('button', { name: '删除', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('删除 starter？')
  await page.route('**/admin/plans/*', (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await confirm.getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/plans/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    deletes.push(new URL(route.request().url()).pathname)
    await route.fulfill({ json: { ok: true } })
  })
  await page.getByRole('row').filter({ hasText: 'starter' }).getByRole('button', { name: '删除', exact: true }).click()
  done = page.waitForRequest((r) => r.method() === 'DELETE')
  await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click()
  await done
  expect(deletes).toEqual(['/admin/plans/starter'])

  // 模型页发布：POST /admin/pricing/publish，提示新 epoch
  let published = 0
  await page.route('**/admin/models?*', (route) => route.fulfill({ json: { data: [], total: 0, unpriced: 0 } }))
  await page.route('**/admin/pricing/publish*', async (route) => {
    published += 1
    await route.fulfill({ json: { epoch: 42 } })
  })
  await page.goto('/admin/pricing')
  done = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/admin/pricing/publish')
  await page.getByRole('button', { name: '发布定价', exact: true }).click()
  await done
  await expect(page.getByRole('status').filter({ hasText: '已发布 epoch 42' })).toBeVisible()
  expect(published).toBe(1)

  await page.route('**/admin/pricing/publish*', (route) => route.fulfill(apiError(500, 'internal_error')))
  await page.getByRole('button', { name: '发布定价', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
})

test('重置密码：缺 token 直接提示无效；长度与一致性校验挡在提交前；成功回登录页；失效 token 提示重新申请', async ({ page }) => {
  await prepare(page, { signedIn: false })
  const posts: Json[] = []
  await page.route('**/auth/password/reset', async (route) => {
    const body = route.request().postDataJSON() as { token: string; password: string }
    posts.push(body)
    if (body.token === 'tok-expired') await route.fulfill(apiError(400, 'bad_request', 'reset_token_invalid'))
    else await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/reset-password')
  await expect(page.getByRole('status').filter({ hasText: '重置链接无效或已过期' })).toBeVisible()
  await expect(page.locator('#reset-password')).toHaveCount(0)

  await page.goto('/reset-password?token=tok-fresh')
  const submit = page.getByRole('button', { name: '确认修改' })
  await page.locator('#reset-password').fill('short1')
  await page.locator('#reset-confirm').fill('short1')
  await expect(submit).toBeDisabled()
  await page.locator('#reset-password').fill('long-enough-1')
  await page.locator('#reset-confirm').fill('long-enough-2')
  await expect(page.getByText('两次输入的密码不一致')).toBeVisible()
  await expect(submit).toBeDisabled()
  await page.locator('#reset-confirm').fill('long-enough-1')
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect(page.getByRole('status').filter({ hasText: '密码已更新' })).toBeVisible()
  expect(posts).toEqual([{ token: 'tok-fresh', password: 'long-enough-1' }])
  await page.getByRole('button', { name: '返回登录' }).click()
  await expect(page).toHaveURL(/\/$/)

  await page.goto('/reset-password?token=tok-expired')
  await page.locator('#reset-password').fill('long-enough-1')
  await page.locator('#reset-confirm').fill('long-enough-1')
  await page.getByRole('button', { name: '确认修改' }).click()
  await expect(page.getByRole('alert')).toContainText('重置链接无效或已过期')
  expect(posts).toHaveLength(2)

  await page.route('**/auth/password/reset', (route) => route.fulfill(apiError(500, 'internal_error')))
  await page.getByRole('button', { name: '确认修改' }).click()
  await expect(page.getByRole('alert')).toContainText('服务内部错误')
})

test('兑换码生成抽屉：面值 USD 换 micro 整数（0.29 边界）、绑定用户去空格转数字、空限额不发键、过期时间按本地换 UTC；面值 0 不放行；结果明文只此一次、可整批复制；400 以错误码文案提示', async ({ page, context }) => {
  await prepare(page)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const posts: Json[] = []
  let failFirst = true
  await page.route('**/admin/redemptions?*', (route) => route.fulfill({ json: { total: 0, data: [] } }))
  await page.route('**/admin/plans', (route) =>
    route.request().isNavigationRequest()
      ? route.fallback()
      : route.fulfill({ json: { data: [{ plan_code: 'starter' }, { plan_code: 'pro-month' }] } }),
  )
  await page.route('**/admin/redemptions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    if (failFirst) {
      failFirst = false
      return route.fulfill(apiError(400, 'bad_request', 'count'))
    }
    await route.fulfill({ json: { batch_id: 'b-20260907', codes: ['OKAPI-AAAA-1111', 'OKAPI-BBBB-2222'] } })
  })

  await page.goto('/admin/codes')
  await page.getByRole('button', { name: '生成', exact: true }).first().click()
  const drawer = await openedDialog(page)
  await expect(drawer.getByText('批量生成兑换码')).toBeVisible()
  await expect(drawer.locator('#c-count')).toHaveValue('10')
  await expect(drawer.locator('#c-amount')).toHaveValue('10')
  const submit = drawer.getByRole('button', { name: '生成', exact: true })

  // 面值 0 → 0 micro，生成按钮禁用；输入 0.29 这个浮点边界值，换算后必须恰是 290000
  await drawer.locator('#c-amount').fill('0')
  await expect(submit).toBeDisabled()
  await drawer.locator('#c-amount').fill('0.29')
  await expect(submit).toBeEnabled()
  await drawer.locator('#c-count').fill('25')
  await drawer.locator('#c-plan').selectOption('pro-month')
  await drawer.locator('#c-bind').fill(' 77 ')
  await drawer.locator('#c-exp').fill('2026-12-31T23:30')
  // datetime-local 没有时区，前端按浏览器本地时间换 UTC ISO；期望值在同一浏览器里算，与运行机时区无关
  const expiresAt = await page.evaluate(() => new Date('2026-12-31T23:30').toISOString())

  // 第一次 400：错误码 + param 渲染成文案，抽屉留在表单态可改可重发
  let done = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/redemptions'))
  await submit.click()
  await done
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('请求参数有误（count）')
  await expect(drawer.locator('#c-count')).toHaveValue('25')
  expect(posts[0]).toEqual({
    count: 25,
    amount_micro: 290_000,
    plan_code: 'pro-month',
    bind_user_id: 77,
    expires_at: expiresAt,
  })
  // 右下角的错误 toast 盖住抽屉页脚，先关掉再点
  await alert.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(alert).toHaveCount(0)

  await page.route('**/admin/redemptions', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await submit.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()

  await page.route('**/admin/redemptions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { batch_id: 'b-20260907', codes: ['OKAPI-AAAA-1111', 'OKAPI-BBBB-2222'] } })
  })
  // 第二次成功：结果态展示批次与明文，生成按钮消失、取消变关闭，整批复制进剪贴板
  done = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/redemptions'))
  await submit.click()
  await done
  expect(posts).toHaveLength(2)
  await expect(drawer.getByText('批次 b-20260907')).toBeVisible()
  await expect(drawer.getByText('明文仅此一次可见，离开本页后无法再取回。')).toBeVisible()
  await expect(drawer.locator('textarea')).toHaveValue('OKAPI-AAAA-1111\nOKAPI-BBBB-2222')
  await expect(drawer.getByRole('button', { name: '生成', exact: true })).toHaveCount(0)
  await drawer.getByRole('button', { name: '复制全部', exact: true }).click()
  await expect(drawer.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('OKAPI-AAAA-1111\nOKAPI-BBBB-2222')
  // 页脚的"取消"已变成"关闭"（抽屉头部还有一个同名图标按钮，按可见文本取页脚那个）
  await drawer.getByRole('button', { name: '取消', exact: true }).waitFor({ state: 'detached' })
  await drawer.getByText('关闭', { exact: true }).click()
  await expect(drawer).toHaveCount(0)
})

test('毛利熔断卡：配置以人看的单位回显并按整数口径提交（USD→micro、百分比→万分比含负号、分→秒、时→秒），未改动不放行；解除按分组×渠道打端点', async ({ page }) => {
  await prepare(page)
  const settingsPosts: Json[] = []
  const lifts: Json[] = []
  const now = Math.floor(Date.now() / 1000)
  await page.route('**/admin/margin-breaker', (route) =>
    route.request().isNavigationRequest()
      ? route.fallback()
      : route.fulfill({
          json: {
            config: {
              enabled: true, window_hours: 24, min_requests: 20, min_cost_micro: 100_000,
              margin_bp: 0, cooldown_secs: 3600, lift_secs: 86_400,
            },
            data: [{
              group_code: 'vip', channel_id: 42, channel_name: 'openai-main', state: 'blocked', active: true,
              since: now - 600, until: now + 3000, requests: 35, amount_micro: 1_000_000, cost_micro: 1_250_000, margin_bp: -2500,
            }],
          },
        }),
  )
  await page.route('**/admin/margin-breaker/lift', async (route) => {
    lifts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { until: now + 86_400 } })
  })
  await page.route('**/admin/settings', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    settingsPosts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/admin/ops')
  await page.getByRole('tab', { name: '毛利熔断', exact: true }).click()
  // 生效值按人看的单位回显：0.1 USD、0%、60 分钟、24 小时
  await expect(page.locator('#mb-min_cost_usd')).toHaveValue('0.1')
  await expect(page.locator('#mb-threshold_pct')).toHaveValue('0')
  await expect(page.locator('#mb-cooldown_min')).toHaveValue('60')
  await expect(page.locator('#mb-lift_hours')).toHaveValue('24')
  const save = page.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeDisabled()

  await page.locator('#mb-min_cost_usd').fill('0.29')
  await page.locator('#mb-threshold_pct').fill('-2.5')
  await page.locator('#mb-cooldown_min').fill('90')
  await page.locator('#mb-lift_hours').fill('48')
  // 非法数字挡在提交前
  await page.locator('#mb-window_hours').fill('abc')
  await expect(save).toBeDisabled()
  await page.locator('#mb-window_hours').fill('12')
  await expect(save).toBeEnabled()
  const saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/settings'))
  await save.click()
  await saved
  expect(settingsPosts[0]).toEqual({
    key: 'margin_breaker',
    value: {
      enabled: true, window_hours: 12, min_requests: 20, min_cost_micro: 290_000,
      margin_bp: -250, cooldown_secs: 5400, lift_secs: 172_800,
    },
  })
  await expect(page.getByRole('status').filter({ hasText: '已保存' })).toBeVisible()

  await page.route('**/admin/settings', (route) => {
    if (route.request().isNavigationRequest() || route.request().method() !== 'POST') return route.fallback()
    return route.fulfill(apiError(500, 'internal_error'))
  })
  await page.locator('#mb-window_hours').fill('18')
  await save.click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/settings', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    settingsPosts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { ok: true } })
  })

  // 被暂停的分组 × 渠道：负毛利行可解除，解除体只带定位对
  const row = page.getByRole('row').filter({ hasText: 'openai-main' })
  await expect(row.getByText('已暂停')).toBeVisible()
  await expect(row.getByText('-25.0%')).toBeVisible()
  await expect(row.getByText('35 笔 · 收入 US$1.00 · 成本 US$1.25')).toBeVisible()
  await page.route('**/admin/margin-breaker/lift', (route) => route.fulfill(apiError(500, 'internal_error')))
  await row.getByRole('button', { name: '解除', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/margin-breaker/lift', async (route) => {
    lifts.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: { until: now + 86_400 } })
  })
  const lifted = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/admin/margin-breaker/lift'))
  await row.getByRole('button', { name: '解除', exact: true }).click()
  await lifted
  expect(lifts).toEqual([{ group_code: 'vip', channel_id: 42 }])
  await expect(page.getByRole('status').filter({ hasText: '已解除' })).toBeVisible()

  await page.route('**/admin/margin-breaker', (route) =>
    route.request().isNavigationRequest()
      ? route.fallback()
      : route.fulfill({
          json: {
            config: {
              enabled: true, window_hours: 24, min_requests: 20, min_cost_micro: 100_000,
              margin_bp: 0, cooldown_secs: 3600, lift_secs: 86_400,
            },
            data: [],
          },
        }),
  )
  await page.reload()
  await page.getByRole('tab', { name: '毛利熔断', exact: true }).click()
  await expect(page.getByText('当前没有被暂停的分组 × 渠道。')).toBeVisible()

  await page.route('**/admin/margin-breaker', (route) =>
    route.request().isNavigationRequest()
      ? route.fallback()
      : route.fulfill({
          json: {
            config: {
              enabled: false, window_hours: 24, min_requests: 20, min_cost_micro: 100_000,
              margin_bp: 0, cooldown_secs: 3600, lift_secs: 86_400,
            },
            data: [],
          },
        }),
  )
  await page.reload()
  await page.getByRole('tab', { name: '毛利熔断', exact: true }).click()
  await expect(page.getByText('熔断未启用：不评估、不暂停任何渠道。')).toBeVisible()

  await page.route('**/admin/margin-breaker', (route) =>
    route.request().isNavigationRequest() || route.request().method() !== 'GET'
      ? route.fallback()
      : route.fulfill(apiError(500, 'internal_error')),
  )
  await page.reload()
  await page.getByRole('tab', { name: '毛利熔断', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误，请稍后再试' })).toBeVisible()
  await expect(page.getByRole('button', { name: '重试' })).toHaveCount(0)
})

test('渠道列表查上游余额：只对支持的协议露出按钮，成功按币种格式化并回填"余额"徽章，不支持 / 形状不认以错误码文案提示', async ({ page }) => {
  await prepare(page)
  let balanceCalls = 0
  let lastBalance: Json | null = null
  await page.route('**/admin/channels?*', (route) =>
    route.fulfill({
      json: {
        data: [
          { ...CHANNEL, settings: {}, last_balance: lastBalance },
          { ...CHANNEL, id: 43, name: 'claude-main', provider: 'anthropic', settings: {}, last_balance: null },
        ],
        total: 2, enabled: 2,
      },
    }),
  )
  await page.route('**/admin/channels/42/balance', async (route) => {
    balanceCalls += 1
    if (balanceCalls === 1) return route.fulfill(apiError(400, 'bad_request', 'balance_shape'))
    lastBalance = {
      channel_id: 42, probe: 'deepseek', currency: 'CNY', balance_micro: 110_500_000,
      total_micro: null, used_micro: null, at: new Date().toISOString(),
    }
    await route.fulfill({ json: lastBalance })
  })

  await page.goto('/admin/channels')
  const openai = page.getByRole('row').filter({ hasText: 'openai-main' })
  const anthropic = page.getByRole('row').filter({ hasText: 'claude-main' })
  // 余额查询收在「···」菜单里：只有支持的协议才有这一项
  const queryBalance = async () => {
    await openai.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '查上游余额', exact: true }).click()
  }
  await openai.getByRole('button', { name: '更多操作', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: '查上游余额', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await anthropic.getByRole('button', { name: '更多操作', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: '查上游余额', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')

  // 形状不认 → 错误码 + param 文案
  await queryBalance()
  await expect(page.getByRole('alert')).toContainText('请求参数有误（balance_shape）')
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()

  await page.route('**/admin/channels/42/balance', (route) => route.fulfill(apiError(500, 'internal_error')))
  await queryBalance()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
  await page.getByRole('alert').getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/admin/channels/42/balance', async (route) => {
    balanceCalls += 1
    lastBalance = {
      channel_id: 42, probe: 'deepseek', currency: 'CNY', balance_micro: 110_500_000,
      total_micro: null, used_micro: null, at: new Date().toISOString(),
    }
    await route.fulfill({ json: lastBalance })
  })

  // 成功：人民币 110.5 → ¥110.50，probe 口径进提示；列表刷新后"余额"一行回填
  await queryBalance()
  await expect(page.getByRole('status').filter({ hasText: /余额 ¥110\.50（deepseek 口径）/ })).toBeVisible()
  await expect(openai.getByText('¥110.50')).toBeVisible()
  expect(balanceCalls).toBe(2)
})

test('充值下单：快捷档与最低额挡在提交前，下单体是 micro 整数与所选网关；epay 以带签名参数的表单 POST 跳转、Stripe 直接跳链接、网关不给地址则原地提示', async ({ page }) => {
  await prepare(page)
  const orders: Json[] = []
  let reply: Json = {
    order_no: 'OK-1',
    gateway: 'epay',
    pay_url: 'https://pay.example.com/submit',
    params: { pid: '1001', money: '10.00', sign: 'abc123' },
  }
  await page.route('**/api/me/topup', async (route) => {
    orders.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: reply })
  })
  // 支付页不在本站：把跳转接住，记下方法与表单体
  const pays: { url: string; method: string; body: string | null }[] = []
  await page.route('https://pay.example.com/**', async (route) => {
    const r = route.request()
    pays.push({ url: r.url(), method: r.method(), body: r.postData() })
    await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>pay</title>' })
  })

  await page.goto('/portal/topup')
  const amount = page.getByLabel('金额（USD）')
  const submit = page.getByRole('button', { name: /去支付/ })

  // 低于最低额：提示 + 禁提交 + 「将入账」按 0 显示，一个请求都不发
  await amount.fill('0.5')
  await expect(page.getByText('低于最低充值额 $1')).toBeVisible()
  await expect(submit).toBeDisabled()
  expect(orders).toHaveLength(0)

  // 快捷档写回金额输入框并标记选中态
  await page.getByRole('button', { name: '$20', exact: true }).click()
  await expect(amount).toHaveValue('20')
  await expect(page.getByRole('button', { name: '$20', exact: true })).toHaveAttribute('aria-pressed', 'true')

  // 小数金额也按 micro 整数提交（0.1 + 0.2 这类浮点尾巴不能漏出去）
  await amount.fill('12.34')
  await submit.click()
  await expect.poll(() => orders.length).toBe(1)
  expect(orders[0]).toEqual({ amount_micro: 12_340_000, gateway: 'epay' })

  // epay：表单 POST 到 pay_url，签名参数原样进隐藏域
  await expect.poll(() => pays.length).toBe(1)
  expect(pays[0].method).toBe('POST')
  expect(pays[0].url).toBe('https://pay.example.com/submit')
  expect(pays[0].body).toContain('pid=1001')
  expect(pays[0].body).toContain('sign=abc123')

  // Stripe：没有 params，直接跳 checkout 链接（GET）
  reply = { order_no: 'OK-2', gateway: 'stripe', pay_url: 'https://pay.example.com/checkout/cs_test_1' }
  await page.goto('/portal/topup')
  await page.getByRole('group', { name: '支付网关' }).getByRole('button', { name: 'Stripe' }).click()
  await page.getByLabel('金额（USD）').fill('50')
  await page.getByRole('button', { name: /去支付/ }).click()
  await expect.poll(() => orders.length).toBe(2)
  expect(orders[1]).toEqual({ amount_micro: 50_000_000, gateway: 'stripe' })
  await expect.poll(() => pays.length).toBe(2)
  expect(pays[1].method).toBe('GET')
  expect(pays[1].url).toBe('https://pay.example.com/checkout/cs_test_1')

  // 网关没给地址：原地报错，不跳走
  reply = { order_no: 'OK-3', gateway: 'epay', pay_url: null }
  await page.goto('/portal/topup')
  await page.getByLabel('金额（USD）').fill('10')
  await page.getByRole('button', { name: /去支付/ }).click()
  await expect(page.getByRole('alert')).toContainText('网关未返回支付地址')
  expect(pays).toHaveLength(2)
  expect(page.url()).toContain('/portal/topup')

  // 地址不是 http(s)（被误配 / 被改写成 javascript: 之类）：同样原地报错，不跳转、更不执行
  reply = { order_no: 'OK-4', gateway: 'stripe', pay_url: 'javascript:window.__pwned = true' }
  await page.goto('/portal/topup')
  await page.getByRole('group', { name: '支付网关' }).getByRole('button', { name: 'Stripe' }).click()
  await page.getByLabel('金额（USD）').fill('10')
  await page.getByRole('button', { name: /去支付/ }).click()
  await expect(page.getByRole('alert')).toContainText('网关未返回支付地址')
  expect(await page.evaluate(() => (window as unknown as { __pwned?: boolean }).__pwned)).toBeUndefined()
  expect(pays).toHaveLength(2)

  await page.route('**/api/me/topup', (route) => route.fulfill(apiError(500, 'internal_error')))
  await page.getByRole('button', { name: /去支付/ }).click()
  await expect(page.getByRole('alert').filter({ hasText: '服务内部错误' })).toBeVisible()
})

test('写表单：官方支付宝跳转与微信扫码支付弹窗自动轮询到账', async ({ page }) => {
  await prepare(page)
  const orders: Json[] = []
  let orderStatus = 0
  let reply: Json = {
    order_no: 'OK-WX-1',
    gateway: 'wechat',
    pay_url: null,
    qr_code: 'weixin://wxpay/bizpayurl?pr=okapi_e2e_qr_001',
    currency: 'CNY',
    pay_amount: '70.00',
  }
  await page.route('**/api/me', async (route) => {
    await route.fulfill({
      json: {
        user_id: 1,
        username: 'demo',
        key_id: 1,
        group: 'default',
        balance_micro: 10_000_000,
        balance_expires_at: null,
        subscription_remaining_micro: 0,
        subscription_until_unix: 0,
        role: 1,
        permissions: [],
        payment_gateways: ['alipay', 'wechat'],
      },
    })
  })
  await page.route('**/api/me/topup', async (route) => {
    orders.push(route.request().postDataJSON() as Json)
    await route.fulfill({ json: reply })
  })
  await page.route('**/api/me/orders?*', async (route) => {
    await route.fulfill({
      json: {
        data: [{ id: 1, order_no: 'OK-WX-1', status: orderStatus, gateway: 'wechat', pay_amount: '70.00', currency: 'CNY', amount_micro: 10_000_000, paid_at: orderStatus === 1 ? '2026-12-12T12:00:00Z' : null, created_at: '2026-12-12T11:59:00Z' }],
        next_before: null,
      },
    })
  })

  await page.goto('/portal/topup')
  // /api/me 公布 payment_gateways 后只展示已配置的支付宝与微信支付，并默认选中第一个
  const gwGroup = page.getByRole('group', { name: '支付网关' })
  await expect(gwGroup.getByRole('button')).toHaveCount(2)
  await expect(gwGroup.getByRole('button', { name: '支付宝' })).toHaveAttribute('aria-pressed', 'true')

  // 切到微信支付并下单 → 打开二维码弹层，渲染矢量 SVG 并展示人民币金额与订单号
  await gwGroup.getByRole('button', { name: '微信支付' }).click()
  await page.getByRole('button', { name: /去支付/ }).click()
  await expect.poll(() => orders.length).toBe(1)
  expect(orders[0]).toEqual({ amount_micro: 10_000_000, gateway: 'wechat' })

  const modal = page.getByRole('dialog', { name: '微信扫码支付' })
  await expect(modal).toBeVisible()
  await expect(modal).toContainText('¥70.00')
  await expect(modal).toContainText('OK-WX-1')
  await expect(modal.locator('svg[role="img"] path')).toHaveAttribute('d', /^M\d+,\d+/)

  // 模拟上游异步回调核销后点击「我已完成支付」→ 弹层自动切到支付成功态
  orderStatus = 1
  await modal.getByRole('button', { name: '我已完成支付' }).click()
  await expect(modal).toContainText('支付成功，余额已自动到账')
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await expect(modal).toHaveCount(0)

  // 支付宝电脑网站支付：表单 POST 到网关
  const pays: { url: string; method: string; body: string | null }[] = []
  await page.route('https://openapi.alipay.test/**', async (route) => {
    const r = route.request()
    pays.push({ url: r.url(), method: r.method(), body: r.postData() })
    await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>alipay</title>' })
  })
  reply = {
    order_no: 'OK-ALI-1',
    gateway: 'alipay',
    pay_url: 'https://openapi.alipay.test/gateway.do',
    params: { app_id: '20210001', method: 'alipay.trade.page.pay', sign_type: 'RSA2', sign: 'sig_rsa2' },
    currency: 'CNY',
    pay_amount: '70.00',
  }
  await gwGroup.getByRole('button', { name: '支付宝' }).click()
  await page.getByRole('button', { name: /去支付/ }).click()
  await expect.poll(() => pays.length).toBe(1)
  expect(pays[0].method).toBe('POST')
  expect(pays[0].url).toBe('https://openapi.alipay.test/gateway.do')
  expect(pays[0].body).toContain('sign_type=RSA2')
})
