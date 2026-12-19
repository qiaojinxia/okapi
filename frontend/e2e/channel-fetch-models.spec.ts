import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { channelCreatePanel, nextStep, previousStep, toModelsStep } from './channel-steps'

type Json = Record<string, unknown>

const providerMetadata = { data: [
  { id: 'openai', default_base: 'https://api.openai.com/v1', account: { quota: false, refresh: false, subscription: null } },
  { id: 'anthropic', default_base: 'https://api.anthropic.com/v1', account: { quota: false, refresh: false, subscription: null } },
  { id: 'gemini', default_base: 'https://generativelanguage.googleapis.com/v1beta', account: { quota: false, refresh: false, subscription: null } },
  { id: 'codex', default_base: 'https://chatgpt.com/backend-api/codex', account: { authorization: { code_format: 'callback_url', access_token_prefix: null, account_id_required: true }, quota: true, refresh: true, subscription: { quota_scope: 'total', window_secs: null, quota_windows: [18000, 604800] } } },
] }
// 价簿里只有 gpt-5 建了模型；其余发现到的名字都是「还没建」
const pricedModel = { model_name: 'gpt-5', display_name: null, vendor: 'OpenAI', pricing_mode: 'ratio' }

async function prepare(page: Page, options: { models?: 'ok' | 'denied' } = {}) {
  const calls: { path: string; method: string; body: Json | null }[] = []
  await page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'fetch-models-fixture')
    localStorage.setItem('okapi.lang', 'zh-CN')
  })
  await page.route('**/*', async (route: Route) => {
    const request = route.request(), path = new URL(request.url()).pathname
    if (request.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (request.method() !== 'GET') {
      calls.push({ path, method: request.method(), body: (request.postDataJSON() ?? null) as Json | null })
      if (path === '/admin/channels/fetch-models') {
        const body = request.postDataJSON() as Json
        if (body.credential === 'sk-bad') return route.fulfill({ status: 502, json: { error: { code: 'upstream_error', param: 'status_401' } } })
        // 上游回了 200 + 网页（地址缺 /v1）：后端是 400 bad_request，param 区分
        if (body.credential === 'sk-page') return route.fulfill({ status: 400, json: { error: { code: 'bad_request', param: 'upstream_models_not_json' } } })
        return route.fulfill({ json: { models: ['gpt-5', 'gpt-5-mini', 'o4'] } })
      }
      return route.fulfill({ json: { channel_id: 7, channel_key_id: 8 } })
    }
    if (path === '/admin/models' && options.models === 'denied') return route.fulfill({ status: 403, json: { error: { code: 'permission_denied', param: 'pricing.read' } } })
    return route.fulfill({ json: path === '/api/me' ? {
      user_id: 1, key_id: 1, group: 'default', balance_micro: 10_000_000, role: 100, permissions: ['*'],
    } : path === '/api/notice' ? { notice: null }
      : path === '/admin/channels/providers' ? providerMetadata
      : path === '/admin/channels' ? { data: [], total: 0, enabled: 0 }
      : path === '/admin/models' ? { data: [pricedModel], total: 1, unpriced: 0, base_price_per_1m_micro: 2_000_000 }
      : path === '/admin/pools' ? { data: [{ pool_code: 'default', description: null, routing_strategy: 'priority_weighted', builtin: true, channel_count: 0, group_count: 0, key_count: 0 }], total: 1 }
      : path.startsWith('/admin/settings/') ? { value: null } : { data: [] } })
  })
  await page.goto('/admin/channels')
  return calls
}

async function openNew(page: Page) {
  await page.getByRole('button', { name: '新建渠道', exact: true }).first().click()
  const drawer = channelCreatePanel(page)
  await expect(drawer.locator(':focus')).toHaveCount(1)
  await drawer.locator('#d-name').fill('fresh-channel')
  return drawer
}

test('新建渠道还没保存时就能拉上游模型：凭证在第一步填，没填进不了模型这一步；填了用表单里的地址 / 凭证拉，并入清单且提示还没建价簿的名字', async ({ page }) => {
  const calls = await prepare(page)
  const drawer = await openNew(page)
  // 第一步没填凭证：「下一步」不可用，并说明还差什么
  const next = drawer.getByRole('button', { name: '下一步', exact: true })
  await expect(next).toBeDisabled()
  await expect(drawer.locator('[data-slot="step-hint"]')).toHaveText('请填写上游凭证。')
  await expect(drawer.getByRole('button', { name: '拉取上游模型' })).toBeHidden()
  await drawer.locator('#d-cred').fill('sk-live')
  await next.click()

  const fetchButton = drawer.getByRole('button', { name: '拉取上游模型' })
  await drawer.locator('#d-models').fill('my-alias')
  await drawer.locator('#d-models').press('Enter')
  await expect(fetchButton).toBeEnabled()
  await fetchButton.click()

  await expect(page.getByRole('status').filter({ hasText: '发现 3 个模型，新增 3 个（已有的保留）' })).toBeVisible()
  expect(calls.filter((call) => call.path === '/admin/channels/fetch-models')).toEqual([
    { path: '/admin/channels/fetch-models', method: 'POST', body: expect.objectContaining({ provider: 'openai', credential: 'sk-live', api_base: '' }) },
  ])
  // gpt-5 在价簿里有模型；另外两个没有，提醒去补价（新开标签页，不丢这份草稿）
  const unpriced = drawer.getByTestId('discovered-unpriced')
  await expect(unpriced).toContainText('其中 2 个还没在价簿里建模型（gpt-5-mini, o4…）')
  await expect(unpriced.getByRole('link')).toHaveAttribute('href', '/admin/pricing')
  await expect(unpriced.getByRole('link')).toHaveAttribute('target', '_blank')

  // 手填的名字保留，发现的并在后面；再拉一次不会重复
  await fetchButton.click()
  await expect(page.getByRole('status').filter({ hasText: '发现 3 个模型，新增 0 个（已有的保留）' })).toBeVisible()
  await drawer.getByRole('button', { name: '新建', exact: true }).click()
  await expect.poll(() => calls.find((call) => call.path === '/admin/channels')?.body).toMatchObject({
    name: 'fresh-channel', models: ['my-alias', 'gpt-5', 'gpt-5-mini', 'o4'],
  })
})

