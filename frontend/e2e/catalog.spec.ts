import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import type { PricingGroup, PricingModel } from '../src/features/public-pricing/types'
import { compareModels, isAvailable, modelCapabilities, modelPrice, modelVendor, nonnegative } from '../src/features/public-pricing/catalog-data'
import { formatUnitPrice } from '../src/lib/money'
import { defaultApiBase } from '../src/features/public-pricing/request-examples'

// 仅用于界面回归的展示数据，不是线上报价或能力清单。
const model = (id: string, vendor: string | null, name: string | null, overrides: Partial<PricingModel> = {}): PricingModel => ({
  model: id, vendor, display_name: name, mode: 'ratio', model_ratio: '1', completion_ratio: '4', cache_ratio: '0.25',
  cache_write_ratio: '1', audio_ratio: '1', audio_completion_ratio: '1', image_ratio: '1', per_call_price_micro: null,
  groups: ['default', 'economy'], capabilities: { tools: true, vision: true }, context_window: 128000, max_output: 8192, ...overrides,
})
const models = [
  model('gpt-4.1', 'OpenAI', 'GPT-4.1'),
  model('gpt-4.1-mini', 'OpenAI', 'GPT-4.1 mini', { model_ratio: '0.2', completion_ratio: '4' }),
  model('claude-sonnet-4', 'Anthropic', 'Claude Sonnet 4', { model_ratio: '1.5', completion_ratio: '5', context_window: 200000, cache_write_ratio: '1.25' }),
  model('claude-haiku-3.5', 'Anthropic', 'Claude Haiku 3.5', { model_ratio: '0.4', completion_ratio: '5', context_window: 200000 }),
  model('gemini-2.5-pro', 'Google', 'Gemini 2.5 Pro', { mode: 'tiered', context_window: 1048576, capabilities: { vision: true, reasoning: true, audio: true, video: true } }),
  model('gemini-2.5-flash', 'Google', 'Gemini 2.5 Flash', { model_ratio: '0.15', context_window: 1048576 }),
  model('deepseek-chat', 'DeepSeek', 'DeepSeek V3', { model_ratio: '0.135', capabilities: { tools: true, json: true }, context_window: 65536 }),
  model('deepseek-reasoner', 'DeepSeek', 'DeepSeek R1', { model_ratio: '0.275', capabilities: { reasoning: true }, context_window: 65536 }),
  model('qwen3-32b', 'Alibaba', 'Qwen3 32B', { model_ratio: '0.06', capabilities: { tools: true, reasoning: true }, context_window: 32768 }),
  model('qwen-plus', 'qwen', 'Qwen Plus', { model_ratio: '0.000005', groups: ['economy'] }),
  model('kimi-k2', 'Moonshot', 'Kimi K2', { model_ratio: '0.3' }),
  model('grok-3', 'xAI', 'Grok 3', { groups: [] }),
  model('image-studio', 'Custom Studio', 'Image Studio', { mode: 'per_call', per_call_price_micro: 40000, capabilities: {}, context_window: null, max_output: null }),
  model('private-model-with-a-very-long-canonical-identifier-v2.0', null, null, { model_ratio: null, completion_ratio: null, capabilities: {}, context_window: null, max_output: null, groups: [] }),
]
const groups = [{ code: 'default', name: '标准分组', ratio: '1', is_default: true }, { code: 'economy', name: '经济分组', ratio: '0.5', self_select: true }, { code: 'free', name: '内部免费组', ratio: '0', self_select: true }]

const meta = (total: number, limit: number, offset: number, count: number) => ({ total, limit, offset, has_more: offset + count < total, next_offset: offset + count < total ? offset + count : null })
function catalogReply(url: URL, data: PricingModel[], catalogGroups: PricingGroup[] = groups) {
  const params = url.searchParams
  const q = params.get('q')?.toLowerCase() ?? ''
  const group = params.get('availability_group') ?? params.get('group') ?? ''
  const filtered = data.filter((m) => (!params.has('model') || m.model === params.get('model'))
    && (!q || [m.model, m.display_name, m.vendor].some((v) => v?.toLowerCase().includes(q)))
    && (!params.has('vendor') || (m.vendor?.trim().toLowerCase() ?? '') === params.get('vendor')?.toLowerCase())
    && (!params.has('vendors') || JSON.parse(params.get('vendors')!).includes(m.vendor?.trim().toLowerCase().replace(/[\s._-]+/g, '')))
    && (!params.has('capability') || modelCapabilities(m).includes(params.get('capability') as ReturnType<typeof modelCapabilities>[number]))
    && (!params.has('mode') || m.mode === params.get('mode'))
    && (params.get('available') !== 'true' || isAvailable(m, group)))
    .sort((a, b) => compareModels(a, b, params.get('sort') ?? 'name', group ? nonnegative(catalogGroups.find((g) => g.code === group)?.ratio) : 1, 'zh-CN'))
  const raw = new Map<string | null, number>()
  for (const m of data) { const vendor = m.vendor?.trim().toLowerCase() || null; raw.set(vendor, (raw.get(vendor) ?? 0) + 1) }
  const vendorLimit = Number(params.get('vendor_limit') ?? 20), vendorOffset = Number(params.get('vendor_offset') ?? 0)
  const vendorBatch = [...raw].sort(([a], [b]) => a === null ? 1 : b === null ? -1 : a.localeCompare(b)).slice(vendorOffset, vendorOffset + vendorLimit).map(([vendor, count]) => ({ vendor, count }))
  if (url.pathname === '/api/pricing/stats') return { total: data.length, capabilities: [...new Set(data.flatMap(modelCapabilities))], has_context: data.some((m) => !!m.context_window), vendors: vendorBatch, vendors_page: meta(raw.size, vendorLimit, vendorOffset, vendorBatch.length), pricing_epoch: 4 }
  const limit = Number(params.get('limit') ?? 20), offset = Number(params.get('offset') ?? 0)
  const groupLimit = Number(params.get('group_limit') ?? 20), groupOffset = Number(params.get('group_offset') ?? 0)
  const groupBatch = catalogGroups.slice(groupOffset, groupOffset + groupLimit), codes = new Set(groupBatch.map((g) => g.code))
  const batch = filtered.slice(offset, offset + limit).map((m) => ({ ...m, groups: m.groups.filter((code) => codes.has(code)),
    chat_endpoints_by_group: m.chat_endpoints_by_group && Object.fromEntries(Object.entries(m.chat_endpoints_by_group).filter(([code]) => codes.has(code))) }))
  return { models: batch, groups: groupBatch, ...meta(filtered.length, limit, offset, batch.length), groups_page: meta(catalogGroups.length, groupLimit, groupOffset, groupBatch.length), pricing_epoch: 4 }
}

