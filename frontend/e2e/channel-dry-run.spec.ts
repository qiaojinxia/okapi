import { expect, test, type Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const simulate = '**/admin/channels/simulate-behavior'

async function openDryRun(page: Page) {
  const channel = { id: 42, name: 'dry-run-demo', provider: 'openai', api_base: 'https://up.example/v1',
    models: ['model-A'], status: 1, priority: 0, cost_milli: 1000, keys: [], settings: {}, pools: [], pool_members: [] }
  const calls: Record<string, unknown>[] = []
  await page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'dry-run-fixture')
    localStorage.setItem('okapi.lang', 'zh-CN')
  })
  await page.route('**/*', route => {
    const req = route.request(), path = new URL(req.url()).pathname
    if (req.isNavigationRequest()) return route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    expect(req.method(), path).toBe('GET')
    return route.fulfill({ json: path === '/api/me' ? { user_id: 1, key_id: 1, group: 'default', role: 100, permissions: ['*'], balance_micro: 0 }
      : path === '/api/notice' ? { notice: null }
      : path === '/admin/channels/providers' ? { data: [{ id: 'openai', default_base: channel.api_base, account: { quota: false, refresh: false, subscription: null } }] }
      : path === '/admin/channels' ? { data: [channel], total: 1, enabled: 1 }
      : path.startsWith('/admin/settings/') ? { value: null } : { data: [], total: 0 } })
  })
  await page.route(simulate, route => {
    expect(route.request().method()).toBe('POST')
    const input = route.request().postDataJSON() as Record<string, unknown>
    calls.push(input)
    return route.fulfill({ json: {
      requested_model: input.model, route: { mode: 'builtin_adapter', traces: [] },
      shaping: { stripped_fields: [], injected_fields: [], rule_traces: [], headers_after: [], header_changes: [],
        body_diff: [], body_before: input.body, body_after: input.body },
    } })
  })
  await page.goto('/admin/channels')
  await page.getByRole('row').filter({ hasText: channel.name }).getByRole('button', { name: '编辑', exact: true }).click()
  const editor = page.locator('[data-slot="channel-edit-workspace"]')
  const behavior = editor.getByRole('tab', { name: '请求与计费行为' })
  await behavior.click()
  await editor.locator('#channel-behavior-dry-run > summary').click()
  const panel = editor.locator('[data-slot="channel-behavior-dry-run"]')
  return { editor, behavior, calls, panel, body: panel.locator('#dry-run-body'), model: panel.locator('#dry-run-model'),
    ingress: panel.locator('#dry-run-ingress'), stream: panel.getByRole('switch'), run: panel.getByRole('button', { name: '试跑当前草稿' }),
    stale: panel.getByRole('status').filter({ hasText: '请重新模拟' }), result: panel.locator('[data-slot="behavior-dry-run-result"]') }
}