test('API 地址填的是 http:// 时提示明文传输（不分大小写、忽略首尾空白）；https 或留空不提示', async ({ page }) => {
  await prepare(page)
  const drawer = await openNew(page)
  await drawer.locator('#channel-connection-options > summary').click()
  const base = drawer.locator('#d-base')
  const warning = drawer.getByRole('note').filter({ hasText: 'HTTP 是明文传输' })
  await expect(warning).toHaveCount(0)
  await base.fill('http://38.92.24.38:8893/v1')
  await expect(warning).toBeVisible()
  await base.fill('https://relay.example.test/v1')
  await expect(warning).toHaveCount(0)
  await base.fill('  HTTP://relay.example.test:8893/v1 ')
  await expect(warning).toBeVisible()
  await base.fill('')
  await expect(warning).toHaveCount(0)
})

test('Anthropic / Gemini 的地址只写了主机名时提示要带版本段（/v1、/v1beta）；带了、留空、OpenAI 兼容、写不成地址都不提示', async ({ page }) => {
  await prepare(page)
  const drawer = await openNew(page)
  const base = drawer.locator('#d-base')
  const hint = drawer.getByRole('note').filter({ hasText: '这个协议的地址要带版本段' })
  // 「连接设置」折叠区：换协议会把它重新收起，每次要看地址框前先确保它是开的
  const openConnection = async () => {
    if (!(await base.isVisible())) await drawer.locator('#channel-connection-options > summary').click()
    await expect(base).toBeVisible()
  }
  await openConnection()

  // OpenAI 兼容：有的厂商本来就不带 /v1，不提示
  await base.fill('https://relay.example.test:8893')
  await expect(hint).toHaveCount(0)

  // 同一个只有主机名的地址，换成 Anthropic 协议就要提示
  await drawer.locator('#d-provider').selectOption('anthropic')
  await openConnection()
  await expect(hint).toBeVisible()
  await base.fill('http://38.92.24.38:8893')
  await expect(hint).toBeVisible()
  await expect(hint).toContainText('官方是 https://api.anthropic.com/v1')
  await base.fill('  https://relay.example.test:8893/  ')
  await expect(hint).toBeVisible()
  await base.fill('https://relay.example.test:8893/v1')
  await expect(hint).toHaveCount(0)
  await base.fill('https://relay.example.test/openai/anthropic')
  await expect(hint).toHaveCount(0)
  await base.fill('not a url')
  await expect(hint).toHaveCount(0)
  await base.fill('')
  await expect(hint).toHaveCount(0)

  await drawer.locator('#d-provider').selectOption('gemini')
  await openConnection()
  await base.fill('https://relay.example.test:8893')
  await expect(hint).toContainText('官方是 https://generativelanguage.googleapis.com/v1beta')
})

test('拉取上游回的是网页（地址缺 /v1）：提示原因，而不是「请求参数有误（upstream_models_not_json）」', async ({ page }) => {
  await prepare(page)
  const drawer = await openNew(page)
  await toModelsStep(drawer, { name: null, credential: 'sk-page' })
  await drawer.getByRole('button', { name: '拉取上游模型' }).click()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('上游返回的是网页而不是模型列表')
  await expect(alert).not.toContainText('upstream_models_not_json')
})