async function prepare(page: Page, data = models, language = 'zh-CN', dark = false) {
  const calls: string[] = []
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript(({ language, dark }) => {
    localStorage.setItem('okapi.lang', language)
    localStorage.setItem('okapi.theme', dark ? 'dark' : 'light')
  }, { language, dark })
  await page.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url())
    if (request.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) {
      expect(request.method()).toBe('GET')
      calls.push(url.pathname)
      return route.fulfill({ json: url.pathname.startsWith('/api/pricing') ? catalogReply(url, data) : url.pathname === '/api/me/groups' ? { current: 'default', data: groups.map((g) => ({ code: g.code })) } : {} })
    }
    expect(url.hostname).toBe('127.0.0.1')
    return route.continue()
  })
  return { calls, errors }
}

const pagedModels = [
  ...Array.from({ length: 124 }, (_, i) => model(`demo-${i}`, 'OpenAI', `Demo ${i}`)),
  model('kimi-k3', 'Moonshot', 'ZZ Kimi K3'),
]
type BrokenPage = 'empty' | 'repeated' | 'next' | 'epoch' | 'http'
async function preparePaged(page: Page, data = pagedModels, catalogGroups: PricingGroup[] = groups) {
  const { errors } = await prepare(page, data)
  const calls: URL[] = []
  const state: { broken?: BrokenPage; wait?: Promise<void> } = {}
  await page.route(/\/api\/pricing(?:\?|$)/, async (route) => {
    const url = new URL(route.request().url())
    calls.push(url)
    const offset = Number(url.searchParams.get('offset') ?? 0)
    if (offset > 0) {
      await state.wait
      if (state.broken === 'http') return route.fulfill({ status: 503, json: { error: { code: 'internal_error' } } })
    }
    const body = catalogReply(url, data, catalogGroups) as ReturnType<typeof catalogReply> & { models: PricingModel[]; next_offset: number | null; pricing_epoch: number }
    if (offset > 0) {
      if (state.broken === 'empty') body.models = []
      if (state.broken === 'repeated') body.models[1] = body.models[0]
      if (state.broken === 'next') body.next_offset = offset
    }
    if (state.broken === 'epoch' && Number(url.searchParams.get('group_offset') ?? 0) > 0) body.pricing_epoch++
    return route.fulfill({ json: body })
  })
  return { calls, errors, state }
}

test('模型广场只取当前页，厂商与总数来自独立统计；筛选和末页通过服务端加载', async ({ page }) => {
  const { calls, errors } = await preparePaged(page)
  await page.goto('/pricing')
  await expect(page.locator('article')).toHaveCount(24)
  expect(calls.map((url) => Number(url.searchParams.get('offset')))).toEqual([0])
  expect(calls[0].searchParams.get('limit')).toBe('24')
  const vendors = page.getByRole('navigation', { name: '模型厂商' })
  await expect(vendors.getByRole('button', { name: /全部厂商/ })).toContainText('125')
  await expect(vendors.getByRole('button', { name: /OpenAI/ })).toContainText('124')
  await vendors.getByRole('button', { name: /Moonshot/ }).click()
  await expect(page.locator('article[data-model="kimi-k3"]')).toBeVisible()
  expect(JSON.parse(calls.at(-1)!.searchParams.get('vendors')!)).toContain('moonshot')
  await page.getByRole('button', { name: '清除筛选' }).first().click()
  await page.getByRole('searchbox').fill('kimi')
  await expect(page.locator('article')).toHaveCount(1)
  expect(calls.at(-1)!.searchParams.get('q')).toBe('kimi')
  await page.getByRole('button', { name: '清除筛选' }).first().click()
  await page.getByRole('button', { name: '6', exact: true }).click()
  await expect(page.locator('article')).toHaveCount(5)
  await expect(page.locator('article[data-model="kimi-k3"]')).toBeVisible()
  expect(calls.at(-1)!.searchParams.get('offset')).toBe('120')
  await expect(page.getByRole('button', { name: '下一页' })).toBeDisabled()
  await page.reload()
  await expect(page.getByRole('button', { name: '6', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('article')).toHaveCount(5)
  expect(errors).toEqual([])
})

test('跨页详情和对比只按选中模型 ID 查询，不下载其他页', async ({ page }) => {
  const { calls } = await preparePaged(page)
  await page.goto('/pricing?model=kimi-k3&tab=code&pageSize=12&compare=demo-0,kimi-k3&comparing=true')
  await expect(page.getByRole('dialog')).toContainText('kimi-k3')
  await expect(page.getByRole('dialog', { name: 'ZZ Kimi K3' })).toBeVisible()
  await expect(page.locator('[data-slot="model-compare-workspace"]')).toHaveCount(0)
  await expect(page).not.toHaveURL(/comparing=/)
  await expect(page.getByRole('tab', { name: '调用示例' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('region', { name: '模型对比托盘' })).toContainText('已选 2 / 4 个模型')
  expect(calls).toHaveLength(3)
  expect(calls.every((url) => url.searchParams.get('offset') === '0')).toBe(true)
  expect(calls.filter((url) => url.searchParams.has('model')).map((url) => [url.searchParams.get('model'), url.searchParams.get('limit')])).toEqual([['demo-0', '1'], ['kimi-k3', '1']])
  await page.keyboard.press('Escape')
  await expect(page.locator('article')).toHaveCount(12)
  await expect(page.locator('article[data-model="kimi-k3"]')).toHaveCount(0)
  await page.evaluate(() => window.scrollTo(0, 400))
  const start = page.getByRole('button', { name: '开始对比' })
  await start.click()
  const table = page.getByRole('table', { name: '模型对比表' })
  await expect(table).toContainText('kimi-k3')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('tab', { name: '模型对比' })).toBeFocused()
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  await page.getByRole('button', { name: '返回目录' }).click()
  await expect(start).toBeFocused()
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(400)
  await expect(page.locator('article')).toHaveCount(12)
  await page.goBack()
  await expect(table).toContainText('kimi-k3')
  await page.goForward()
  await expect(start).toBeVisible()
  await expect(page).not.toHaveURL(/comparing=/)
  expect(calls).toHaveLength(3)
})

test('翻页加载期间不展示上一页，统计保持全目录数量', async ({ page }) => {
  const { state, calls } = await preparePaged(page)
  await page.goto('/pricing')
  await expect(page.locator('article')).toHaveCount(24)
  let release: () => void = () => undefined
  state.wait = new Promise<void>((resolve) => { release = resolve })
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(page.getByRole('status')).toBeVisible()
  await expect(page.locator('article')).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: '模型厂商' }).getByRole('button', { name: /OpenAI/ })).toContainText('124')
  release()
  await expect(page.locator('article')).toHaveCount(24)
  expect(calls.map((url) => url.searchParams.get('offset'))).toEqual(['0', '24'])
})