test('渠道试跑：手机多行请求头分别传递，参数、结果与主保存分区展示', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  const { panel, run, result, calls } = await openDryRun(page)
  const headers = panel.locator('#dry-run-headers')
  await headers.fill('X-Region: east\nX-Test: time:12')
  await run.click()
  await expect(result).toBeVisible()
  expect(calls[0]).toMatchObject({ client_headers: { 'X-Region': 'east', 'X-Test': 'time:12' } })
  await expect(headers).toHaveValue('X-Region: east\nX-Test: time:12')
  for (const field of ['#dry-run-ingress', '#dry-run-model', '#dry-run-ua', '#dry-run-headers']) {
    await expect(panel.locator(field)).toHaveCSS('font-size', '16px')
    expect((await panel.locator(field).boundingBox())!.height).toBeGreaterThanOrEqual(44)
  }
  expect(await result.evaluate(n => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
})

test('渠道试跑：各入口保留手写内容和 JSON 错误，重置只恢复当前入口的自动样例', async ({ page }) => {
  const { panel, body, model, ingress, stream, run, calls } = await openDryRun(page)
  const custom = '{"messages":[{"role":"user","content":"Hi"}]}'
  await body.fill(custom)
  await ingress.selectOption('messages')
  await model.fill('model-B')
  await stream.check()
  expect(JSON.parse(await body.inputValue())).toMatchObject({ model: 'model-B', stream: true, max_tokens: 1024 })
  await body.fill('{"messages":')
  await run.click()
  await expect(body).toBeFocused()
  await expect(body).toHaveAccessibleDescription('模拟请求体必须是合法的 JSON 对象')
  await ingress.selectOption('chat_completions')
  await expect(body).toHaveValue(custom)
  await expect(panel.getByRole('alert')).toHaveCount(0)
  await panel.getByRole('button', { name: '重置样例' }).click()
  await model.fill('model-C')
  expect(JSON.parse(await body.inputValue())).toMatchObject({ model: 'model-C', stream: true, messages: [{ content: 'Hello' }] })
  await ingress.selectOption('messages')
  await expect(body).toHaveValue('{"messages":')
  await expect(body).toHaveAttribute('aria-invalid', 'true')
  await body.fill('{"messages":[]}')
  await expect(body).toHaveAttribute('aria-invalid', 'false')
  expect(calls).toHaveLength(0)
})

test('渠道试跑：改模型后可立即重跑，旧响应迟到不覆盖新结果', async ({ page }) => {
  const { model, run, result, stale } = await openDryRun(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(simulate, async route => { await gate; await route.fallback() }, { times: 1 })
  const first = page.waitForRequest(simulate)
  await run.click()
  expect((await first).postDataJSON()).toMatchObject({ model: 'model-A' })
  await expect(run).toBeDisabled()
  await model.fill('model-B')
  await expect(stale).toBeVisible()
  await run.click()
  await expect(result).toContainText('model-B')
  const late = page.waitForResponse(simulate)
  release()
  await (await late).finished()
  await result.getByRole('button', { name: '查看完整前后 JSON' }).click()
  await expect(result).not.toContainText('model-A')
  await expect(result).toContainText('model-B')
  await expect(stale).toHaveCount(0)
})

test('渠道试跑：输入、规则和 API 地址变化后收起旧结论和错误，只提交主动试跑的草稿', async ({ page }) => {
  const { editor, behavior, panel, body, stream, ingress, run, result, stale, calls } = await openDryRun(page)
  await page.route(simulate, route => route.fulfill({ status: 502, json: { error: { code: 'upstream_error' } } }), { times: 1 })
  await run.click()
  await expect(panel.getByRole('alert')).toContainText('上游服务错误')
  await panel.locator('#dry-run-ua').fill('Demo')
  await expect(page.getByText('上游服务错误')).toHaveCount(0)
  const rerun = async () => {
    await expect(stale).toBeVisible()
    await expect(result).toHaveCount(0)
    await run.click()
    await expect(result).toBeVisible()
    await expect(stale).toHaveCount(0)
  }
  await rerun()
  await panel.locator('#dry-run-headers').fill('X-Region: east')
  await rerun()
  await body.fill('{"input":"custom"}')
  await rerun()
  await stream.check()
  await rerun()
  expect(calls.at(-1)).toEqual({ provider: 'openai', api_base: 'https://up.example/v1', model_mapping: null, settings: expect.any(Object),
    model: 'model-A', ingress: 'chat_completions', stream: true, user_agent: 'Demo', client_headers: { 'X-Region': 'east' }, body: { input: 'custom' } })
  await ingress.selectOption('messages')
  await ingress.selectOption('chat_completions')
  await expect(body).toHaveValue('{"input":"custom"}')
  await rerun()
  await editor.locator('#d-strip').fill('temperature')
  await editor.locator('#d-strip').press('Enter')
  await rerun()
  await editor.getByRole('tab', { name: '接入信息' }).click()
  await editor.locator('#channel-connection-options > summary').click()
  await editor.locator('#d-base').fill('https://next.example/v1')
  await behavior.click()
  await rerun()
  expect(calls).toHaveLength(7)
  expect(calls.at(-1)).toMatchObject({ api_base: 'https://next.example/v1', settings: { strip_request_fields: ['temperature'] } })
})