test('拉取失败不动清单，错误提示出来；没有定价读取权限时照样能拉，只是不提示价簿缺口', async ({ page }) => {
  const calls = await prepare(page, { models: 'denied' })
  const drawer = await openNew(page)
  await toModelsStep(drawer, { name: null, credential: 'sk-bad' })
  await drawer.getByRole('button', { name: '拉取上游模型' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(drawer.getByTestId('discovered-unpriced')).toHaveCount(0)
  await expect(drawer.getByRole('button', { name: '新建', exact: true })).toBeDisabled()

  // 回第一步换凭证再来：模型这一步已有的内容不丢
  await previousStep(drawer)
  await drawer.locator('#d-cred').fill('sk-live')
  await nextStep(drawer)
  await drawer.getByRole('button', { name: '拉取上游模型' }).click()
  await expect(page.getByRole('status').filter({ hasText: '发现 3 个模型，新增 3 个' })).toBeVisible()
  await expect(drawer.getByTestId('discovered-unpriced')).toHaveCount(0)
  await expect(drawer.getByRole('button', { name: '新建', exact: true })).toBeEnabled()
  expect(calls.filter((call) => call.path === '/admin/channels/fetch-models')).toHaveLength(2)
})

test('订阅账号（登录换令牌）没有草稿凭证：不给按钮，说明先建渠道再拉', async ({ page }) => {
  const calls = await prepare(page)
  const drawer = await openNew(page)
  await drawer.locator('#d-provider').selectOption('codex')
  // 订阅账号的第一步没有凭证可填；登录放在最后一步
  await expect(drawer.locator('#d-cred')).toHaveCount(0)
  await nextStep(drawer)
  await expect(drawer.getByRole('button', { name: '拉取上游模型' })).toHaveCount(0)
  await expect(drawer).toContainText('订阅账号登录并创建渠道后，可在编辑页拉取上游模型')
  expect(calls.filter((call) => call.path === '/admin/channels/fetch-models')).toHaveLength(0)
})

test('新建渠道以页内页签呈现：支持快捷协议卡片、切换列表页签保草稿，并可在引导模式与完整表单间无损切换', async ({ page }) => {
  await prepare(page)
  const createTab = page.getByRole('tab', { name: '新建渠道', exact: true })
  const listTab = page.getByRole('tab', { name: /渠道列表/ })
  await expect(listTab).toHaveAttribute('aria-selected', 'true')

  // 点击页级「新建渠道」页签：URL 同步 ?tab=create，非右侧 dialog 抽屉
  await createTab.click()
  await expect(page).toHaveURL(/tab=create/)
  await expect(page.getByRole('dialog')).toHaveCount(0)

  const panel = channelCreatePanel(page)
  await expect(panel).toBeVisible()
  // 点选快捷协议卡片，同步更新 #d-provider 与右侧摘要卡
  await panel.getByRole('group', { name: '常用协议快捷选择' }).getByRole('button', { name: 'anthropic', exact: true }).click()
  await expect(panel.locator('#d-provider')).toHaveValue('anthropic')
  await panel.locator('#d-name').fill('tab-draft-anthropic')
  await panel.locator('#d-cred').fill('sk-tab-draft')
  await expect(panel.locator('[data-slot="guided-summary"]')).toContainText('tab-draft-anthropic')

  // 切回列表页签再切回新建页签：草稿完整保留
  await listTab.click()
  await expect(page).not.toHaveURL(/tab=create/)
  await createTab.click()
  await expect(panel.locator('#d-name')).toHaveValue('tab-draft-anthropic')
  await expect(panel.locator('#d-cred')).toHaveValue('sk-tab-draft')

  // 切换到「完整表单」模式：步骤条收起，模型与调度区同屏可见且保留草稿；切回「引导模式」继续走步骤
  const modeToggle = panel.locator('[data-slot="channel-create-mode"]')
  await modeToggle.getByRole('button', { name: '完整表单', exact: true }).click()
  await expect(panel.getByRole('navigation', { name: '新建渠道的步骤' })).toHaveCount(0)
  await expect(panel.locator('#d-models')).toBeVisible()
  await panel.locator('#d-models').fill('claude-sonnet-4')
  await panel.locator('#d-models').press('Enter')
  await expect(panel.getByRole('button', { name: '新建', exact: true })).toBeEnabled()

  await modeToggle.getByRole('button', { name: '引导模式', exact: true }).click()
  await expect(panel.getByRole('navigation', { name: '新建渠道的步骤' })).toBeVisible()
  await expect(panel.locator('#d-name')).toHaveValue('tab-draft-anthropic')
})

function sampleAnthropicChannel() {
  return {
    id: 42,
    name: 'openai-prod',
    provider: 'anthropic',
    api_base: 'https://api.anthropic.com/v1',
    status: 1,
    priority: 10,
    models: ['claude-sonnet-4'],
    keys: [{ id: 9, status: 1, failed_count: 0, cooldown_until: null, last_error: null, weight: 10, max_concurrency: null, credential_kind: 0 }],
    settings: { thinking_to_content: false, bill_by_response_model: false, strip_request_fields: [] },
    pools: ['default'],
    pool_members: [{ pool_code: 'default', priority_override: null, weight_override: null }],
    cost_milli: 800,
    egress: { mode: 'inherit' },
    last_test: null,
    last_balance: null,
  }
}

test('批量配置（增删模型 / 调度参数 / 调度池 / 解冷）、作为模板新建与条件改写规则端到端提交', async ({ page }) => {
  const calls = await prepare(page)
  const sampleChannel = sampleAnthropicChannel()
  await page.route('**/admin/channels/providers', (route) =>
    route.fulfill({
      json: {
        data: [
          ...providerMetadata.data,
          { id: 'openai_compat', default_base: 'https://api.openai.com/v1', auth_mode: 'static_key', account: { quota: false, refresh: false, subscription: null } },
        ],
      },
    }),
  )
  await page.route('**/admin/channels?*', (route) =>
    route.fulfill({ json: { data: [sampleChannel], total: 1, enabled: 1 } }),
  )
  await page.route('**/admin/channels/batch', async (route) => {
    calls.push({ path: '/admin/channels/batch', method: 'POST', body: route.request().postDataJSON() as Json })
    await route.fulfill({ json: { affected: 1 } })
  })
  await page.route('**/admin/channels/42', async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    calls.push({ path: '/admin/channels/42', method: 'PATCH', body: route.request().postDataJSON() as Json })
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/admin/channels')
  await page.getByRole('checkbox', { name: '勾选 openai-prod' }).check()

  // 1. 批量配置：追加模型 + 批量改优先级/成本 + 清除冷却
  await page.getByRole('button', { name: '批量配置', exact: true }).click()
  const batchDrawer = page.getByRole('dialog')
  await batchDrawer.locator('#batch-models-manual').fill('gpt-5-mini')
  await batchDrawer.locator('#batch-models-manual').press('Enter')
  await batchDrawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect(batchDrawer).toBeHidden()
  await expect.poll(() => calls.find((c) => c.path === '/admin/channels/batch')?.body).toEqual({
    ids: [42],
    action: 'add_models',
    models: ['gpt-5-mini'],
  })

  await page.getByRole('checkbox', { name: '勾选 openai-prod' }).check()
  await page.getByRole('button', { name: '批量配置', exact: true }).click()
  const schedDrawer = page.getByRole('dialog')
  await schedDrawer.getByRole('tab', { name: '优先级与成本', exact: true }).click()
  const priority = schedDrawer.locator('#batch-priority')
  const cost = schedDrawer.locator('#batch-cost')
  await priority.fill('1.5')
  await cost.fill('101')
  await expect(priority).toHaveAttribute('aria-invalid', 'true')
  await expect(priority).toHaveAccessibleDescription('请输入有效的整数优先级。')
  await expect(cost).toHaveAccessibleDescription('相对成本须为 0 至 100 的数字。')
  await cost.fill('0.75')
  await expect(schedDrawer.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await priority.fill('25')
  await expect(schedDrawer.getByRole('alert')).toHaveCount(0)
  await schedDrawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect(schedDrawer).toBeHidden()
  await expect.poll(() => calls.filter((c) => c.path === '/admin/channels/batch').at(-1)?.body).toEqual({
    ids: [42],
    action: 'set_schedule',
    priority: 25,
    cost_milli: 750,
  })

  await page.getByRole('checkbox', { name: '勾选 openai-prod' }).check()
  await page.getByRole('button', { name: '清除冷却', exact: true }).click()
  await expect.poll(() => calls.filter((c) => c.path === '/admin/channels/batch').at(-1)?.body).toEqual({
    ids: [42],
    action: 'clear_cooldown',
  })
  await expect(page.getByRole('checkbox', { name: '勾选 openai-prod' })).not.toBeChecked()

  // 2. 编辑渠道 -> 模型映射（通配预设 + 实时试算）+ 请求与计费行为（条件改写规则 + 状态码映射）并保存
  await page.getByRole('row').filter({ hasText: 'openai-prod' }).getByRole('button', { name: '编辑', exact: true }).click()
  const editDrawer = page.locator('[data-slot="channel-edit-workspace"]')
  await editDrawer.getByRole('tab', { name: '模型与调度池', exact: true }).click()
  await editDrawer.locator('#channel-model-mapping > summary').click()
  await editDrawer.getByRole('button', { name: '+ 通配加前缀', exact: true }).click()
  await editDrawer.locator('#model-mapping-preview').fill('claude-sonnet-4')
  await expect(editDrawer.locator('[data-slot="model-mapping-preview-result"]')).toContainText('us.anthropic.claude-sonnet-4-v1:0')

  await editDrawer.getByRole('tab', { name: '请求与计费行为', exact: true }).click()
  await editDrawer.getByRole('button', { name: '+ 按模型控温', exact: true }).click()
  await editDrawer.getByRole('button', { name: '+ 按 UA 拦截', exact: true }).click()
  await expect(editDrawer.locator('[data-slot="override-rule-card"]')).toHaveCount(2)
  await editDrawer.getByRole('button', { name: '+ 503 → 429', exact: true }).click()
  await editDrawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => calls.find((c) => c.path === '/admin/channels/42' && c.method === 'PATCH')?.body).toMatchObject({
    model_mapping: {
      'claude-*': 'us.anthropic.claude-*-v1:0',
    },
    settings: {
      status_code_mapping: { '503': 429 },
      request_overrides: [
        {
          op: 'set',
          path: 'temperature',
          value: 0.7,
          conditions: [
            { field: 'model', matcher: 'prefix', value: 'gpt-5' },
            { field: 'body:temperature', matcher: 'gt', value: 0.7 },
          ],
        },
        {
          op: 'return_error',
          status: 403,
          value: 'client_blocked',
          conditions: [{ field: 'user_agent', matcher: 'contains', value: 'LegacyBot' }],
        },
      ],
    },
  })
  await editDrawer.getByRole('button', { name: '关闭编辑' }).click()

  // 3. 作为模板新建 -> 切至新建页签并带出协议、地址、模型与模板横幅
  await page.getByRole('row').filter({ hasText: 'openai-prod' }).getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '作为模板新建', exact: true }).click()
  await expect(page).toHaveURL(/tab=create/)
  const createPanel = channelCreatePanel(page)
  await expect(createPanel.locator('[data-slot="channel-template-banner"]')).toContainText('openai-prod')
  await expect(createPanel.locator('#d-provider')).toHaveValue('anthropic')
  await expect(createPanel.locator('#d-name')).toHaveValue('')
  await expect(createPanel.locator('[data-slot="guided-summary"]')).toContainText('1 个模型')
})

test('渠道行为：状态码映射与拦截码保留错误草稿，全部修正后才允许保存和试跑', async ({ page }) => {
  const calls = await prepare(page)
  const patches = () => calls.filter((c) => c.path === '/admin/channels/42' && c.method === 'PATCH')
  const channel = sampleAnthropicChannel()
  const initial = {
    ...channel.settings,
    status_code_mapping: { '503': 429 },
    request_overrides: [{ op: 'return_error', enabled: true, status: 403, value: 'client_blocked' }],
  }
  await page.route('**/admin/channels?*', (route) => {
    const settings = patches().at(-1)?.body?.settings ?? initial
    return route.fulfill({ json: { data: [{ ...channel, settings }], total: 1, enabled: 1 } })
  })
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  const behavior = editor.getByRole('tab', { name: /请求与计费行为/ })
  const open = async () => {
    await page.goto('/admin/channels')
    await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
    await behavior.click()
  }
  await open()
  const save = editor.getByRole('button', { name: '保存', exact: true })
  const mapping = editor.locator('[data-slot="status-code-mapping-editor"]')
  const rows = mapping.locator('[data-slot="status-code-mapping-row"]')
  const target = rows.first().getByRole('textbox', { name: '返回状态码' })
  const status = editor.getByRole('textbox', { name: 'HTTP 状态码' })
  const error = '请输入 400 至 599 的整数。'
  await expect(target).toHaveValue('429')
  await expect(status).toHaveValue('403')
  await editor.getByRole('textbox', { name: '拒绝原因码' }).fill('legacy_client')
  await expect(save).toBeEnabled()
  await editor.locator('#channel-behavior-dry-run > summary').click()
  const run = editor.getByRole('button', { name: '试跑当前草稿' })
  await expect(run).toBeEnabled()

  for (const raw of ['200', '']) {
    await target.fill(raw)
    await expect(target).toHaveValue(raw)
    await expect(target).toHaveAttribute('aria-invalid', 'true')
    await expect(target).toHaveAccessibleDescription(error)
    await expect(mapping.getByText(error, { exact: true })).toBeVisible()
    await expect(save).toBeDisabled()
    await expect(run).toBeDisabled()
  }
  await status.fill('999')
  await expect(status).toHaveAttribute('aria-invalid', 'true')
  await expect(status).toHaveAccessibleDescription(error)
  const section = editor.locator('#channel-behavior-options > summary')
  await section.click()
  await editor.getByRole('tab', { name: '接入信息' }).click()
  await expect(save).toBeDisabled()
  await editor.getByRole('button', { name: '去修正' }).press('Enter')
  await expect(status).toBeFocused()
  await expect(status).toBeInViewport()
  await expect(target).toHaveValue('')
  await expect(status).toHaveValue('999')
  await section.click()
  await expect(section).toHaveAttribute('aria-expanded', 'false')
  await expect(section.locator('..')).not.toHaveAttribute('open')
  await editor.getByRole('button', { name: '去修正' }).click()
  await expect(status).toBeFocused()
  await expect.poll(() => status.evaluate(node => {
    const b = node.getBoundingClientRect()
    return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === node
  })).toBe(true)
  await target.fill('502')
  await expect(target).toHaveAccessibleDescription('')
  await expect(save).toBeDisabled()
  await expect(run).toBeDisabled()
  await status.fill('451')
  await expect(status).toHaveAccessibleDescription('')
  await expect(save).toBeEnabled()

  await mapping.getByRole('button', { name: '新增映射' }).click()
  const extra = rows.nth(1)
  await expect(extra.locator('input[aria-invalid="true"]')).toHaveCount(2)
  await expect(extra.getByText(error, { exact: true })).toHaveCount(1)
  await expect(save).toBeDisabled()
  await extra.getByRole('textbox', { name: '返回状态码' }).fill('400')
  const source = extra.getByRole('textbox', { name: '上游状态码' })
  await source.fill('503')
  await expect(source).toHaveAttribute('aria-invalid', 'true')
  await expect(source).toHaveAccessibleDescription('上游状态码重复，请修改或删除重复行。')
  await expect(save).toBeDisabled()
  await extra.getByRole('button', { name: '删除' }).click()
  await expect(rows).toHaveCount(1)
  await expect(editor.locator('#channel-behavior-options [aria-invalid="true"]')).toHaveCount(0)
  await expect(run).toBeEnabled()
  expect(patches()).toHaveLength(0)
  await save.click()
  await expect.poll(() => patches().map((p) => p.body)).toMatchObject([{
    settings: {
      status_code_mapping: { '503': 502 },
      request_overrides: [{ op: 'return_error', status: 451, value: 'legacy_client' }],
    },
  }])
  await open()
  await expect(target).toHaveValue('502')
  await expect(status).toHaveValue('451')
})

test('高频厂商预设、声明式模板库与行为 Dry-Run 试跑预览端到端闭环', async ({ page }) => {
  const calls = await prepare(page)
  const sampleChannel = {
    id: 55,
    name: 'compat-gw',
    provider: 'openai_compat',
    api_base: 'https://api.deepseek.com/v1',
    status: 1,
    priority: 10,
    models: ['deepseek-chat', 'gpt-5'],
    keys: [{ id: 12, status: 1, failed_count: 0, cooldown_until: null, last_error: null, weight: 10, max_concurrency: null, credential_kind: 0 }],
    settings: { thinking_to_content: false, bill_by_response_model: false, strip_request_fields: [] },
    pools: ['default'],
    pool_members: [{ pool_code: 'default', priority_override: null, weight_override: null }],
    cost_milli: 1000,
    egress: { mode: 'inherit' },
    last_test: null,
    last_balance: null,
  }
  await page.route('**/admin/channels/providers', (route) =>
    route.fulfill({
      json: {
        data: [
          ...providerMetadata.data,
          { id: 'openai_compat', default_base: 'https://api.openai.com/v1', auth_mode: 'static_key', account: { quota: false, refresh: false, subscription: null } },
        ],
      },
    }),
  )
  await page.route('**/admin/channels?*', (route) =>
    route.fulfill({ json: { data: [sampleChannel], total: 1, enabled: 1 } }),
  )
  await page.route('**/admin/channels/simulate-behavior', async (route) => {
    const body = route.request().postDataJSON() as Json
    calls.push({ path: '/admin/channels/simulate-behavior', method: 'POST', body })
    await route.fulfill({
      json: {
        provider: 'openai_compat',
        ingress: 'anthropic',
        ingress_endpoint: '/v1/messages',
        requested_model: 'deepseek-chat',
        upstream_model: 'deepseek-chat',
        model_mapped: false,
        stream: false,
        route: {
          mode: 'advanced_route',
          matched_route_index: 0,
          upstream_endpoint: '/chat/completions',
          upstream_url: 'https://api.deepseek.com/v1/chat/completions',
          pass_through_body: false,
          converter: {
            name: 'anthropic_to_openai',
            from: 'messages',
            to: 'chat_completions',
            quality: 'good',
            is_native: false,
          },
          error: null,
          traces: [
            {
              index: 0,
              incoming_path: '/v1/messages',
              upstream_path: '/chat/completions',
              matched: true,
              converter: 'anthropic_to_openai',
            },
          ],
        },
        shaping: {
          stripped_fields: [],
          injected_fields: [],
          body_changed: true,
          rejected: null,
          rule_traces: [
            {
              index: 0,
              name: 'Rename max_tokens to max_completion_tokens',
              op: 'move',
              enabled: true,
              matched: true,
              applied: true,
              conditions: [{ field: 'body:max_tokens', matcher: 'exists', matched: true }],
            },
          ],
          body_before: { model: 'deepseek-chat', max_tokens: 1024 },
          body_after: { model: 'deepseek-chat', max_completion_tokens: 1024 },
          body_diff: [
            { path: 'max_completion_tokens', kind: 'added', before: null, after: 1024 },
            { path: 'max_tokens', kind: 'removed', before: 1024, after: null },
          ],
          headers_before: [{ name: 'authorization', value: 'Bearer API_KEY' }],
          headers_after: [{ name: 'authorization', value: 'Bearer API_KEY' }],
          header_changes: [],
        },
      },
    })
  })

  await page.goto('/admin/channels')

  // 1. 新建渠道 -> 展开厂商预设 -> 点选「Claude 入口 → OpenAI 兼容上游」桥接预设，校验自动预填与摘要回显
  await page.getByRole('tab', { name: '新建渠道', exact: true }).click()
  const panel = channelCreatePanel(page)
  await panel.getByRole('button', { name: '展开厂商预设', exact: true }).click()
  await panel.locator('[data-vendor-preset="claude_to_openai_bridge"]').click()
  await expect(panel.locator('#d-provider')).toHaveValue('openai_compat')
  await expect(panel.locator('#d-base')).toHaveValue('https://api.deepseek.com/v1')
  await expect(panel.locator('[data-slot="vendor-preset-active"]')).toContainText('Claude 入口 → OpenAI 兼容上游')
  await expect(panel.locator('[data-slot="guided-summary"]')).toContainText('1 条规则')
  await panel.getByRole('button', { name: '清除预设', exact: true }).click()
  await expect(panel.locator('[data-slot="vendor-preset-active"]')).toHaveCount(0)

  // 2. 切回列表 -> 编辑已有渠道 -> 请求与计费行为 -> 模板库插入规则 + 路由 -> 执行 Dry-Run 预览
  await page.getByRole('tab', { name: /渠道列表/ }).click()
  await page.getByRole('row').filter({ hasText: 'compat-gw' }).getByRole('button', { name: '编辑', exact: true }).click()
  const editDrawer = page.locator('[data-slot="channel-edit-workspace"]')
  await editDrawer.getByRole('tab', { name: '请求与计费行为', exact: true }).click()

  const overrides = editDrawer.getByRole('button', { name: /规则模板/ })
  await expect(overrides).toHaveAttribute('aria-expanded', 'false')
  await overrides.press('Enter')
  await expect(overrides).toHaveAttribute('aria-expanded', 'true')
  await editDrawer.locator('[data-override-preset="move_max_tokens"]').click()
  await expect(editDrawer.locator('[data-slot="override-rule-card"]')).toHaveCount(1)

  await editDrawer.getByRole('button', { name: /路由模板/ }).click()
  await editDrawer.locator('[data-route-preset="anthropic_to_openai"]').click()
  await expect(editDrawer.locator('[data-slot="advanced-route-row"]')).toHaveCount(1)

  await editDrawer.locator('#channel-behavior-dry-run > summary').click()
  await editDrawer.locator('#dry-run-ingress').selectOption('messages')
  await editDrawer.getByRole('button', { name: '试跑当前草稿', exact: true }).click()

  await expect(editDrawer.locator('[data-slot="dry-run-upstream-url"]')).toContainText('https://api.deepseek.com/v1/chat/completions')
  await expect(editDrawer.locator('[data-slot="behavior-dry-run-result"]')).toContainText('anthropic_to_openai')
  await expect(editDrawer.locator('[data-slot="dry-run-rule-trace"]')).toHaveCount(1)
  await expect(editDrawer.locator('[data-slot="dry-run-body-diff"]')).toContainText('max_completion_tokens')
  const raw = editDrawer.getByRole('button', { name: '查看完整前后 JSON' })
  await expect(raw).toHaveAttribute('aria-expanded', 'false')
  await raw.press('Space')
  const hide = editDrawer.getByRole('button', { name: '收起完整 JSON' })
  await expect(hide).toHaveAttribute('aria-expanded', 'true')
  await hide.press('Enter')
  await expect(raw).toBeFocused()
  await expect.poll(() => calls.find((c) => c.path === '/admin/channels/simulate-behavior')?.body).toMatchObject({
    provider: 'openai_compat',
    ingress: 'messages',
    model: 'deepseek-chat',
    settings: {
      advanced_routes: [{ incoming_path: '/v1/messages', upstream_path: '/chat/completions', converter: 'anthropic_to_openai' }],
      request_overrides: [{ op: 'move', from: 'max_tokens', path: 'max_completion_tokens' }],
    },
  })
})

async function openRuleEditor(page: Page, settings: Json, model_mapping: Record<string, string> = {}) {
  const calls = await prepare(page)
  const channel = sampleAnthropicChannel()
  const patches = () => calls.filter((c) => c.path === '/admin/channels/42' && c.method === 'PATCH').map((c) => c.body)
  await page.route('**/admin/channels?*', (route) => route.fulfill({
    json: { data: [{ ...channel, model_mapping, settings: { ...channel.settings, ...settings }, ...patches().at(-1) }], total: 1, enabled: 1 },
  }))
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  const open = async () => {
    await page.goto('/admin/channels')
    await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  }
  await open()
  return {
    editor, open, patches,
    save: editor.getByRole('button', { name: '保存', exact: true }),
    fix: editor.getByRole('button', { name: '去修正' }),
    behavior: editor.getByRole('tab', { name: '请求与计费行为' }),
    run: editor.getByRole('button', { name: '试跑当前草稿' }),
  }
}

for (const width of [320, 1440]) test(`渠道成对字段 ${width}px：请求头、注入字段与模型映射不挤压，长试算结果可换行`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 })
  const target = `org-us-east/anthropic-${'production'.repeat(12)}`
  const { editor, behavior, save } = await openRuleEditor(page, {
    extra_headers: { 'X-Client-Region': 'us-east-1' }, inject_request_fields: { temperature: 0.6 },
  }, { 'claude-demo': target })
  const pair = async (name: string, value: string) => {
    const left = editor.getByRole('textbox', { name, exact: true })
    const right = editor.getByRole('textbox', { name: value, exact: true })
    const row = left.locator('..')
    await expect(row).toHaveCSS('border-top-width', '0px')
    for (const input of [left, right]) {
      await expect(input).toHaveCSS('height', width === 320 ? '44px' : '36px')
      await expect(input).not.toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)')
      if (width === 320) await expect(input).toHaveCSS('font-size', '16px')
    }
    const [a, b] = await row.getByRole('textbox').evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()))
    expect(a.width).toBeCloseTo(b.width, 0)
    if (width === 320) {
      expect(b.top).toBeGreaterThan(a.bottom)
      expect(a.width).toBeGreaterThan(220)
      await expect(row.getByRole('button')).toHaveCSS('height', '44px')
    } else {
      expect(a.top).toBe(b.top)
      expect(b.left - a.right).toBeCloseTo(12, 0)
    }
    expect(await left.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    return right
  }
  await editor.getByRole('tab', { name: '模型与调度池' }).click()
  await pair('对外模型 / 模式', '上游目标模型')
  await editor.locator('#model-mapping-preview').fill('claude-demo')
  const result = editor.locator('[data-slot=model-mapping-preview-result]')
  await expect(result).toHaveText(target)
  expect(await result.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await behavior.click()
  await pair('字段名', '字段值')
  const headerValue = await pair('请求头名称', '请求头的值')
  await headerValue.fill('')
  await expect(headerValue).toHaveAccessibleDescription('请输入请求头的值。')
  await expect(save).toBeDisabled()
})