test('分组分页只补充当前页和选中详情的分组，并保留本人可见范围', async ({ page }) => {
  const manyGroups: PricingGroup[] = Array.from({ length: 125 }, (_, i) => ({ code: i === 0 ? 'default' : `group-${i}`, name: `分组 ${i}`, ratio: '1', is_default: i === 0, self_select: i < 124 }))
  const data = [...pagedModels.slice(0, 24), model('kimi-k3', 'Moonshot', 'ZZ Kimi K3', { groups: ['group-123', 'group-124'], chat_endpoints_by_group: { 'group-123': ['/v1/responses'], 'group-124': ['/v1/messages'] } })]
  const { calls } = await preparePaged(page, data, manyGroups)
  await page.addInitScript(() => localStorage.setItem('okapi.key', 'catalog-paged-user'))
  await page.route('**/api/me/groups', (route) => route.fulfill({ json: { current: 'default', data: [{ code: 'default' }, { code: 'group-123' }] } }))
  await page.goto('/pricing?vendor=moonshot&group=group-123&available=true&model=kimi-k3&tab=code')
  const drawer = page.getByRole('dialog')
  await expect(drawer.locator('#detail-group')).toHaveValue('group-123')
  await expect(drawer.getByLabel('接口模板', { exact: true })).toHaveValue('responses')
  await expect(drawer.locator('#example-template option')).toHaveCount(1)
  expect(await page.locator('#catalog-group option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'default', 'group-123'])
  await expect(drawer.getByText('分组 124', { exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('article[data-model="kimi-k3"]')).toBeVisible()
  expect(calls).toHaveLength(4)
  expect(calls.every((url) => url.searchParams.get('offset') === '0')).toBe(true)
  expect(calls.filter((url) => url.searchParams.get('group_offset') === '100')).toHaveLength(2)
})

for (const broken of ['empty', 'repeated', 'next', 'http'] as const) {
  test(`当前页异常显示错误，可原页重试：${broken}`, async ({ page }) => {
    const { state, calls } = await preparePaged(page)
    await page.goto('/pricing')
    await expect(page.locator('article')).toHaveCount(24)
    state.broken = broken
    await page.getByRole('button', { name: '下一页' }).click()
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(page.locator('article')).toHaveCount(0)
    expect(calls).toHaveLength(2)
    state.broken = undefined
    await page.getByRole('button', { name: '重试' }).click()
    await expect(page.locator('article')).toHaveCount(24)
    expect(calls.at(-1)!.searchParams.get('offset')).toBe('24')
  })
}

test('目录厂商超过 100 个时仅翻统计页，不追加模型页', async ({ page }) => {
  const data = Array.from({ length: 125 }, (_, i) => model(`vendor-${i}`, `Studio ${i}`, `Model ${i}`))
  const { calls } = await preparePaged(page, data)
  const stats: string[] = []
  page.on('request', (request) => { if (request.url().includes('/api/pricing/stats')) stats.push(request.url()) })
  await page.goto('/pricing')
  await expect(page.locator('article')).toHaveCount(24)
  await expect(page.getByRole('navigation', { name: '模型厂商' }).getByRole('button')).toHaveCount(126)
  expect(calls).toHaveLength(1)
  expect(stats).toHaveLength(2)
  expect(new URL(stats[1]).searchParams.get('vendor_offset')).toBe('100')
})

test('目录按显式厂商归一，零价、未知价和不同计费单位分开处理', () => {
  expect(modelVendor(model('gpt-private', 'My lab', null))).toEqual({ id: 'custom:my lab', name: 'My lab' })
  expect(modelVendor(model('gpt-private', null, null)).id).toBe('other')
  expect(modelVendor(model('x', 'Qwen', null)).id).toBe(modelVendor(model('y', 'Alibaba', null)).id)
  expect(modelVendor(model('x', '__proto__', null)).name).toBe('__proto__')
  expect(modelCapabilities(model('x', null, null, { capabilities: { tools: false, arbitrary: true } }))).toEqual([])
  expect(modelVendor(model('x', '通义千问', null)).id).toBe('alibaba')
  expect(nonnegative('')).toBeNull()
  expect(nonnegative('NaN')).toBeNull()
  expect(nonnegative('-1')).toBeNull()
  expect(nonnegative('0')).toBe(0)
  expect(modelPrice(models[0], 'input', 0)).toBe(0)
  expect(modelPrice(models[0], 'output', 0.5, '1K')).toBe(4000)
  expect(modelPrice(models[12], 'call', 0.5)).toBe(20000)
  expect(modelPrice(models[12], 'input', 1)).toBeNull()
  expect(modelPrice(models[4], 'input', 1)).toBeNull()
  expect(modelPrice(models[13], 'input', 1)).toBeNull()
  expect(modelPrice(model('x', null, null, { per_call_price_micro: null, mode: 'per_call' }), 'call', 1)).toBeNull()
  expect(modelPrice(model('x', null, null, { audio_ratio: '3', audio_completion_ratio: '2' }), 'audioOut', 0.5)).toBe(6000000)
  expect(formatUnitPrice(modelPrice(models[9], 'input', 1, '1K'), 'en')).toBe('$0.00000001')
  expect(formatUnitPrice(0.001, 'en')).toBe('<$0.00000001')
  expect([models[4], models[12], models[0], models[9]].sort((a, b) => compareModels(a, b, 'input', 1, 'en')).slice(0, 2).map((m) => m.model)).toEqual(['qwen-plus', 'gpt-4.1'])
})

test('调用示例按分组过滤协议，仅 Responses 时不再提供 Chat 模板', async ({ page }) => {
  await prepare(page, [model('gpt-test', 'OpenAI', 'GPT Test', { chat_endpoints_by_group: {
    default: ['/v1/responses', '/v1/responses/compact'], economy: ['/v1/chat/completions', '/v1/responses'],
  } })])
  await page.goto('/pricing?model=gpt-test&tab=code&group=default')
  const drawer = page.getByRole('dialog')
  await expect(drawer.getByLabel('接口模板', { exact: true })).toHaveValue('responses')
  await expect(drawer.locator('#example-template option')).toHaveCount(1)
  await expect(drawer.getByLabel('生成的调用示例')).toContainText('/v1/responses')
  await expect(drawer.getByLabel('生成的调用示例')).toContainText('"input":')
  await page.screenshot({ path: 'test-results/responses-only-example.png', animations: 'disabled' })
  await drawer.getByRole('tab', { name: '价格与详情' }).click()
  await drawer.getByLabel('按分组查看').selectOption('economy')
  await drawer.getByRole('tab', { name: '调用示例' }).click()
  await drawer.getByLabel('接口模板', { exact: true }).selectOption('chat')
  await expect(drawer.getByLabel('生成的调用示例')).toContainText('/v1/chat/completions')
})

test('桌面厂商图标、搜索和能力筛选清晰可用，条件变化重新请求', async ({ page }) => {
  const { calls, errors } = await prepare(page)
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto('/pricing')
  await expect(page.getByRole('heading', { name: '模型广场', exact: true })).toBeVisible()
  await expect(page.locator('article[data-model]')).toHaveCount(14)
  await expect.poll(() => page.locator('img[src^="/vendor-icons/"]').evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0))).toBe(true)
  await page.screenshot({ path: 'test-results/catalog-desktop.png', animations: 'disabled' })
  const vendors = page.getByRole('navigation', { name: '模型厂商' })
  await vendors.getByRole('button', { name: /Alibaba/ }).click()
  await expect(page.locator('article[data-model]')).toHaveCount(2)
  await expect(page).toHaveURL(/vendor=alibaba/)
  await page.getByRole('searchbox').fill('PLUS')
  await expect(page.locator('article[data-model]')).toHaveCount(1)
  await page.getByRole('searchbox').fill('not found')
  await expect(page.getByText('换个关键词，或清除厂商和能力筛选。')).toBeVisible()
  await page.getByRole('button', { name: '清除筛选' }).first().click()
  await page.getByLabel('模型能力', { exact: true }).selectOption('reasoning')
  await expect(page.locator('article[data-model]')).toHaveCount(3)
  await page.getByLabel('仅看已接入').check()
  await expect(page.locator('article[data-model]')).toHaveCount(3)
  expect(calls.filter((c) => c === '/api/pricing').length).toBeGreaterThan(1)
  expect(errors).toEqual([])
})

test('模型详情：桌面双列对照单价和试算，切换到手机全屏不丢输入', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await prepare(page)
  await page.goto('/pricing?model=claude-sonnet-4')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toHaveAttribute('data-placement', 'center')
  const amount = dialog.locator('#sim-prompt')
  await expect(amount).toBeVisible()
  const price = await dialog.locator('#detail-group').boundingBox()
  expect((await amount.boundingBox())!.x).toBeGreaterThan(price!.x + price!.width)
  await expect(dialog.locator('#model-details-panel [aria-live=polite]')).toBeInViewport({ ratio: 1 })
  await amount.fill('8750')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(dialog).toHaveAttribute('data-placement', 'fullscreen')
  await expect(amount).toHaveValue('8750')
  await dialog.locator('#model-detail-tabs-details').press('Tab')
  await expect(dialog.locator('#detail-group')).toBeFocused()
  await dialog.locator('#model-detail-tabs-code').click()
  await expect(dialog.locator('#model-code-panel')).toBeVisible()
  await dialog.locator('#model-detail-tabs-details').click()
  await expect(amount).toHaveValue('8750')
  expect(await dialog.locator('[data-slot=drawer-body]').evaluate(n => n.scrollWidth <= n.clientWidth)).toBe(true)
})

test('分组联动按次费用和零价，详情复制与模拟器校验，关闭恢复焦点', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await prepare(page)
  await page.goto('/pricing?vendor=custom%3Acustom%20studio')
  const card = page.locator('article[data-model="image-studio"]')
  await page.getByLabel('按分组查看').selectOption('economy')
  await expect(card).toContainText('US$0.02')
  await card.getByRole('button', { name: '价格与详情' }).click()
  const drawer = page.getByRole('dialog')
  await expect(drawer).toBeVisible()
  await drawer.getByRole('button', { name: '复制模型 ID' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('image-studio')
  await drawer.getByLabel('调用次数').fill('3')
  await expect(drawer.locator('[aria-live="polite"]')).toContainText('US$0.06')
  await drawer.getByLabel('按分组查看').selectOption('free')
  await expect(drawer.locator('[aria-live="polite"]')).toContainText('US$0.00')
  await drawer.getByLabel('调用次数').fill('-1')
  await expect(drawer.getByRole('alert')).toBeVisible()
  // fill/selectOption do not move the pointer off the copy button. Dismiss its
  // hover tooltip first: Escape belongs to the topmost layer while it is open.
  await drawer.getByLabel('调用次数').hover()
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)
  await expect(card.getByRole('button', { name: '价格与详情' })).toBeFocused()
  await expect(card).toContainText('US$0.00')
  await expect(card).toContainText('该分组不可用')
})

test('深链接保持表格、单位和筛选；Token 详情计算与未知规格区分', async ({ page }) => {
  await prepare(page)
  await page.goto('/pricing?vendor=openai&view=table&unit=1K&group=economy&sort=input')
  await expect(page.locator('tbody tr')).toHaveCount(2)
  await expect(page.locator('tbody tr').first()).toContainText('GPT-4.1 mini')
  await expect(page.locator('tbody tr').first()).toContainText('US$0.0002')
  await page.reload()
  await expect(page.getByRole('button', { name: '1K tokens', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '查看 GPT-4.1 详情', exact: true }).first().click()
  const drawer = page.getByRole('dialog')
  await expect(drawer).toContainText('128,000 tokens')
  await drawer.getByLabel('其中缓存读取').fill('600')
  await drawer.getByLabel('其中缓存写入').fill('500')
  await expect(drawer.getByRole('alert')).toBeVisible()
  await drawer.getByLabel('其中缓存写入').fill('400')
  await expect(drawer.getByRole('alert')).toHaveCount(0)
  await expect(drawer.locator('[aria-live="polite"]')).toContainText('US$0.00255')
  await page.goBack()
  await expect(drawer).toHaveCount(0)
  await expect(page.locator('tbody tr')).toHaveCount(2)
})

test('阶梯价不冒充固定价，未声明能力不推断；小额 1K 单价不归零', async ({ page }) => {
  await prepare(page)
  await page.goto('/pricing?model=gemini-2.5-pro')
  const drawer = page.getByRole('dialog')
  await expect(drawer).toContainText('按规则计算')
  await expect(drawer.getByText('定价模拟器')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.goto('/pricing?model=private-model-with-a-very-long-canonical-identifier-v2.0')
  // Context, output limit, input and output modalities remain explicitly unknown.
  await expect(drawer.getByText('未提供', { exact: true })).toHaveCount(4)
  await expect(drawer).toContainText('尚未提供模型能力信息')
  await expect(drawer).not.toContainText('图像理解')
  await page.keyboard.press('Escape')
  await page.goto('/pricing?vendor=alibaba&unit=1K&q=plus')
  await expect(page.locator('article')).toContainText('US$0.00000001')

  await page.goto('/pricing?model=does-not-exist')
  await expect(page.getByText('此模型未发布或已下架。')).toBeVisible()
  await page
    .getByRole('status')
    .filter({ hasText: '此模型未发布或已下架。' })
    .getByRole('button', { name: '关闭' })
    .click()
  await expect(page).not.toHaveURL(/model=/)
})

test('模型广场：窄屏点击额外能力可阅读，关闭后不跳到详情', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  await prepare(page)
  await page.goto('/pricing')
  const more = page.locator('article[data-model="gemini-2.5-pro"]').getByRole('button').filter({ hasText: /^\+1$/ })
  await more.click()
  const tip = page.getByRole('tooltip')
  await expect(tip).toBeVisible()
  await expect(tip).toHaveText((await more.getAttribute('aria-label'))!)
  await expect(tip).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await expect(tip).toHaveCount(0)
  await expect(more).toBeFocused()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('模型广场：减少动态时可用键盘收展筛选，切回桌面控件可用', async ({ page }) => {
  await prepare(page, models, 'en')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/pricing')
  const toggle = page.getByRole('button', { name: /Filters & pricing/ })
  const group = page.getByLabel('View as group')
  await toggle.press('Enter')
  await group.selectOption('economy')
  await toggle.press('Space')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(group).toBeVisible()
  await expect(group).toHaveValue('economy')
  await page.keyboard.press('Tab')
  await expect(page.locator('#catalog-filters :focus')).toHaveCount(0)
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(toggle).toBeHidden()
  await expect(group).toHaveValue('economy')
  await group.focus()
  await expect(group).toBeFocused()
})

test('窄屏模型目录：折叠仍显示筛选条件，清除条件保留厂商、关键词、计价和对比', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page)
  await page.goto('/pricing?vendor=openai&q=gpt&capability=tools&available=true&group=economy&unit=1K&compare=gpt-4.1,gpt-4.1-mini')
  const panel = page.locator('[data-slot=catalog-applied]')
  await expect(panel).toContainText('工具调用')
  await expect(panel).toContainText('仅看已接入')
  const params = () => new URL(page.url()).searchParams
  await panel.getByRole('button', { name: '清除条件' }).press('Enter')
  await expect(panel).toHaveCount(0)
  await expect(page.getByRole('button', { name: /筛选与计价/ })).toBeFocused()
  for (const key of ['capability', 'available']) expect(params().has(key)).toBe(false)
  expect(params().get('vendor')).toBe('openai')
  expect(params().get('group')).toBe('economy')
  expect(params().get('q')).toBe('gpt')
  expect(params().get('unit')).toBe('1K')
  expect(params().get('compare')).toBe('gpt-4.1,gpt-4.1-mini')
})

test('窄屏模型目录：旧链接的未知能力可清除，长模型 ID 只展示一次且可完整复制', async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 844 })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await prepare(page)
  const id = 'private-model-with-a-very-long-canonical-identifier-v2.0'
  await page.goto('/pricing?capability=legacy-feature&q=private-model')
  const applied = page.locator('[data-slot=catalog-applied]')
  await expect(applied.getByText('legacy-feature', { exact: true })).toBeVisible()
  await applied.getByRole('button', { name: '清除条件' }).click()
  const card = page.locator(`article[data-model="${id}"]`)
  await expect(card.getByText(id, { exact: true })).toHaveCount(1)
  await card.getByRole('button', { name: '复制模型 ID' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(id)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await card.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
})

test('移动端深色英文目录与详情不横向溢出', async ({ page }) => {
  const { errors } = await prepare(page, models, 'en', true)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/pricing?vendor=anthropic')
  await expect(page.locator('article')).toHaveCount(2)
  await expect(page.locator('html')).toHaveClass(/dark/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect((await page.locator('article').first().boundingBox())!.y).toBeLessThan(600)
  await page.screenshot({ path: 'test-results/catalog-mobile-dark.png', fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: /Filters & pricing/ }).click()
  await page.getByLabel('View as group').selectOption('economy')
  await page.getByRole('button', { name: /Filters & pricing/ }).click()
  await expect(page.getByLabel('View as group')).toHaveValue('economy')
  await expect(page.locator('article').first()).toContainText('$0.40')
  await page.locator('article').first().getByRole('button', { name: 'Pricing & details' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  expect(await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: 'test-results/catalog-detail-dark.png', animations: 'disabled' })
  expect(errors).toEqual([])
})

test('大目录按页浏览，页码可刷新和返回，筛选及页容量变化后复位', async ({ page }) => {
  await prepare(page, Array.from({ length: 55 }, (_, i) => model(`model-${i}`, i < 28 ? 'OpenAI' : 'Anthropic', `Model ${i}`)))
  await page.goto('/pricing')
  await expect(page.locator('article')).toHaveCount(24)
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(page.locator('article')).toHaveCount(24)
  await expect(page).toHaveURL(/page=2/)
  await page.reload()
  await expect(page.getByRole('button', { name: '2', exact: true })).toHaveAttribute('aria-current', 'page')
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(page.locator('article')).toHaveCount(7)
  await expect(page.getByRole('button', { name: '下一页' })).toBeDisabled()
  await page.goBack()
  await expect(page.locator('article')).toHaveCount(24)
  await page.getByRole('navigation', { name: '模型厂商' }).getByRole('button', { name: /Anthropic/ }).click()
  await expect(page.locator('article')).toHaveCount(24)
  await expect(page.getByRole('button', { name: '上一页' })).toBeDisabled()
  await page.getByLabel('每页数量').selectOption('12')
  await expect(page.locator('article')).toHaveCount(12)
  await page.getByRole('button', { name: '下一页' }).click()
  await page.getByLabel('每页数量').selectOption('48')
  await expect(page.locator('article')).toHaveCount(27)
  await expect(page.getByRole('button', { name: '下一页' })).toHaveCount(0)
  await page.goto('/pricing?page=999&pageSize=12')
  await expect(page.locator('article')).toHaveCount(7)
  await expect(page.getByRole('button', { name: '5', exact: true })).toHaveAttribute('aria-current', 'page')
})

test('加载、失败与空目录各有明确状态', async ({ page }) => {
  await prepare(page, [])
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/pricing?*', async (route) => { await gate; await route.fulfill({ status: 403, json: { error: { code: 'permission_denied' } } }) })
  await page.goto('/pricing')
  await expect(page.getByRole('status')).toBeVisible()
  await expect(page.getByText('本站暂未发布模型价格。')).toHaveCount(0)
  release()
  await expect(page.getByRole('alert')).toBeVisible()
  await page.unroute('**/api/pricing?*')
  await page.getByRole('button', { name: '重试' }).click()
  await expect(page.getByText('本站暂未发布模型价格。')).toBeVisible()
})

test('调用示例可编辑与复制，地址指向网关，密钥不进入代码或链接', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const { calls, errors } = await prepare(page)
  await page.addInitScript(() => localStorage.setItem('okapi.key', 'private-session-key-not-for-snippets'))
  await page.goto('/pricing?vendor=openai')
  await page.locator('article[data-model="gpt-4.1"]').getByRole('button', { name: '调用示例' }).click()
  const drawer = page.getByRole('dialog')
  await expect(drawer.getByRole('tab', { name: '调用示例' })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(/tab=code/)
  await expect(drawer.getByLabel('接口基础地址（Base URL）')).toHaveValue(defaultApiBase(new URL(page.url()).origin))
  await drawer.getByRole('button', { name: '复制请求 URL' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${defaultApiBase(new URL(page.url()).origin)}/chat/completions`)
  await drawer.getByLabel('接口基础地址（Base URL）').fill('https://gateway.example.com/api/v1/')
  await drawer.getByText('编辑请求输入', { exact: true }).click()
  await drawer.getByLabel('请求输入', { exact: true }).fill('Tell me about "quoted" text and $HOME.\n你好')
  await drawer.getByLabel('流式响应').check()
  await drawer.getByRole('button', { name: '复制示例', exact: true }).click()
  const command = await page.evaluate(() => navigator.clipboard.readText())
  expect(command).toContain('https://gateway.example.com/api/v1/chat/completions')
  expect(command).toContain('--no-buffer')
  expect(command).toContain('"stream": true')
  expect(command).toContain('"model": "gpt-4.1"')
  expect(command).not.toContain('private-session-key-not-for-snippets')
  expect(page.url()).not.toContain('private-session-key-not-for-snippets')
  await drawer.getByText('设置 API Key', { exact: true }).click()
  await drawer.getByRole('button', { name: '复制环境变量命令' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("export OKAPI_API_KEY='YOUR_API_KEY'")
  await drawer.getByRole('tab', { name: '价格与详情' }).click()
  await drawer.getByRole('tab', { name: '调用示例' }).click()
  await expect(drawer.getByLabel('请求输入', { exact: true })).toHaveValue('Tell me about "quoted" text and $HOME.\n你好')
  await drawer.getByLabel('接口模板').selectOption('embeddings')
  await expect(drawer.getByLabel('流式响应')).toHaveCount(0)
  await drawer.getByRole('group', { name: '示例语言' }).getByRole('button', { name: 'JSON', exact: true }).click()
  const body = JSON.parse(await drawer.getByLabel('生成的调用示例').innerText())
  expect(body).toEqual({ model: 'gpt-4.1', input: 'Tell me about "quoted" text and $HOME.\n你好' })
  const download = page.waitForEvent('download')
  await drawer.getByRole('button', { name: '下载 .sh 脚本' }).click()
  expect((await download).suggestedFilename()).toBe('okapi-embeddings.sh')
  await drawer.getByLabel('接口基础地址（Base URL）').fill('https://user:password@example.com/v1?key=secret')
  await expect(drawer.getByRole('alert')).toBeVisible()
  await expect(drawer.getByRole('button', { name: '复制示例' })).toBeDisabled()
  await expect(drawer.getByRole('button', { name: '下载 .sh 脚本' })).toBeDisabled()
  await page.reload()
  await expect(drawer.getByRole('tab', { name: '调用示例' })).toHaveAttribute('aria-selected', 'true')
  expect(calls.filter((path) => path === '/api/pricing')).toHaveLength(4)
  expect(errors).toEqual([])
  await page.screenshot({ path: 'test-results/catalog-api-examples.png', animations: 'disabled' })
})

test('调用示例：已复制只属于当前内容，切换语言和修改地址不替用户写剪贴板', async ({ page }) => {
  await prepare(page)
  await page.addInitScript(() => {
    let text = ''
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (value: string) => { text = value }, readText: async () => text,
    } })
  })
  await page.goto('/pricing?vendor=openai')
  await page.locator('article[data-model="gpt-4.1"]').getByRole('button', { name: '调用示例' }).click()
  const drawer = page.getByRole('dialog')
  const copy = drawer.getByRole('button', { name: '复制示例', exact: true })
  const copied = drawer.getByRole('button', { name: '已复制到剪贴板', exact: true })
  await copy.click()
  await expect(copied).toBeVisible()
  await drawer.getByRole('button', { name: 'Python', exact: true }).click()
  await expect(copy).toBeVisible({ timeout: 600 })
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^curl /)
  await copy.click()
  await expect(copied).toBeVisible()
  await drawer.locator('#example-base').fill('https://changed.example.test/v1')
  await expect(copy).toBeVisible({ timeout: 600 })
  const saved = await page.evaluate(() => navigator.clipboard.readText())
  expect(saved).toContain('import ')
  expect(saved).not.toContain('changed.example.test')
})

test('手机调用页签支持键盘与窄屏，已声明向量模型使用向量模板', async ({ page }) => {
  const { errors } = await prepare(page, [model('my-embedding-model', 'OpenAI', 'Text embeddings', { capabilities: { embedding: true } })], 'en', true)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/pricing?model=my-embedding-model&tab=code')
  const drawer = page.getByRole('dialog')
  await expect(drawer.getByLabel('Endpoint template')).toHaveValue('embeddings')
  await expect(drawer.getByRole('tab', { name: 'API examples' })).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  await expect(drawer.getByRole('tab', { name: 'Pricing & details' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(drawer.getByRole('tab', { name: 'API examples' })).toHaveAttribute('aria-selected', 'true')
  expect(await drawer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await drawer.getByRole('group', { name: 'Example language' }).getByRole('button', { name: 'JavaScript' }).click()
  await expect(drawer.getByLabel('Generated API example')).toContainText('process.env.OKAPI_API_KEY')
  await page.screenshot({ path: 'test-results/catalog-api-mobile.png', animations: 'disabled' })
  expect(errors).toEqual([])
})

const privateGroups = [
  ...groups,
  { code: 'assigned', name: '本人专属组', ratio: '0.8', self_select: false },
  { code: 'hidden', name: '他人内部组', ratio: '0.1', self_select: false },
]
const scopedModel = model('scoped-model', 'OpenAI', 'Scoped model', {
  groups: privateGroups.map((g) => g.code),
  chat_endpoints_by_group: Object.fromEntries(privateGroups.map((g) => [g.code, g.code === 'hidden' ? ['/v1/messages'] : ['/v1/responses']])),
})
async function visibilityFixture(page: Page, signedIn: boolean) {
  await prepare(page, [scopedModel])
  if (signedIn) await page.addInitScript(() => localStorage.setItem('okapi.key', 'catalog-user-a'))
  await page.route('**/api/pricing?*', (route) => route.fulfill({ json: catalogReply(new URL(route.request().url()), [scopedModel], privateGroups) }))
  await page.route('**/api/me/groups', (route) => route.fulfill({ json: {
    current: 'default', data: ['default', 'economy', ...(route.request().headers().authorization === 'Bearer catalog-user-a' ? ['assigned'] : [])].map((code) => ({ code })),
  } }))
}

test('分组可见性：游客只看公开与默认，URL 不会重新加入私有组', async ({ page }) => {
  await visibilityFixture(page, false)
  await page.goto('/pricing?group=hidden&model=scoped-model')
  await expect(page).not.toHaveURL(/group=hidden/)
  expect(await page.locator('#catalog-group option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'default', 'economy', 'free'])
  const drawer = page.getByRole('dialog')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByText('他人内部组', { exact: true })).toHaveCount(0)
  await expect(drawer.getByText('本人专属组', { exact: true })).toHaveCount(0)
  expect(await page.locator('#detail-group option').allTextContents()).not.toContain('他人内部组 ×0.1')
  await drawer.getByRole('tab', { name: '调用示例' }).click()
  expect(await drawer.getByLabel('接口模板').locator('option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value))).toEqual(['responses'])
})

test('分组可见性：用户含管理员分配组，详情与价格候选一致，切换账号无缓存串用', async ({ page }) => {
  await visibilityFixture(page, true)
  await page.goto('/pricing?group=assigned&model=scoped-model')
  await expect(page.locator('#detail-group')).toHaveValue('assigned')
  expect(await page.locator('#detail-group option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'default', 'economy', 'assigned'])
  await expect(page.getByRole('dialog').getByText('他人内部组', { exact: true })).toHaveCount(0)
  // Change the fixture identity without a full reload: previous private query data must not survive.
  await page.evaluate(() => localStorage.setItem('okapi.key', 'catalog-user-b'))
  await page.locator('#detail-group').selectOption('default')
  await expect(page.locator('#detail-group option[value="assigned"]')).toHaveCount(0)
  await expect(page.locator('#catalog-group')).toBeEnabled()
  expect(await page.locator('#catalog-group option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'default', 'economy'])
})

test('分组可见性：权限加载期间不闪现全部组，失败不回退公开目录，重试恢复', async ({ page }) => {
  await visibilityFixture(page, true)
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  let failed = true
  await page.route('**/api/me/groups', async (route) => {
    await gate
    return failed ? route.fulfill({ status: 503, json: { error: { code: 'internal_error' } } })
      : route.fulfill({ json: { current: 'default', data: [{ code: 'default' }] } })
  })
  await page.goto('/pricing?group=assigned')
  await expect(page.locator('#catalog-group')).toBeDisabled()
  await expect(page.locator('#catalog-group option')).toHaveCount(1)
  await expect(page.locator('article')).toHaveCount(0)
  release()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.locator('#catalog-group')).toBeDisabled()
  await expect(page.locator('article')).toHaveCount(0)
  failed = false
  await page.getByRole('button', { name: '重试' }).click()
  await expect(page.locator('#catalog-group')).toBeEnabled()
  await expect(page).not.toHaveURL(/group=assigned/)
  expect(await page.locator('#catalog-group option').allTextContents()).toHaveLength(2)
})

test('上下文窗口按 K / M 写，精确值留在悬停与详情里', async ({ page }) => {
  await prepare(page)
  await page.goto('/pricing')
  for (const [id, text, exact] of [['gpt-4.1', '128K 上下文', '128,000'], ['claude-sonnet-4', '200K 上下文', '200,000'], ['gemini-2.5-pro', '1M 上下文', '1,048,576'], ['deepseek-chat', '64K 上下文', '65,536'], ['qwen3-32b', '32K 上下文', '32,768']]) {
    const tag = page.locator(`[data-model="${id}"]`).first().getByText(text, { exact: true })
    await expect(tag).toBeVisible()
    await expect(tag).toHaveAttribute('title', `上下文 ${exact} tokens`)
  }
  await expect(page.getByText(/万 上下文/)).toHaveCount(0)
  await page.goto('/pricing?model=gpt-4.1')
  await expect(page.getByRole('dialog')).toContainText('128,000 tokens')
})

test('详情的价格明细不再把输入 / 输出重复列一遍', async ({ page }) => {
  await prepare(page)
  await page.goto('/pricing?model=gpt-4.1')
  const drawer = page.getByRole('dialog')
  await expect(drawer.getByText('完整计价', { exact: true })).toBeVisible()
  await expect(drawer.locator('dt').filter({ hasText: /^(输入|输出)$/ })).toHaveCount(0)
  await expect(drawer.locator('dt').filter({ hasText: /^缓存读取$/ })).toHaveCount(1)
  await expect(drawer).toContainText('US$2.00')
})

test('模型对比：加入、托盘计数、并排表标出同行最低 / 最高，进 URL 可恢复，移出与清空', async ({ page }) => {
  await prepare(page)
  await page.goto('/pricing')
  const tray = page.getByRole('region', { name: '模型对比托盘' })
  await expect(tray).toHaveCount(0)
  // 托盘里的"移出"按钮与卡片开关同名；只有卡片开关带 aria-pressed，已选状态用它区分
  const toggle = (name: string, added = false) => page.getByRole('button', added ? { name: `将 ${name} 移出对比`, exact: true, pressed: true } : { name: `将 ${name} 加入对比`, exact: true })
  await toggle('GPT-4.1').click()
  await expect(tray).toContainText('已选 1 / 4 个模型')
  await expect(tray).toContainText('至少选择 2 个模型才能对比')
  await expect(tray.getByRole('button', { name: '开始对比' })).toBeDisabled()
  await expect(toggle('GPT-4.1', true)).toHaveAttribute('aria-pressed', 'true')
  await toggle('GPT-4.1 mini').click()
  await toggle('Claude Sonnet 4').click()
  await expect(tray).toContainText('已选 3 / 4 个模型')
  await tray.getByRole('button', { name: '开始对比' }).click()
  await expect(page).toHaveURL(/compare=gpt-4\.1(%2C|,)gpt-4\.1-mini(%2C|,)claude-sonnet-4/)
  await expect(page).toHaveURL(/comparing=true/)
  const workspace = page.locator('[data-slot="model-compare-workspace"]')
  const table = workspace.getByRole('table', { name: '模型对比表' })
  await expect(workspace).toBeVisible()
  await expect(page.getByRole('tab', { name: '模型对比' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(tray).toHaveCount(0)
  await expect(table.getByRole('columnheader')).toHaveCount(4)
  await expect(table.getByRole('rowheader').first()).toHaveCSS('position', 'sticky')
  const row = (label: string) => table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: label, exact: true }) })
  await expect(row('输入 / 1M')).toContainText('US$2.00')
  await expect(row('输入 / 1M')).toContainText('US$0.40')
  await expect(row('输入 / 1M')).toContainText('US$3.00')
  await expect(row('输入 / 1M').getByText('同行最低', { exact: true })).toHaveCount(1)
  await expect(row('输入 / 1M').getByText('同行最低', { exact: true }).locator('xpath=ancestor::td')).toContainText('US$0.40')
  await expect(row('上下文窗口').getByText('同行最高', { exact: true })).toHaveCount(1)
  await expect(row('上下文窗口').getByText('同行最高', { exact: true }).locator('xpath=ancestor::td')).toContainText('200K')
  // 三个模型能力相同：同行全部相同 / 只有部分支持时不标"最优"，能力行只显示支持与否
  await expect(row('图像理解').getByText('同行最低', { exact: true })).toHaveCount(0)
  await expect(row('图像理解').locator('svg')).toHaveCount(3)
  await page.reload()
  await expect(table).toContainText('Claude Sonnet 4')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await workspace.getByRole('button', { name: '将 GPT-4.1 移出对比', exact: true }).click()
  await expect(workspace.getByRole('button', { name: '将 GPT-4.1 移出对比', exact: true })).toHaveCount(0)
  await expect(workspace.getByRole('button', { name: '将 GPT-4.1 mini 移出对比', exact: true })).toHaveCount(1)
  await expect(table.getByRole('columnheader')).toHaveCount(3)
  await workspace.getByRole('button', { name: '将 GPT-4.1 mini 移出对比', exact: true }).click()
  await expect(workspace).toHaveCount(0)
  await expect(page.getByRole('searchbox')).toBeVisible()
  await expect(page.getByRole('dialog', { name: '模型对比' })).toHaveCount(0)
  await expect(page).not.toHaveURL(/comparing=/)
  await expect(tray).toContainText('已选 1 / 4 个模型')
  await tray.getByRole('button', { name: '清空' }).click()
  await expect(tray).toHaveCount(0)
  await expect(page).not.toHaveURL(/compare=/)
})

test('模型对比：最多 4 个，满员后其余开关禁用并说明原因；表格视图同样可加入', async ({ page }) => {
  await prepare(page)
  await page.goto('/pricing?view=table')
  for (const name of ['GPT-4.1', 'GPT-4.1 mini', 'Claude Sonnet 4', 'Claude Haiku 3.5']) await page.getByRole('button', { name: `将 ${name} 加入对比`, exact: true }).click()
  const tray = page.getByRole('region', { name: '模型对比托盘' })
  await expect(tray).toContainText('已选 4 / 4 个模型')
  const fifth = page.getByRole('button', { name: '将 Gemini 2.5 Pro 加入对比', exact: true })
  await expect(fifth).toBeDisabled()
  await expect(fifth).toHaveAttribute('title', '最多同时对比 4 个模型')
  await page.getByRole('tab', { name: '模型对比' }).click()
  const comparison = page.getByRole('table', { name: '模型对比表' })
  await expect(comparison.getByRole('columnheader')).toHaveCount(5)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('tab', { name: '模型目录' }).click()
  await expect(page).toHaveURL(/view=table/)
  await expect(tray).toContainText('已选 4 / 4 个模型')
  await expect(fifth).toBeDisabled()
  // 已选中的仍可取消，取消后释放名额
  await page.getByRole('button', { name: '将 GPT-4.1 移出对比', exact: true, pressed: true }).click()
  await expect(fifth).toBeEnabled()
  // 分享链接里已不存在的模型 ID 被忽略，不占名额
  await page.goto('/pricing?compare=gpt-4.1,ghost-model&comparing=true')
  await expect(tray).toContainText('已选 1 / 4 个模型')
  await expect(page).not.toHaveURL(/ghost-model|comparing=/)
  await expect(page.getByRole('searchbox')).toBeVisible()
  await page.goto('/pricing?compare=missing-a,missing-b&comparing=true')
  await expect(page).not.toHaveURL(/compare=|comparing=/)
  await expect(page.locator('article')).toHaveCount(models.length)
  await expect(tray).toHaveCount(0)
})

test('门户模型对比：跨页分享链接保留筛选、计价分组和单位，手机横滑不丢首列', async ({ page }) => {
  const { calls, errors } = await preparePaged(page)
  await page.addInitScript(() => localStorage.setItem('okapi.key', 'catalog-portal-user'))
  await page.route('**/api/me', (route) => route.fulfill({ json: {
    user_id: 1, username: 'catalog', key_id: 1, role: 1, permissions: [], group: 'default',
    balance_micro: 10000000, balance_expires_at: null, subscription_remaining_micro: 0, subscription_until_unix: 0,
  } }))
  await page.route('**/api/me/groups', (route) => route.fulfill({ json: { current: 'default', data: [{ code: 'default' }, { code: 'economy' }] } }))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/portal/models?q=demo&vendor=openai&available=true&group=economy&unit=1K&sort=input&view=table&page=2&pageSize=12&compare=demo-0,demo-1,demo-2,kimi-k3&comparing=true')
  const workspace = page.locator('[data-slot="model-compare-workspace"]')
  const table = workspace.getByRole('table', { name: '模型对比表' })
  const viewport = workspace.locator('[data-slot="table-viewport"]')
  await expect(table).toContainText('ZZ Kimi K3')
  await expect(workspace.getByRole('combobox')).toHaveValue('economy')
  await expect(table.getByRole('row').filter({ hasText: '输入 / 1K' })).toContainText('US$0.001')
  await expect(page.getByRole('navigation', { name: '功能导航' })).toBeVisible()
  expect(await viewport.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  expect(calls.filter((url) => !url.searchParams.has('model')).map((url) => url.searchParams.get('offset'))).toEqual(['12'])
  expect(calls.filter((url) => url.searchParams.has('model')).map((url) => url.searchParams.get('model')).sort()).toEqual(['demo-0', 'demo-1', 'demo-2', 'kimi-k3'])
  await page.reload()
  await expect(table.getByRole('columnheader')).toHaveCount(5)
  await expect(page).toHaveURL(/\/portal\/models\?.*comparing=true/)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.setViewportSize({ width: 360, height: 780 })
  const pinned = table.getByRole('rowheader', { name: '输入 / 1K', exact: true })
  const right = workspace.getByRole('button', { name: '查看右侧列' })
  await expect(right).toBeEnabled()
  const left = await pinned.evaluate((el) => el.getBoundingClientRect().left)
  await right.click()
  await expect.poll(() => viewport.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0)
  expect(await pinned.evaluate((el) => el.getBoundingClientRect().left)).toBeCloseTo(left, 0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await workspace.getByRole('button', { name: '1M tokens', exact: true }).click()
  await expect(table.getByRole('row').filter({ hasText: '输入 / 1M' })).toContainText('US$1.00')
  await page.getByRole('tab', { name: '模型目录' }).click()
  await page.setViewportSize({ width: 1440, height: 900 })
  const main = page.getByRole('main')
  await expect(main.getByRole('searchbox')).toHaveValue('demo')
  await expect(main.getByRole('button', { name: /OpenAI/, pressed: true })).toBeVisible()
  await expect(main.getByLabel('仅看已接入')).toBeChecked()
  await expect(main.locator('#catalog-group')).toHaveValue('economy')
  await expect(main.locator('#catalog-group option[value="free"]')).toHaveCount(0)
  await expect(main.getByRole('button', { name: '1M tokens', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(main.getByLabel('排序方式')).toHaveValue('input')
  await expect(main.getByRole('button', { name: '表格', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(main.getByLabel('每页数量')).toHaveValue('12')
  await expect(main.getByRole('button', { name: '2', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(main.locator('tbody tr[data-model]')).toHaveCount(12)
  await expect(main.getByRole('region', { name: '模型对比托盘' })).toContainText('已选 4 / 4 个模型')
  await expect(page).not.toHaveURL(/comparing=/)
  expect(errors).toEqual([])
})