test('渠道编辑横屏：工具栏不挤占表单，滚动后可操作并能到达保存按钮', async ({ page }) => {
  await page.setViewportSize({ width: 568, height: 320 })
  const { editor, behavior, save } = await openRuleEditor(page, {})
  await behavior.click()
  const viewport = page.locator('#channels-panel-edit')
  await viewport.evaluate(el => { el.scrollTop = 280 })
  const bounds = (await viewport.boundingBox())!
  const tabs = (await editor.getByRole('tablist').first().boundingBox())!
  expect(tabs.y + tabs.height).toBeLessThanOrEqual(bounds.y)
  await editor.getByRole('switch', { name: '按响应模型计费' }).check()
  await save.click({ trial: true })
  await expect(save).toBeInViewport({ ratio: 1 })
})

for (const width of [320, 1440]) test(`渠道编辑导航 ${width}px：长页切签不丢焦，回到首项且保留草稿`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 })
  const { editor, behavior, patches } = await openRuleEditor(page, {})
  const viewport = page.locator('#channels-panel-edit')
  const rail = editor.getByRole('tablist').first()
  const scheduling = rail.getByRole('tab', { name: '调度', exact: true })
  const visible = async () => {
    const box = (await rail.boundingBox())!
    const bounds = (await viewport.boundingBox())!
    expect(box.y).toBeGreaterThanOrEqual(bounds.y)
    expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height)
    expect(await rail.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    expect(box.height).toBeLessThanOrEqual(52)
  }
  await behavior.click()
  const policy = editor.locator('#d-tool-loss')
  await expect(policy).toHaveAccessibleDescription(/托管工具.*客户端工具/)
  await policy.selectOption('strict')
  await expect(policy).toHaveAccessibleDescription('只要有工具无法转换，就拒绝请求。')
  await policy.selectOption('allow')
  await expect(policy).toHaveAccessibleDescription(/继续转发请求/)
  const toggle = editor.getByRole('switch', { name: '按响应模型计费' })
  await toggle.check()
  const mark = (await behavior.locator('[data-slot=tab-dirty]').boundingBox())!
  const activeTab = (await behavior.boundingBox())!
  expect(mark.x + mark.width).toBeLessThanOrEqual(activeTab.x + activeTab.width)
  expect(mark.y).toBeGreaterThanOrEqual(activeTab.y)
  await viewport.evaluate(el => { el.scrollTop = 480 })
  await visible()
  await behavior.press('ArrowLeft')
  await expect(scheduling).toBeFocused()
  await scheduling.press('Enter')
  await expect(scheduling).toHaveAttribute('aria-selected', 'true')
  const start = editor.locator('#channel-schedule-options > summary')
  await expect(start).toBeInViewport({ ratio: 1 })
  await visible()
  await start.click({ trial: true })
  await behavior.click()
  await expect(toggle).toBeChecked()
  await expect(behavior.locator('[data-slot=tab-dirty]')).toBeVisible()
  await expect(editor.locator('#channel-behavior-options > summary')).toBeInViewport({ ratio: 1 })
  expect(patches()).toHaveLength(0)
})

test('渠道设置：行为页签按实际修改标记，恢复或保存后清除', async ({ page }) => {
  const { editor, behavior, save, patches } = await openRuleEditor(page, {})
  await behavior.click()
  const toggle = editor.getByRole('switch', { name: '按响应模型计费' })
  await toggle.check()
  await expect(behavior.locator('[data-slot=tab-dirty]')).toBeVisible()
  await toggle.uncheck()
  await expect(save).toBeDisabled()
  await expect(editor.locator('[data-slot=tab-dirty]')).toHaveCount(0)
  await toggle.check()
  await editor.getByRole('tab', { name: '调度', exact: true }).click()
  await expect(behavior.locator('[data-slot=tab-dirty]')).toBeVisible()
  await save.click()
  await expect(editor.locator('[data-slot=tab-dirty]')).toHaveCount(0)
  expect(patches()[0]?.settings).toMatchObject({ bill_by_response_model: true })
})

test('渠道模型映射：还原映射和调整行序不算修改，保存后以最新映射为准', async ({ page }) => {
  const { editor, save, patches } = await openRuleEditor(page, {}, { alias: 'A', other: 'B' })
  const models = editor.getByRole('tab', { name: '模型与调度池' })
  const conn = editor.getByRole('tab', { name: '接入信息' })
  const dots = editor.locator('[data-slot=tab-dirty]')
  const section = editor.locator('#channel-model-mapping')
  const rows = section.locator('[data-slot=model-mapping-row]')
  const target = rows.getByRole('textbox', { name: '上游目标模型' })
  await models.click()
  await target.first().fill('changed')
  await expect(models.locator('[data-slot=tab-dirty]')).toBeVisible()
  await target.first().fill('A')
  await expect(save).toBeDisabled()
  await expect(dots).toHaveCount(0)
  await rows.first().getByRole('button', { name: '删除' }).click()
  await section.getByRole('button', { name: '新增映射' }).click()
  await rows.last().getByRole('textbox', { name: '对外模型 / 模式' }).fill('alias')
  await target.last().fill('A')
  await expect(save).toBeDisabled()
  await conn.click()
  await editor.locator('#d-name').fill('renamed')
  await expect(dots).toHaveCount(1)
  await expect(conn.locator('[data-slot=tab-dirty]')).toBeVisible()
  await save.click()
  await expect(dots).toHaveCount(0)
  expect(patches()).toHaveLength(1)
  expect(patches()[0]).not.toHaveProperty('model_mapping')
  await models.click()
  await target.last().fill('C')
  await save.click()
  await expect(dots).toHaveCount(0)
  expect(patches()[1]?.model_mapping).toEqual({ other: 'B', alias: 'C' })
  await target.last().fill('A')
  await expect(save).toBeEnabled()
  await target.last().fill('C')
  await expect(save).toBeDisabled()
  await expect(editor.locator('aside')).not.toContainText('本次修改')
})

test('渠道模型映射：半行与重复来源拦截试算、试跑和保存，修正或显式删除后回读', async ({ page }) => {
  const { editor, open, save, fix, behavior, run, patches } = await openRuleEditor(page, {}, { alias: 'A' })
  const models = editor.getByRole('tab', { name: '模型与调度池' })
  await models.click()
  const mapping = editor.locator('#channel-model-mapping')
  const rows = mapping.locator('[data-slot="model-mapping-row"]')
  const source = rows.getByRole('textbox', { name: '对外模型 / 模式' })
  const target = rows.getByRole('textbox', { name: '上游目标模型' })
  const sample = mapping.locator('#model-mapping-preview')
  const result = mapping.locator('[data-slot="model-mapping-preview-result"]')
  await sample.fill('alias')
  await expect(result).toHaveText('A')
  await target.first().fill('changed')
  await expect(save).toBeEnabled()
  await target.first().fill('')
  await expect(target.first()).toHaveAccessibleDescription('请输入上游目标模型。')
  await expect(save).toBeDisabled()
  await expect(sample).toBeDisabled()
  await expect(result).toHaveCount(0)
  await expect(mapping.locator('summary')).toContainText('请先修正模型映射，再试算。')
  await mapping.locator('summary').click()
  await behavior.click()
  await editor.locator('#channel-behavior-dry-run > summary').click()
  await expect(run).toBeDisabled()
  await fix.press('Enter')
  await expect(target.first()).toBeFocused()
  await expect(target.first()).toHaveValue('')
  await target.first().fill(' A1 ')
  await mapping.getByRole('button', { name: '新增映射' }).click()
  await expect(source.last()).toHaveAccessibleDescription('请输入对外模型或模式。')
  await expect(rows.last().locator('input[aria-invalid=true]')).toHaveCount(2)
  await source.last().fill(' alias ')
  await target.last().fill('B')
  await expect(source.last()).toHaveAccessibleDescription(/重复/)
  await expect(source.last()).toHaveValue(' alias ')
  await expect(save).toBeDisabled()
  await behavior.click()
  await expect(run).toBeDisabled()
  await fix.click()
  await expect(source.last()).toBeFocused()
  await source.last().fill(' alias-2 ')
  await expect(result).toHaveText('A1')
  await behavior.click()
  await expect(run).toBeEnabled()
  expect(patches()).toHaveLength(0)
  await save.click()
  await expect.poll(() => patches()[0]?.model_mapping).toEqual({ alias: 'A1', 'alias-2': 'B' })
  await open()
  await models.click()
  await expect(target.first()).toHaveValue('A1')
  await expect(source.last()).toHaveValue('alias-2')
  await target.first().fill(' ')
  await expect(save).toBeDisabled()
  await rows.first().getByRole('button', { name: '删除' }).click()
  await save.click()
  await expect.poll(() => patches()[1]?.model_mapping).toEqual({ 'alias-2': 'B' })
})

test('渠道行为：请求头、注入字段与路由按行纠错，全部修正后才允许试跑和保存', async ({ page }) => {
  const route = { incoming_path: '/v1/messages', upstream_path: '/original', models: ['claude-*'] }
  const { editor, open, save, fix, behavior, run, patches } = await openRuleEditor(page, {
    extra_headers: { 'X-Region': 'east' }, inject_request_fields: { user: '123' }, advanced_routes: [route],
  })
  await behavior.click()
  const header = editor.getByRole('textbox', { name: '请求头名称', exact: true })
  const value = editor.getByRole('textbox', { name: '请求头的值', exact: true })
  const field = editor.getByRole('textbox', { name: '字段名', exact: true })
  const input = editor.getByRole('textbox', { name: '字段值', exact: true })
  const upstream = editor.getByRole('textbox', { name: '上游相对路径' })
  const stream = editor.getByRole('textbox', { name: '流式上游路径' })
  await editor.locator('#channel-behavior-dry-run > summary').click()
  await value.first().fill('east-1')
  await expect(save).toBeEnabled()
  await upstream.fill('')
  await expect(upstream).toHaveAccessibleDescription('请输入上游路径。')
  await expect(run).toBeDisabled()
  await expect(save).toBeDisabled()
  await editor.getByRole('button', { name: '添加请求头' }).click()
  await expect(header.last()).toHaveAccessibleDescription('请输入请求头名称。')
  await expect(value.last()).toHaveAccessibleDescription('请输入请求头的值。')
  await header.last().fill(' x-region ')
  await value.last().fill('west')
  await expect(header.last()).toHaveAccessibleDescription(/重复/)
  await editor.getByRole('button', { name: '添加字段' }).click()
  await expect(field.last()).toHaveAccessibleDescription('请输入字段名。')
  await field.last().fill(' user ')
  await input.last().fill('raw text')
  await expect(field.last()).toHaveAccessibleDescription(/重复/)
  await editor.locator('#channel-behavior-options > summary').click()
  await expect(editor).toContainText('注入请求字段需要修正')
  await fix.click()
  await expect(field.last()).toBeFocused()
  await field.last().fill('User')
  await expect(editor).toContainText('额外请求头需要修正')
  await fix.click()
  await expect(header.last()).toBeFocused()
  await expect(header.last()).toHaveValue(' x-region ')
  await value.first().fill(' ')
  await header.last().fill(' X-Zone ')
  await expect(value.first()).toHaveAttribute('aria-invalid', 'true')
  await value.first().fill('east-1')
  await expect(editor).toContainText('声明式路由映射需要修正')
  await fix.click()
  await expect(upstream).toBeFocused()
  await expect(upstream).toHaveValue('')
  await stream.fill('invalid')
  await upstream.fill(' /custom ')
  await expect(stream).toHaveAccessibleDescription(/路径须以/)
  await expect(run).toBeDisabled()
  await expect(save).toBeDisabled()
  await stream.fill('')
  await expect(run).toBeEnabled()
  expect(patches()).toHaveLength(0)
  await save.click()
  await expect.poll(() => patches()[0]?.settings).toMatchObject({
    extra_headers: { 'X-Region': 'east-1', 'X-Zone': 'west' },
    inject_request_fields: { user: '123', User: 'raw text' },
    advanced_routes: [{ ...route, upstream_path: '/custom' }],
  })
  await open()
  await behavior.click()
  await expect(upstream).toHaveValue('/custom')
  await expect(input.last()).toHaveValue('"raw text"')
  await expect(header.last()).toHaveValue('X-Zone')
  await upstream.fill('')
  await editor.locator('[data-slot="advanced-route-row"]').getByRole('button', { name: '删除' }).click()
  await save.click()
  await expect.poll(() => patches().length).toBe(2)
  expect(patches()[1]?.settings).not.toHaveProperty('advanced_routes')
})

test('渠道行为：只改温度不改变其他注入字段的 JSON 类型，空字符串与空白草稿可区分', async ({ page }) => {
  const fields = {
    user: '123', temperature: 0.2, flag: 'true', enabled: true, text: '{"x":1}',
    nested: { x: 1 }, array: ['1', 2, false], empty: '', nothing: null, literal: 'null',
  }
  const { editor, open, save, behavior, run, patches } = await openRuleEditor(page, { inject_request_fields: fields })
  const values = editor.getByRole('textbox', { name: '字段值', exact: true })
  await behavior.click()
  await expect(values.first()).toHaveValue('"123"')
  await values.nth(1).fill('0.7')
  await save.click()
  const expected = { ...fields, temperature: 0.7 }
  await expect.poll(() => (patches()[0]?.settings as Json)?.inject_request_fields).toEqual(expected)
  await open()
  await behavior.click()
  await expect(values).toHaveCount(Object.keys(expected).length)
  expect(await values.evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value)))
    .toEqual(Object.values(expected).map((value) => JSON.stringify(value)))
  await editor.locator('#channel-behavior-dry-run > summary').click()
  await values.first().fill('')
  await expect(values.first()).toHaveAccessibleDescription('请填写字段值。')
  await expect(save).toBeDisabled()
  await expect(run).toBeDisabled()
  await values.first().fill('""')
  await expect(run).toBeEnabled()
  await save.click()
  await expect.poll(() => (patches()[1]?.settings as Json)?.inject_request_fields).toEqual({ ...expected, user: '' })
})
