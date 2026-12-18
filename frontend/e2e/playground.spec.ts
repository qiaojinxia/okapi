import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { ParameterProfile } from '../src/features/playground/parameters'
import { isImageGenerationModel, isSafeImageSrc } from '../src/features/playground/agent-images'
import { evaluateMath } from '../src/features/playground/agent-math'
import { applyChunk, MAX_TOOL_CALLS } from '../src/features/playground/chat-stream'

// Playground 试用台（IMPLEMENTATION §11.39）：接口桩 + SSE 桩。
// 覆盖：模型下拉只列本分组可用、发送 → 流式内容 + usage 脚注、停止按钮中断、
// 预设保存 / 载入 / 站点预设导入、密钥回执上的一键导入链接形状。

const ME = {
  user_id: 7, key_id: 1, group: 'vip', balance_micro: 5_000_000, balance_expires_at: null,
  subscription_remaining_micro: 0, subscription_until_unix: 0, role: 1, permissions: [],
}
const PRICING = {
  groups: [{ code: 'default', name: null, ratio: '1' }, { code: 'vip', name: 'VIP', ratio: '0.8' }],
  models: [
    { model: 'gpt-5', display_name: 'GPT-5', vendor: 'OpenAI', mode: 'ratio', model_ratio: '1.25', completion_ratio: '8', cache_ratio: '0.1', cache_write_ratio: null, audio_ratio: null, audio_completion_ratio: null, image_ratio: null, per_call_price_micro: null, groups: ['default', 'vip'] },
    { model: 'claude-sonnet-4', display_name: 'Claude Sonnet 4', vendor: 'Anthropic', mode: 'ratio', model_ratio: '1.5', completion_ratio: '5', cache_ratio: '0.1', cache_write_ratio: '1.25', audio_ratio: null, audio_completion_ratio: null, image_ratio: null, per_call_price_micro: null, groups: ['default'] },
  ],
}
const SITE_PRESETS = {
  data: [
    { name: 'Site Writer', model: 'gpt-5', system: 'Write clearly.', temperature: 0.5, max_tokens: 256, top_p: 0.9 },
  ],
}

/// SSE 主体：两块内容 + usage + [DONE]（一次性回，前端解析逻辑一致）。
function sseBody(reply?: string): string {
  const chunk = (delta: object, extra: object = {}) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'gpt-4o-mock', choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`
  // 自定义回复按 9 个字符一块切开，让围栏 / 加粗在块边界被截断，覆盖流式残缺文本的渲染
  const pieces = reply === undefined ? ['Hello', ' playground'] : (reply.match(/[\s\S]{1,9}/g) ?? [])
  return (
    pieces.map((piece, index) => chunk(index === 0 ? { role: 'assistant', content: piece } : { content: piece })).join('') +
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'gpt-4o-mock', choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n` +
    'data: [DONE]\n\n'
  )
}

/// 工具调用的 SSE：首块带 id + 函数名，参数 JSON 切成几片分块到达（与真实上游一致），收尾 finish_reason=tool_calls + usage。
function toolSse(calls: Array<{ id: string; name: string; args: string }>): string {
  const chunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'gpt-4o-mock', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const pieces = calls.map((call) => call.args.match(/[\s\S]{1,9}/g) ?? [])
  let body = chunk({ role: 'assistant', content: null, tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: '' } })) })
  for (let round = 0; pieces.some((p) => round < p.length); round++) {
    body += chunk({ tool_calls: pieces.flatMap((p, index) => (round < p.length ? [{ index, function: { arguments: p[round] } }] : [])) })
  }
  return body + chunk({}, 'tool_calls')
    + `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'gpt-4o-mock', choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`
    + 'data: [DONE]\n\n'
}

const WEATHER = { id: 'call_w1', name: 'get_weather', args: '{"city":"Paris","unit":"celsius"}' }
const CLOCK = { id: 'call_t1', name: 'get_time', args: '{"tz":"Europe/Paris"}' }
const TOOLS_JSON = '[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object","properties":{}}}}]'

interface Options {
  /// 中继端点是否挂起不回（测停止按钮）。
  hang?: boolean
  /// 助手回复正文（缺省 "Hello playground"）。
  reply?: string
  /// `/api/me/keys` 的数据（缺省空列表）；`keysDelayMs` 让它延迟返回。
  keys?: unknown[]
  keysDelayMs?: number
  profiles?: Record<string, ParameterProfile>
  /// 按请求序号（从 1 起）自定义这次的 SSE 主体；返回 undefined 走默认回复。
  respond?: (n: number) => string | undefined
}

/// 试用台"使用的密钥"候选：账号分组是 vip（只放行 gpt-5），ci-bot 钉在 default 分组并只许 claude-sonnet-4。
const KEYS = [
  { id: 11, name: 'ci-bot', key_prefix: 'sk-okapi-ci', copy_status: 'available', status: 1, model_allowlist: ['claude-sonnet-4'], group_override: 'default', expires_at: null, quota_mode: 1, quota_micro: 5_000_000, used_micro: 1_250_000 },
  { id: 12, name: 'open-key', key_prefix: 'sk-okapi-op', copy_status: 'available', status: 1, model_allowlist: null, group_override: null, expires_at: null, quota_mode: 0, quota_micro: null, used_micro: 0 },
  { id: 13, name: 'legacy', key_prefix: 'sk-okapi-lg', copy_status: 'not_saved', status: 1, model_allowlist: null, group_override: null, expires_at: null, quota_mode: 0, quota_micro: null, used_micro: 0 },
  { id: 14, name: 'paused', key_prefix: 'sk-okapi-pa', copy_status: 'available', status: 2, model_allowlist: null, group_override: null, expires_at: null, quota_mode: 0, quota_micro: null, used_micro: 0 },
  { id: 15, name: 'old', key_prefix: 'sk-okapi-ol', copy_status: 'available', status: 1, model_allowlist: null, group_override: null, expires_at: '2020-01-01T00:00:00Z', quota_mode: 0, quota_micro: null, used_micro: 0 },
]

/// 返回中继收到的请求体列表（按到达顺序），供断言历史 / 参数。
async function prepare(page: Page, opts: Options = {}) {
  const bodies: Array<{ messages: Array<{ role: string; content: string | null; reasoning_content?: string; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>; tool_call_id?: string }>; tools?: Array<{ type: string; function: { name: string } }>; model: string; temperature?: number; top_p?: number; max_tokens?: number; reasoning_effort?: string; reasoning?: { max_tokens: number }; keyHeader: string | null }> = []
  await page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'interaction-test-key')
    localStorage.setItem('okapi.lang', 'en')
  })
  await page.route('**/*', async (route: Route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.isNavigationRequest()) {
      await route.fulfill({ path: fileURLToPath(new URL('../dist/index.html', import.meta.url)), contentType: 'text/html' })
      return
    }
    if (path === '/api/me/playground/chat') {
      expect(request.method()).toBe('POST')
      // 中继必然被强制为流式
      expect(JSON.parse(request.postData() ?? '{}').stream).toBe(true)
      bodies.push({ ...JSON.parse(request.postData() ?? '{}'), keyHeader: request.headers()['x-okapi-playground-key'] ?? null })
      if (opts.hang) {
        // 挂住到测试点停止：abort 会让前端 fetch 直接失败，这里久等后回错误体兜底
        await new Promise((r) => setTimeout(r, 5_000))
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'upstream_error' } }) })
        return
      }
      await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: opts.respond?.(bodies.length) ?? sseBody(opts.reply) })
      return
    }
    if (path === '/auth/keys' && request.method() === 'POST') {
      await route.fulfill({ json: { key_id: 2, api_key: 'sk-okapi-minted-xyz' } })
      return
    }
    // 静态资源（/assets/*.js 等）放行给预览服务器，只桩后端路径——否则模块脚本被兜底成 JSON 会白屏
    if (!/^\/(api|admin|auth|pay)\//.test(path)) {
      await route.continue()
      return
    }
    if (path === '/api/me/keys' && opts.keysDelayMs) await new Promise((r) => setTimeout(r, opts.keysDelayMs))
    const json =
      path === '/api/me' ? ME
      : path === '/api/pricing' ? PRICING
      : path === '/api/me/playground/parameters' ? opts.profiles?.[new URL(request.url()).searchParams.get('model') ?? ''] ?? {
        known: false, temperature_max: 2, top_p: true, sampling_requires_none: false, sampling_requires_no_budget: false,
        efforts: [], default_effort: null, budget_min: null, budget_max: null, preserve_reasoning: false,
      }
      : path === '/api/playground/presets' ? SITE_PRESETS
      : path === '/api/me/keys' ? { total: opts.keys?.length ?? 0, data: opts.keys ?? [] }
      : path === '/api/me/groups' ? { current: 'vip', selectable: [] }
      : path === '/api/notice' ? { notice: null }
      : { data: [], next_before: null }
    await route.fulfill({ json })
  })
  return bodies
}

test('工具调用增量：index 超界、非整数或 Infinity 的整条丢弃，缺失 / 负数按位置', () => {
  const calls = (entries: unknown[]) => applyChunk(JSON.stringify({ choices: [{ delta: { tool_calls: entries } }] })).toolCalls
  const call = (index: unknown) => ({ ...(index === undefined ? {} : { index }), id: 'c', function: { name: 'f', arguments: '{}' } })
  expect(calls([call(MAX_TOOL_CALLS - 1)]).map((c) => c.index)).toEqual([MAX_TOOL_CALLS - 1])
  for (const index of [MAX_TOOL_CALLS, 1e9, 1.5]) expect(calls([call(index)]), String(index)).toEqual([])
  // JSON 里的 1e400 解析出来是 Infinity：曾让合并时的 while 死循环
  expect(applyChunk('{"choices":[{"delta":{"tool_calls":[{"index":1e400,"function":{"name":"f"}}]}}]}').toolCalls).toEqual([])
  expect(calls([call(undefined), call(-1)]).map((c) => c.index)).toEqual([0, 1])
  expect(calls([call(2), call(1e9), call(3)]).map((c) => c.index)).toEqual([2, 3])
})

const openSettings = async (page: Page) => {
  const toggle = page.getByRole('button', { name: 'Model & parameters' })
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click()
    await expect(page.getByRole('dialog', { name: 'Model & parameters' })).toBeVisible()
  }
}

const closeSettings = async (page: Page) => {
  const dialog = page.getByRole('dialog', { name: 'Model & parameters' })
  if (await dialog.isVisible()) {
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  }
}

test('模型选择器只列本分组可用，发送后流式内容与 usage 脚注出现', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/playground')

  // vip 分组可用的只有 gpt-5（claude 仅 default）；顶栏默认选中它，模型选择器里不含 claude
  const picker = page.locator('[data-slot="playground-model-picker"]')
  await expect(picker).toContainText('GPT-5')
  await picker.click()
  const listbox = page.getByRole('listbox', { name: 'Select model' })
  await expect(listbox.getByRole('option')).toHaveCount(1)
  await expect(listbox.getByRole('option').first()).toContainText('GPT-5')
  await page.keyboard.press('Escape')

  const input = page.getByPlaceholder(/Enter to send/)
  await input.fill('hi there')
  await page.getByRole('button', { name: 'Send' }).click()

  const assistant = page.locator('[data-role="assistant"]')
  await expect(assistant).toContainText('Hello playground')
  await expect(assistant).toContainText('100 in · 20 out')
  await expect(assistant).toContainText('gpt-4o-mock')
  // 收尾后回到可发送态
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()

  await page.route('**/api/me/playground/chat', (route) =>
    route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }),
  )
  await input.fill('fail me')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'Internal error, please retry later' })).toBeVisible()
})

test('停止按钮中断在途流式', async ({ page }) => {
  await prepare(page, { hang: true })
  await page.goto('/portal/playground')
  await page.getByPlaceholder(/Enter to send/).fill('slow one')
  await page.getByRole('button', { name: 'Send' }).click()

  const stop = page.getByRole('button', { name: 'Stop' })
  await expect(stop).toBeVisible()
  await stop.click()
  // 中断即回到可发送态，且不落错误（是用户主动停的）
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('预设保存 / 载入，站点预设一键导入', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/playground')
  await openSettings(page)

  await page.getByLabel('System prompt').fill('be terse')
  await page.getByLabel('Preset name').fill('Mine')
  await page.getByRole('button', { name: 'Save' }).click()
  // 保存后出现在"我的预设"里
  const mine = page.getByRole('button', { name: /Mine/ })
  await expect(mine).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('okapi.playground.7'))).toContain('Mine')

  // 改动后点预设名载入回来
  await page.getByLabel('System prompt').fill('changed')
  await mine.click()
  await expect(page.getByLabel('System prompt')).toHaveValue('be terse')

  // 站点预设一键导入 = 应用到表单 + 存为本地预设
  await page.getByRole('button', { name: 'Import' }).click()
  await expect(page.getByLabel('System prompt')).toHaveValue('Write clearly.')
  await expect(page.getByRole('button', { name: /Site Writer/ })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('okapi.playground.7'))).toContain('Site Writer')
})

test('密钥回执：窄屏显示完整密钥，按新 ID 试用而不带出原会话或密钥明文', async ({ page }) => {
  const keys = [KEYS[1]]
  const bodies = await prepare(page, { keys })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/portal/playground')
  await openSettings(page)
  await keySelect(page).selectOption('12')
  await closeSettings(page)
  await send(page, 'previous session')
  await expect(page.locator('[data-role=assistant]')).toContainText('Hello playground')
  const plain = 'demo-only-new-token-'.repeat(3)
  await page.route('**/auth/keys', route => {
    keys.push(KEYS[0])
    return route.fulfill({ json: { key_id: 11, api_key: plain, copy_available: true } })
  })
  await page.goto('/portal/keys')
  await page.getByRole('button', { name: 'New key', exact: true }).first().click()
  const dlg = page.getByRole('dialog')
  await expect(dlg.locator('#key-name')).toBeFocused()
  await dlg.locator('#key-name').fill('ci-bot')
  await dlg.getByRole('button', { name: 'Create', exact: true }).click()
  const receipt = page.getByRole('status').filter({ hasText: plain })
  const testKey = receipt.getByRole('link', { name: 'Try in Playground' })
  await expect(testKey).toHaveAttribute('href', '/portal/playground?api_key_id=11')
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 844 })
    await expect(receipt.getByRole('button', { name: 'Saved it' })).toBeVisible()
    expect((await receipt.locator('code').boundingBox())!.width).toBeGreaterThan(128)
    expect(await receipt.evaluate(root => [...root.querySelectorAll('button,a,code')].every(el => {
      const { x, right } = el.getBoundingClientRect()
      return x >= 0 && right <= innerWidth
    }))).toBe(true)
  }
  await receipt.getByRole('button', { name: 'How to connect' }).click()
  await expect(page.getByRole('dialog').getByRole('link', { name: 'Try in Playground' })).toHaveAttribute('href', '/portal/playground?api_key_id=11')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await testKey.click()
  const identity = page.locator('[data-slot=playground-identity]')
  await expect(identity).toContainText('ci-bot')
  await expect(identity).toContainText('default')
  await expect(page.locator('[data-role=assistant]')).toHaveCount(0)
  await send(page, 'test new key')
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1].keyHeader).toBe('11')
  expect(JSON.stringify(bodies[1].messages)).not.toContain('previous session')
  expect(await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage]))).not.toContain(plain)
})

test('密钥回执上的一键导入链接形状正确', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/keys')
  // 页头与空态各有一个 "New key"：列表桩回空后空态才出现，按钮数量随时序在 1 / 2 之间跳，取第一个
  await page.getByRole('button', { name: 'New key' }).first().click()
  // 抽屉开后 30ms 才把焦点送进第一个输入框；等它进去再填，否则并行负载下 fill 会被打断
  await expect(page.getByRole('dialog').locator(':focus')).toHaveCount(1)
  await page.getByLabel('Name', { exact: true }).fill('cli')
  await page.getByRole('button', { name: 'Create' }).click()

  // 回执上"How to connect"把明文带进指南；指南里出现四个导入链接
  await expect(page.getByText('Copy it now.', { exact: false })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Try in Playground' })).toHaveCount(0)
  await page.getByRole('button', { name: 'How to connect' }).click()
  await expect(page.getByRole('dialog').getByRole('link', { name: 'Try in Playground' })).toHaveCount(0)
  const links = page.getByTestId('import-links')
  await expect(links).toBeVisible()
  const href = async (name: RegExp) => links.getByRole('link', { name }).getAttribute('href')

  // cc-switch：Claude 走不带 /v1 的基址、Codex 走带 /v1 的基址
  const claude = await href(/cc-switch · Claude/)
  expect(claude).toContain('ccswitch://v1/import?')
  expect(claude).toContain('app=claude')
  expect(claude).toContain('endpoint=http%3A%2F%2F127.0.0.1%3A8080')
  expect(claude).not.toContain('8080%2Fv1')
  expect(claude).toContain('apiKey=sk-okapi-minted-xyz')

  const codex = await href(/cc-switch · Codex/)
  expect(codex).toContain('app=codex')
  expect(codex).toContain('endpoint=http%3A%2F%2F127.0.0.1%3A8080%2Fv1')

  const nextchat = await href(/NextChat/)
  expect(nextchat).toContain('https://app.nextchat.club/#/?settings=')
  expect(nextchat).toContain(encodeURIComponent('"key":"sk-okapi-minted-xyz"'))

  const cherry = await href(/Cherry Studio/)
  expect(cherry).toContain('cherrystudio://providers/api-keys?v=1&data=')
})

const send = async (page: Page, text: string) => {
  await page.getByPlaceholder(/Enter to send/).fill(text)
  await page.getByRole('button', { name: 'Send' }).click()
}

test('回复按 markdown 渲染：代码块可复制、加粗 / 行内代码 / 表格，链接只放行 http(s)', async ({ page }) => {
  const reply = [
    'Here is **O(n log n)** and `inline_code`:',
    '',
    '```rust',
    'fn main() {',
    '    println!("hi");',
    '}',
    '```',
    '',
    '- first item',
    '- second [docs](https://example.com/docs) item',
    '',
    '| Model | Price |',
    '| --- | --- |',
    '| gpt-5 | $2 |',
    '',
    '[bad](javascript:alert(1)) and <img src=x onerror=alert(1)>',
  ].join('\n')
  await prepare(page, { reply })
  await page.goto('/portal/playground')
  await send(page, 'show me')

  const assistant = page.locator('[data-role="assistant"]')
  await expect(assistant.locator('strong')).toHaveText('O(n log n)')
  await expect(assistant.locator('p code')).toHaveText('inline_code')
  const pre = assistant.locator('pre code')
  await expect(pre).toHaveText('fn main() {\n    println!("hi");\n}')
  await expect(assistant.getByText('rust', { exact: true })).toBeVisible()
  await expect(assistant.locator('ul > li')).toHaveCount(2)
  await expect(assistant.getByRole('columnheader')).toHaveText(['Model', 'Price'])
  await expect(assistant.getByRole('cell')).toHaveText(['gpt-5', '$2'])

  // 链接：http(s) 新窗口且 noopener；javascript: 不成链接，HTML 当文本显示而不是被执行
  const docs = assistant.getByRole('link', { name: 'docs' })
  await expect(docs).toHaveAttribute('href', 'https://example.com/docs')
  await expect(docs).toHaveAttribute('target', '_blank')
  await expect(docs).toHaveAttribute('rel', /noopener/)
  await expect(assistant.locator('a[href^="javascript"]')).toHaveCount(0)
  await expect(assistant.locator('img')).toHaveCount(0)
  await expect(assistant).toContainText('<img src=x onerror=alert(1)>')

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await assistant.getByRole('button', { name: 'Copy code' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('fn main() {\n    println!("hi");\n}')
  await assistant.getByRole('button', { name: 'Copy reply' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(reply)
})

test('回复脚注：首字耗时与按当前分组价目估算的费用；用户消息不带脚注', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/playground')
  await send(page, 'hi there')
  const assistant = page.locator('[data-role="assistant"]')
  await expect(assistant).toContainText('100 in · 20 out')
  await expect(assistant).toContainText(/TTFT \d+ ms/)
  // vip 分组倍率 0.8：gpt-5 输入 1.25×0.8×$2 = $2/1M、输出 ×8 = $16/1M；100 入 + 20 出 = $0.00052
  await expect(assistant.getByText(/^≈ \$0\.0005$/)).toBeVisible()
  await expect(page.locator('[data-role="user"]')).toHaveText('hi there')
  await expect(page.locator('[data-role="user"] [aria-label]')).toHaveCount(0)
})

test('重新生成：用同一句话再问一次，旧回复被替换且历史里不含它', async ({ page }) => {
  const bodies = await prepare(page)
  await page.goto('/portal/playground')
  await send(page, 'first question')
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')
  await send(page, 'second question')
  await expect(page.locator('[data-role="assistant"]')).toHaveCount(2)
  expect(bodies).toHaveLength(2)

  // 只有最后一条回复有"重新生成"
  await expect(page.getByRole('button', { name: 'Regenerate' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Regenerate' }).click()
  await expect.poll(() => bodies.length).toBe(3)
  // 第三次请求：第一轮完整历史 + 同一句 second question；上一条 second 的回复不再出现
  expect(bodies[2].messages.map((m) => `${m.role}:${m.content}`)).toEqual([
    'user:first question', 'assistant:Hello playground', 'user:second question',
  ])
  await expect(page.locator('[data-role="user"]')).toHaveText(['first question', 'second question'])
  await expect(page.locator('[data-role="assistant"]')).toHaveCount(2)
})

test('失败的回复可以重试；重试成功后错误消失', async ({ page }) => {
  await prepare(page)
  let fail = true
  await page.route('**/api/me/playground/chat', async (route) => {
    if (fail) return route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } })
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: sseBody() })
  })
  await page.goto('/portal/playground')
  await send(page, 'will fail')
  await expect(page.getByRole('alert').filter({ hasText: 'Internal error, please retry later' })).toBeVisible()
  fail = false
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.locator('[data-role="user"]')).toHaveCount(1)
})

test('刷新后对话与参数仍在，清空后不再恢复', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/playground')
  await openSettings(page)
  await page.getByLabel('System prompt').fill('be terse')
  await page.getByLabel('temperature').fill('0.3')
  await closeSettings(page)
  await send(page, 'remember me')
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')

  await page.reload()
  await expect(page.locator('[data-role="user"]')).toHaveText('remember me')
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')
  await expect(page.locator('[data-role="assistant"]')).toContainText('100 in · 20 out')
  // 恢复出来的不是"生成中"：能直接发下一条
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()

  await openSettings(page)
  await expect(page.getByLabel('System prompt')).toHaveValue('be terse')
  await expect(page.getByLabel('temperature')).toHaveValue('0.3')
  await closeSettings(page)

  await page.getByRole('button', { name: 'Clear conversation' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Clear conversation' }).click()
  await expect(page.locator('[data-role]')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('[data-role]')).toHaveCount(0)
  await openSettings(page)
  await expect(page.getByLabel('System prompt')).toHaveValue('be terse')
})

test('模型信息卡：厂商 / 本分组价目 / 上下文；目录外的模型给出提示而不是空白', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/playground')
  await openSettings(page)
  const card = page.locator('[data-slot="playground-model-info"]')
  await expect(card).toContainText('GPT-5')
  await expect(card).toContainText('OpenAI')
  await expect(card.getByText('Input / 1M').locator('..')).toContainText('$2.00')
  await expect(card.getByText('Output / 1M').locator('..')).toContainText('$16.00')
  await expect(card.getByRole('link', { name: /View GPT-5 in the model catalog/ })).toHaveAttribute('href', /\/portal\/models\?.*model=gpt-5/)

  await page.getByLabel('Model ID', { exact: true }).fill('my-custom-model')
  await expect(card).toHaveCount(0)
  await expect(page.getByText('not in the catalog')).toBeVisible()
  await closeSettings(page)
  // 仍然可以发：手输的模型原样请求
  await expect(page.getByPlaceholder(/Enter to send/)).toBeVisible()
})

test('试用台：账号就绪才可输入，已有草稿不会被示例替换', async ({ page }) => {
  const bodies = await prepare(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/me', async route => { await gate; await route.fallback() })
  await page.goto('/portal/playground')
  const input = page.getByPlaceholder(/Enter to send/)
  await expect(page.getByText('Loading your account…')).toBeVisible()
  await expect(input).toHaveCount(0)
  release()
  await input.fill('keep this draft')
  await expect(page.locator('[data-slot=playground-model-picker]')).toContainText('GPT-5')
  await expect(input).toHaveValue('keep this draft')
  await expect(page.getByRole('list', { name: 'Try one of these' })).toHaveCount(0)
  await input.clear()
  await expect(page.getByRole('list', { name: 'Try one of these' }).getByRole('button')).toHaveCount(3)
  expect(bodies).toHaveLength(0)
})

test('试用台：中文组字不执行命令，点击、回车与退出候选行为一致', async ({ page }) => {
  const bodies = await prepare(page)
  await page.route('**/mcp', route => route.fulfill({ json: { jsonrpc: '2.0', id: route.request().postDataJSON().id, result: { tools: [] } } }))
  await page.goto('/portal/playground')
  const input = page.getByPlaceholder(/Enter to send/)
  const menu = page.locator('[data-slot=playground-slash-menu]')
  await input.fill('/ag')
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 })
  await expect(input).toHaveValue('/ag')
  await expect(menu).toBeVisible()
  await input.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(input).toHaveValue('/ag')
  await input.press('End')
  await input.press('e')
  await page.getByRole('button', { name: 'Run /agent', exact: true }).click()
  await expect(page.locator('[data-slot=agent-empty-state]')).toBeVisible()
  await input.fill('keep agent draft')
  await expect(page.locator('[data-agent-starter]')).toHaveCount(0)
  await input.fill('/chat')
  await input.press('Enter')
  await expect(page.locator('[data-slot=agent-empty-state]')).toHaveCount(0)
  expect(bodies).toHaveLength(0)
})

test('空态示例问题填入输入框但不自动发送', async ({ page }) => {
  const bodies = await prepare(page)
  await page.goto('/portal/playground')
  const starters = page.getByRole('list', { name: 'Try one of these' }).getByRole('button')
  await expect(starters).toHaveCount(3)
  const text = (await starters.nth(1).textContent()) ?? ''
  await starters.nth(1).click()
  await expect(page.getByPlaceholder(/Enter to send/)).toHaveValue(text)
  await expect(page.getByPlaceholder(/Enter to send/)).toBeFocused()
  expect(bodies).toHaveLength(0)
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')
  expect(bodies[0].messages.at(-1)?.content).toBe(text)
})

test('导出对话为 Markdown：含双方原文与模型脚注，失败的回复不导出', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/playground')
  await expect(page.getByRole('button', { name: 'Export conversation' })).toBeDisabled()
  await send(page, 'hi there')
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export conversation' }).click()])
  expect(download.suggestedFilename()).toMatch(/^playground-\d{12}\.md$/)
  const text = readFileSync((await download.path())!, 'utf8')
  expect(text).toBe('# Playground conversation\n\n## User\n\nhi there\n\n## Assistant\n\nHello playground\n\n> gpt-4o-mock · 100 in · 20 out\n')
})

test('窄屏试用台：模型按钮中心命中选择器，模式有名称，更多菜单可操作并归焦', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/playground')
  const picker = page.locator('[data-slot=playground-model-picker]')
  const modes = page.locator('[data-slot=playground-mode-switch]')
  const chat = modes.getByRole('button', { name: 'Chat', exact: true })
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 800 })
    await expect(chat).toHaveAttribute('aria-pressed', 'true')
    await expect(picker).toContainText('GPT-5')
    const box = (await picker.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect(picker).toHaveAttribute('aria-expanded', 'true')
    await expect(chat).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await expect(picker).toBeFocused()
  }
  const more = page.getByRole('button', { name: 'More actions', exact: true })
  await more.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Export conversation' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
})

test('窄屏：配置抽屉默认收起、可展开；对话与输入框不超出屏幕', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 860 })
  await prepare(page, { reply: '```\nconst veryLongLine = "x".repeat(200); console.log(veryLongLine, veryLongLine)\n```' })
  await page.goto('/portal/playground')
  const model = page.getByLabel('Model ID', { exact: true })
  await expect(model).toHaveCount(0)
  const toggle = page.getByRole('button', { name: /Model & parameters/ })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await expect(model).toBeVisible()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await closeSettings(page)
  await expect(model).toHaveCount(0)

  await send(page, 'long code please')
  await expect(page.locator('[data-role="assistant"] pre')).toBeVisible()
  // 长代码行在代码块内横向滚动，不把页面撑宽；输入框与发送按钮都在屏内
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
  const box = await page.getByRole('button', { name: 'Send' }).boundingBox()
  expect(box!.x + box!.width).toBeLessThanOrEqual(390)
})

const keySelect = (page: Page) => page.getByLabel('API key to use')

test('选用密钥：登录会话为默认，停用 / 过期 / 未保存明文的密钥列出但不可选，并说明原因', async ({ page }) => {
  await prepare(page, { keys: KEYS })
  await page.goto('/portal/playground')
  await openSettings(page)
  const select = keySelect(page)
  await expect(select).toHaveValue('')
  await expect(select.locator('option')).toHaveText([
    'Login session (default)',
    'ci-bot · sk-okapi-ci…',
    'open-key · sk-okapi-op…',
    'legacy · sk-okapi-lg… — secret not saved',
    'paused · sk-okapi-pa… — disabled',
    'old · sk-okapi-ol… — expired',
  ])
  for (const name of [/^legacy/, /^paused/, /^old/]) await expect(select.getByRole('option', { name })).toBeDisabled()
  await expect(select.getByRole('option', { name: /^ci-bot/ })).toBeEnabled()
  await expect(page.getByText('cannot be used here')).toBeVisible()
  // 没选密钥时不显示密钥摘要
  await expect(page.locator('[data-slot="playground-key-info"]')).toHaveCount(0)
})

test('选用密钥：模型候选按该密钥的分组与白名单收窄，请求带上密钥 id，脚注标明用的哪把并按它的分组估价', async ({ page }) => {
  const bodies = await prepare(page, { keys: KEYS })
  await page.goto('/portal/playground')
  await openSettings(page)
  const model = page.getByLabel('Model ID', { exact: true })
  const candidates = () => page.locator('datalist option').evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value))
  // 账号分组 vip：只有 gpt-5
  await expect(model).toHaveValue('gpt-5')
  expect(await candidates()).toEqual(['gpt-5'])

  await keySelect(page).selectOption('11')
  // ci-bot 钉 default 分组 + 白名单只含 claude-sonnet-4：候选收窄，当前模型自动换成它
  expect(await candidates()).toEqual(['claude-sonnet-4'])
  await expect(model).toHaveValue('claude-sonnet-4')
  const info = page.locator('[data-slot="playground-key-info"]')
  await expect(info).toContainText('Group default')
  await expect(info).toContainText('1 allowed models')
  await expect(info).toContainText('$3.75 left')
  await expect(page.locator('[data-slot="playground-model-info"]')).toContainText('Claude Sonnet 4')
  await closeSettings(page)

  await send(page, 'via key')
  const assistant = page.locator('[data-role="assistant"]')
  await expect(assistant).toContainText('Hello playground')
  expect(bodies[0].keyHeader).toBe('11')
  expect(bodies[0].model).toBe('claude-sonnet-4')
  await expect(assistant).toContainText('Key ci-bot')
  // default 分组倍率 1：claude-sonnet-4 输入 1.5×$2 = $3/1M、输出 ×5 = $15/1M；100 入 + 20 出 = $0.0006（vip 倍率 0.8 时会是 $0.00048）
  await expect(assistant.getByText(/^≈ \$0\.0006$/)).toBeVisible()

  // 换回登录会话：claude 在 vip 下不可用，模型回到 gpt-5；请求不再带密钥头
  await openSettings(page)
  await keySelect(page).selectOption('')
  await expect(model).toHaveValue('gpt-5')
  expect(await candidates()).toEqual(['gpt-5'])
  await closeSettings(page)
  await send(page, 'via login')
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1].keyHeader).toBeNull()
})

test('选用密钥：未钉分组且无白名单的密钥跟随账号分组；手输的目录外模型换密钥时保留；目录里有但此密钥用不了时给出警告', async ({ page }) => {
  await prepare(page, { keys: KEYS })
  await page.goto('/portal/playground')
  await openSettings(page)
  const model = page.getByLabel('Model ID', { exact: true })
  await keySelect(page).selectOption('12')
  await expect(page.locator('[data-slot="playground-key-info"]')).toContainText('Group vip')
  await expect(page.locator('[data-slot="playground-key-info"]')).toContainText('All models')
  expect(await page.locator('datalist option').evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value))).toEqual(['gpt-5'])

  await model.fill('claude-sonnet-4')
  await expect(page.getByRole('dialog').getByRole('status').filter({ hasText: 'cannot call this model' })).toBeVisible()
  await model.fill('gpt-5')
  await expect(page.getByRole('dialog').getByRole('status').filter({ hasText: 'cannot call this model' })).toHaveCount(0)

  await model.fill('my-custom-model')
  await keySelect(page).selectOption('11')
  await expect(model).toHaveValue('my-custom-model')
})

test('选用密钥：选择刷新后保留；已被删除 / 停用的密钥回到登录会话并提示；密钥列表失败时只剩登录会话', async ({ page }) => {
  await prepare(page, { keys: KEYS })
  await page.goto('/portal/playground')
  await openSettings(page)
  await keySelect(page).selectOption('11')
  await page.reload()
  await openSettings(page)
  await expect(keySelect(page)).toHaveValue('11')
  await expect(page.getByLabel('Model ID', { exact: true })).toHaveValue('claude-sonnet-4')

  // 上次选的 ci-bot 现在被停用了
  await page.route('**/api/me/keys', (route) => route.fulfill({ json: { total: 1, data: [{ ...KEYS[0], status: 2 }] } }))
  await page.reload()
  await openSettings(page)
  await expect(keySelect(page)).toHaveValue('')
  await expect(page.getByRole('dialog').getByText('no longer available')).toBeVisible()
  // 模型本是"跟随该密钥的第一个可用模型"，回到登录会话（vip 分组）后跟随 gpt-5
  await expect(page.getByLabel('Model ID', { exact: true })).toHaveValue('gpt-5')

  // 列表接口失败：降级为只用登录会话，页面照常可用
  await page.route('**/api/me/keys', (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error' } } }))
  await page.reload()
  await openSettings(page)
  await expect(keySelect(page).locator('option')).toHaveText(['Login session (default)'])
  await closeSettings(page)
  await expect(page.getByPlaceholder(/Enter to send/)).toBeVisible()
})

test('指定试用密钥：优先于旧选择，切换时解除指定；无效目标不能静默改用登录会话', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('okapi.playground.settings.7', JSON.stringify({
    model: 'gpt-5', keyId: '12', system: '', temperature: '', topP: '', maxTokens: '',
  })))
  const bodies = await prepare(page, { keys: KEYS })
  await page.goto('/portal/playground?api_key_id=11')
  const identity = page.locator('[data-slot=playground-identity]')
  await expect(identity).toContainText('ci-bot')
  await expect(identity).toContainText('default')
  await send(page, 'use new key')
  await expect.poll(() => bodies.length).toBe(1)
  expect(bodies[0]).toMatchObject({ keyHeader: '11', model: 'claude-sonnet-4' })
  await page.goto('/portal/playground')
  await expect(identity).toContainText('open-key')
  await page.goto('/portal/playground?api_key_id=14')
  await expect(page.getByRole('status').filter({ hasText: /#14/ })).toBeVisible()
  const input = page.getByPlaceholder(/Enter to send/)
  await input.fill('do not send yet')
  await input.press('Enter')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  expect(bodies).toHaveLength(1)
  await identity.click()
  await keySelect(page).selectOption('12')
  await expect(page).toHaveURL(/\/portal\/playground$/)
  await closeSettings(page)
  await expect(input).toHaveValue('do not send yet')
  await expect(identity).toContainText('open-key')
  await input.press('Enter')
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1].keyHeader).toBe('12')
})

test('模型试用：目录未返回或不可用不代选，手动选择保留草稿', async ({ page }) => {
  const bodies = await prepare(page, { keys: KEYS })
  let release!: () => void
  const gate = new Promise<void>(done => { release = done })
  await page.route('**/api/pricing?*', async route => { await gate; await route.fallback() })
  await page.goto('/portal/playground?model=missing-model')
  const input = page.getByPlaceholder(/Enter to send/)
  await input.fill('wait for selection')
  const submit = page.getByRole('button', { name: 'Send', exact: true })
  await expect(submit).toBeDisabled()
  release()
  await expect(page.getByRole('status').filter({ hasText: 'unavailable for the current key' })).toBeVisible()
  await input.press('Enter')
  await expect(submit).toBeDisabled()
  await openSettings(page)
  await page.getByLabel('Model ID', { exact: true }).fill('gpt-5')
  await expect(page).toHaveURL(/\/portal\/playground$/)
  await closeSettings(page)
  await expect(input).toHaveValue('wait for selection')
  await expect(submit).toBeEnabled()
  await openSettings(page)
  await page.getByLabel('Model ID', { exact: true }).fill('claude-sonnet-4')
  await closeSettings(page)
  await expect(page.getByRole('status').filter({ hasText: 'unavailable for the current key' })).toBeVisible()
  await expect(submit).toBeDisabled()
  await input.press('Enter')
  expect(bodies).toHaveLength(0)
})

test('模型试用：按实际密钥授权，拒绝时保留模型和草稿，离开恢复原会话', async ({ page }) => {
  const bodies = await prepare(page, { keys: KEYS })
  await page.goto('/portal/playground')
  await openSettings(page)
  await keySelect(page).selectOption('11')
  await closeSettings(page)
  await send(page, 'previous-key-session')
  await expect(page.locator('[data-role=assistant]')).toContainText('Hello playground')
  await page.goto('/portal/playground?model=gpt-5')
  await expect(page.getByRole('status').filter({ hasText: 'unavailable for the current key' })).toBeVisible()
  await expect(page.locator('main')).not.toContainText('previous-key-session')
  const input = page.getByPlaceholder(/Enter to send/)
  await input.fill('explicit trial')
  await input.press('Enter')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  expect(bodies).toHaveLength(1)
  await openSettings(page)
  await keySelect(page).selectOption('')
  await expect(page.getByLabel('Model ID', { exact: true })).toHaveValue('gpt-5')
  await closeSettings(page)
  await expect(input).toHaveValue('explicit trial')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await input.press('Enter')
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1].model).toBe('gpt-5')
  await page.getByRole('link', { name: 'Playground', exact: true }).first().click()
  await expect(page.locator('main')).toContainText('previous-key-session')
  await expect(page.locator('[data-slot=playground-identity]')).toContainText('ci-bot')
})

test('试用新密钥：侧栏回到普通入口恢复原会话，已清空的试用记录不再出现', async ({ page }) => {
  await prepare(page, { keys: KEYS })
  await page.goto('/portal/playground')
  await openSettings(page)
  await keySelect(page).selectOption('12')
  await closeSettings(page)
  await send(page, 'ordinary history')
  await expect(page.locator('[data-role=assistant]')).toContainText('Hello playground')
  await page.goto('/portal/playground?api_key_id=11')
  const identity = page.locator('[data-slot=playground-identity]')
  await expect(identity).toContainText('ci-bot')
  await send(page, 'one-off trial')
  await expect(page.locator('[data-role=assistant]')).toContainText('Hello playground')
  await page.getByRole('button', { name: 'Clear conversation' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Clear conversation' }).click()
  await expect(page.locator('[data-role=assistant]')).toHaveCount(0)
  await page.getByRole('link', { name: 'Playground', exact: true }).first().click()
  await expect(page).toHaveURL('/portal/playground')
  await expect(identity).toContainText('open-key')
  await expect(page.locator('main')).toContainText('ordinary history')
  await page.reload()
  await expect(page.locator('main')).toContainText('ordinary history')
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('one-off trial')
})

test('指定试用密钥：加载失败保持草稿和阻拦，重试后使用第二页的可用密钥', async ({ page }) => {
  const bodies = await prepare(page)
  let failing = true
  await page.route('**/api/me/keys{,?*}', route => {
    if (failing) return route.fulfill({ status: 503, json: { error: { code: 'internal_error' } } })
    const offset = new URL(route.request().url()).searchParams.get('offset')
    return route.fulfill({ json: { total: 2, data: [offset === '1' ? KEYS[1] : KEYS[0]] } })
  })
  await page.goto('/portal/playground?api_key_id=12')
  const input = page.getByPlaceholder(/Enter to send/)
  await input.fill('test after retry')
  await input.press('Enter')
  const retry = page.getByRole('button', { name: 'Retry', exact: true })
  await expect(retry).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  expect(bodies).toHaveLength(0)
  failing = false
  await retry.click()
  await expect(page.locator('[data-slot=playground-identity]')).toContainText('open-key')
  await expect(input).toHaveValue('test after retry')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => bodies.length).toBe(1)
  expect(bodies[0].keyHeader).toBe('12')
})

test('选用密钥：密钥列表还没回来时不能发送，避免把本该用选定密钥的请求悄悄走成登录会话', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('okapi.playground.settings.7', JSON.stringify({ model: 'claude-sonnet-4', system: '', temperature: '1', topP: '1', maxTokens: '', keyId: '11' }))
  })
  const bodies = await prepare(page, { keys: KEYS, keysDelayMs: 1200 })
  await page.goto('/portal/playground')
  await page.getByPlaceholder(/Enter to send/).fill('too early')
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')
  expect(bodies).toHaveLength(1)
  expect(bodies[0].keyHeader).toBe('11')
})

test('采样参数默认使用模型缺省，显式参数按原值发送', async ({ page }) => {
  const bodies = await prepare(page)
  await page.goto('/portal/playground')
  await openSettings(page)
  await expect(page.getByLabel('temperature')).toHaveValue('')
  await expect(page.getByLabel('top_p')).toHaveValue('')
  await closeSettings(page)
  await send(page, 'model defaults')
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')
  expect(bodies[0]).not.toHaveProperty('temperature')
  expect(bodies[0]).not.toHaveProperty('top_p')
  expect(bodies[0]).not.toHaveProperty('max_tokens')

  await openSettings(page)
  await page.getByLabel('temperature').fill('0')
  await page.getByLabel('top_p').fill('0.95')
  await page.getByLabel('Output token cap').fill('128')
  await closeSettings(page)
  await send(page, 'explicit sampling')
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Hello playground')
  expect(bodies[1]).toMatchObject({ temperature: 0, top_p: 0.95, max_tokens: 128 })
})

test('上游参数错误显示具体说明，流内错误结束生成并保留说明', async ({ page }) => {
  await prepare(page)
  await page.goto('/portal/playground')
  const message = 'invalid top_p: only 0.95 is allowed for this model'
  await page.route('**/api/me/playground/chat', (route) => route.fulfill({
    status: 400,
    json: { error: { type: 'invalid_request_error', message } },
  }))
  await send(page, 'invalid sampling')
  await expect(page.getByRole('alert')).toContainText(message)

  await page.route('**/api/me/playground/chat', (route) => route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: `data: ${JSON.stringify({ error: { code: 'upstream_error', message: 'Upstream stream interrupted' } })}\n\ndata: [DONE]\n\n`,
  }))
  await send(page, 'stream failure')
  await expect(page.locator('[data-role="assistant"]').last().getByRole('alert')).toContainText('Upstream stream interrupted')
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0)
})

const KIMI_PROFILE: ParameterProfile = {
  known: true, temperature_max: null, top_p: false, sampling_requires_none: false, sampling_requires_no_budget: false,
  efforts: ['low', 'high', 'max'], default_effort: 'max', budget_min: null, budget_max: null, preserve_reasoning: true,
}
const GPT_PROFILE: ParameterProfile = {
  known: true, temperature_max: 2, top_p: true, sampling_requires_none: true, sampling_requires_no_budget: false,
  efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'medium',
  budget_min: null, budget_max: null, preserve_reasoning: false,
}

test('Kimi 参数自动适配：固定参数禁用、努力程度只列支持值、同模型保留多轮推理', async ({ page }) => {
  const bodies = await prepare(page, { profiles: { 'kimi-k3': KIMI_PROFILE } })
  await page.route('**/api/me/playground/chat', async (route) => {
    bodies.push({ ...JSON.parse(route.request().postData()!), keyHeader: null })
    const reasoning = 'data: ' + JSON.stringify({ model: 'k3', choices: [{ delta: { reasoning_content: 'plan first' } }] }) + '\n\n'
    await route.fulfill({ contentType: 'text/event-stream', body: reasoning + sseBody('Kimi reply') })
  })
  await page.goto('/portal/playground')
  await openSettings(page)
  await page.getByLabel('Model ID').fill('kimi-k3')
  await expect(page.getByLabel('Reasoning effort')).toBeVisible()
  await expect(page.getByLabel('temperature')).toBeDisabled()
  await expect(page.getByLabel('top_p')).toBeDisabled()
  await expect(page.getByLabel('Thinking budget')).toHaveCount(0)
  await closeSettings(page)
  await send(page, 'first')
  await expect(page.locator('[data-role="assistant"]')).toContainText('Kimi reply')
  expect(bodies[0]).not.toHaveProperty('reasoning_effort')
  expect(bodies[0]).not.toHaveProperty('temperature')
  expect(bodies[0]).not.toHaveProperty('top_p')
  await openSettings(page)
  await expect(page.getByRole('option', { name: 'Medium · medium', exact: true })).toHaveCount(0)
  await page.getByLabel('Reasoning effort').selectOption('max')
  await closeSettings(page)
  await send(page, 'next')
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1].reasoning_effort).toBe('max')
  expect(bodies[1].messages[1]).toMatchObject({ role: 'assistant', reasoning_content: 'plan first' })
})

test('推理模型仅 none 可采样，模型切换清空旧参数和努力程度', async ({ page }) => {
  const bodies = await prepare(page, { profiles: { 'gpt-6-sol': GPT_PROFILE, 'kimi-k3': KIMI_PROFILE } })
  await page.goto('/portal/playground')
  await openSettings(page)
  await page.getByLabel('Model ID').fill('gpt-6-sol')
  await expect(page.getByLabel('Reasoning effort')).toBeVisible()
  await expect(page.getByLabel('temperature')).toBeDisabled()
  await page.getByLabel('Reasoning effort').selectOption('none')
  await expect(page.getByLabel('temperature')).toBeEnabled()
  await page.getByLabel('temperature').fill('0.7')
  await closeSettings(page)
  await send(page, 'none sampling')
  await expect.poll(() => bodies.length).toBe(1)
  expect(bodies[0]).toMatchObject({ temperature: 0.7, reasoning_effort: 'none' })
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
  await openSettings(page)
  await page.getByLabel('Model ID').fill('kimi-k3')
  await expect(page.getByLabel('Reasoning effort')).toContainText('default max')
  await expect(page.getByLabel('temperature')).toHaveValue('')
  await closeSettings(page)
  await send(page, 'model defaults')
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1]).not.toHaveProperty('temperature')
  expect(bodies[1]).not.toHaveProperty('reasoning_effort')
})

test('预算型模型显示预算而非努力程度，验证输出上限且请求传统一预算', async ({ page }) => {
  const bodies = await prepare(page, { profiles: { 'budget-model': { ...GPT_PROFILE, sampling_requires_none: false, sampling_requires_no_budget: true, efforts: [], default_effort: null, budget_min: 1024, budget_max: 32000 } } })
  await page.goto('/portal/playground')
  await openSettings(page)
  await page.getByLabel('Model ID').fill('budget-model')
  await expect(page.getByLabel('Thinking budget')).toBeVisible()
  await expect(page.getByLabel('Reasoning effort')).toHaveCount(0)
  await page.getByLabel('temperature').fill('0.7')
  await page.getByLabel('Thinking budget').fill('2048')
  await expect(page.getByLabel('temperature')).toBeDisabled()
  await page.getByLabel('Output token cap').fill('1024')
  await closeSettings(page)
  await page.getByPlaceholder(/Enter to send/).fill('budget')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await openSettings(page)
  await page.getByLabel('Output token cap').fill('4096')
  await closeSettings(page)
  await send(page, 'budget')
  await expect.poll(() => bodies.length).toBe(1)
  expect(bodies[0]).toMatchObject({ reasoning: { max_tokens: 2048 }, max_tokens: 4096 })
  expect(bodies[0]).not.toHaveProperty('temperature')
})

test('模型目录同时读取后续模型页和分组页，不把第一页当完整目录', async ({ page }) => {
  await prepare(page)
  const requests: string[] = []
  await page.route('**/api/pricing**', async (route) => {
    const url = new URL(route.request().url())
    requests.push(url.search)
    const offset = Number(url.searchParams.get('offset') ?? 0), groupOffset = Number(url.searchParams.get('group_offset') ?? 0)
    const first = { ...PRICING.models[0], groups: groupOffset === 0 ? ['default'] : ['vip'] }
    const second = { ...PRICING.models[0], model: 'kimi-k3', groups: groupOffset === 0 ? ['default'] : ['vip'] }
    await route.fulfill({ json: {
      models: [offset === 0 ? first : second], groups: [PRICING.groups[groupOffset]], pricing_epoch: 4,
      total: 2, limit: 100, offset, has_more: offset === 0, next_offset: offset === 0 ? 1 : null,
      groups_page: { total: 2, limit: 100, offset: groupOffset, has_more: groupOffset === 0, next_offset: groupOffset === 0 ? 1 : null },
    } })
  })
  await page.goto('/portal/playground')
  await page.locator('[data-slot="playground-model-picker"]').click()
  const options = page.getByRole('listbox', { name: 'Select model' }).getByRole('option')
  await expect(options).toHaveCount(2)
  await expect(page.getByRole('listbox', { name: 'Select model' })).toContainText('kimi-k3')
  expect(requests.some((r) => r.includes('group_offset=1'))).toBe(true)
  expect(requests.some((r) => r.includes('offset=1'))).toBe(true)
})

test('旧后端缺少规则时禁用采样，不发送存储中的旧参数', async ({ page }) => {
  const bodies = await prepare(page)
  await page.addInitScript(() => localStorage.setItem('okapi.playground.settings.7', JSON.stringify({ model: 'kimi-k3', system: '', temperature: '1', topP: '1', maxTokens: '', keyId: '', reasoningEffort: 'medium' })))
  await page.route('**/api/me/playground/parameters**', (route) => route.fulfill({ status: 404, json: { error: { code: 'not_found' } } }))
  await page.goto('/portal/playground')
  await openSettings(page)
  await expect(page.getByText('Parameter rules unavailable.', { exact: false })).toBeVisible()
  await expect(page.getByLabel('temperature')).toBeDisabled()
  await closeSettings(page)
  await send(page, 'safe defaults')
  await expect.poll(() => bodies.length).toBe(1)
  expect(bodies[0]).not.toHaveProperty('temperature')
  expect(bodies[0]).not.toHaveProperty('top_p')
  expect(bodies[0]).not.toHaveProperty('reasoning_effort')
})

test('工具调用：以折叠卡片显示函数名与参数预览，展开是缩进后的参数，可复制与再折叠', async ({ page }) => {
  await prepare(page, { respond: () => toolSse([WEATHER, CLOCK]) })
  await page.goto('/portal/playground')
  await send(page, 'weather in Paris and the time?')
  const cards = page.locator('[data-slot="tool-call"]')
  await expect(cards).toHaveCount(2)
  // 分片到达的参数被拼完整；折叠态的摘要只露函数名 + 单行预览 + 状态
  await expect(cards.nth(0).locator('summary')).toContainText('get_weather')
  await expect(cards.nth(0).locator('summary')).toContainText('{"city":"Paris","unit":"celsius"}')
  await expect(cards.nth(1).locator('summary')).toContainText('get_time')
  await expect(cards.nth(0).locator('summary')).toContainText('awaiting result')
  // 没有正文时气泡里只有卡片，不留空的 Markdown 块
  await expect(page.locator('[data-role="assistant"] [data-slot="tool-calls"]')).toBeVisible()
  // 等结果的调用在生成完后自动展开；用户可以手动折叠，再点开
  const first = cards.nth(0)
  await expect(first).toHaveAttribute('open', '')
  await expect(first.locator('[data-slot="tool-call-args"]')).toHaveText('{\n  "city": "Paris",\n  "unit": "celsius"\n}')
  await first.locator('summary').click()
  await expect(first).not.toHaveAttribute('open', '')
  await expect(first.locator('[data-slot="tool-call-args"]')).toBeHidden()
  await first.locator('summary').click()
  await expect(first.locator('[data-slot="tool-call-args"]')).toBeVisible()
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await first.getByRole('button', { name: 'Copy arguments' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('{\n  "city": "Paris",\n  "unit": "celsius"\n}')
})

test('工具定义：折叠区里填 JSON，非法时报错并禁发，合法时随请求发出；清空则不带 tools', async ({ page }) => {
  const bodies = await prepare(page)
  await page.goto('/portal/playground')
  await page.getByPlaceholder(/Enter to send/).fill('hello')
  await openSettings(page)
  const section = page.locator('[data-slot="playground-tools"]')
  await expect(section).not.toHaveAttribute('open', '')
  await section.locator('summary').click()
  const box = page.getByLabel('Tools (JSON array)')

  await box.fill('{not json')
  await expect(page.getByRole('dialog').getByText('Not valid JSON.')).toBeVisible()
  await section.locator('summary').press('Space')
  await expect(box).toBeHidden()
  await expect(section.locator('summary')).toContainText('Not valid JSON.')
  await section.locator('summary').press('Enter')
  await expect(box).toHaveValue('{not json')
  await closeSettings(page)
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()

  await openSettings(page)
  await box.fill('[{"type":"function"}]')
  await expect(page.getByRole('dialog').getByText(/Must be a non-empty array/)).toBeVisible()
  await closeSettings(page)
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()

  await openSettings(page)
  await section.getByRole('button', { name: 'Insert example' }).click()
  await expect(section.locator('summary')).toContainText('1 tools')
  await closeSettings(page)
  await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled()
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.locator('[data-role="assistant"]')).toContainText('Hello playground')
  expect(bodies[0].tools).toHaveLength(1)
  expect(bodies[0].tools![0].function.name).toBe('get_weather')

  // 清空后不再带 tools；刷新后工具定义仍在（折叠区有内容时默认展开）
  await openSettings(page)
  await section.getByRole('button', { name: 'Clear', exact: true }).click()
  await closeSettings(page)
  await send(page, 'again')
  await expect.poll(() => bodies.length).toBe(2)
  expect(bodies[1]).not.toHaveProperty('tools')
  await openSettings(page)
  await box.fill(TOOLS_JSON)
  await page.reload()
  await openSettings(page)
  await expect(page.locator('[data-slot="playground-tools"]')).toHaveAttribute('open', '')
  await expect(page.getByLabel('Tools (JSON array)')).toHaveValue(TOOLS_JSON)
})

test('回填工具结果并继续：全部填完才能提交，请求带成对的 tool_calls / tool 消息，结果在折叠卡片里可见', async ({ page }) => {
  const bodies = await prepare(page, { respond: (n) => (n === 1 ? toolSse([WEATHER, CLOCK]) : sseBody('It is sunny and 14:05.')) })
  await page.goto('/portal/playground')
  await send(page, 'weather and time in Paris?')
  const cards = page.locator('[data-slot="tool-call"]')
  await expect(cards).toHaveCount(2)
  const submit = page.getByRole('button', { name: 'Submit results and continue' })
  await expect(submit).toBeDisabled()
  await expect(page.getByText('2 call(s) still need a result')).toBeVisible()
  await page.getByLabel('Result of get_weather').fill('{"temp_c":14,"sky":"sunny"}')
  await expect(submit).toBeDisabled()
  await expect(page.getByText('1 call(s) still need a result')).toBeVisible()
  await page.getByLabel('Result of get_time').fill('14:05')
  await expect(submit).toBeEnabled()
  await submit.click()

  await expect(page.locator('[data-role="assistant"]').last()).toContainText('It is sunny and 14:05.')
  expect(bodies).toHaveLength(2)
  // 续写请求：用户消息 → assistant(tool_calls, content=null) → 每个调用一条 tool 消息（id 配对）
  expect(bodies[1].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool'])
  expect(bodies[1].messages[1].content).toBeNull()
  expect(bodies[1].messages[1].tool_calls).toEqual([
    { id: 'call_w1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris","unit":"celsius"}' } },
    { id: 'call_t1', type: 'function', function: { name: 'get_time', arguments: '{"tz":"Europe/Paris"}' } },
  ])
  expect(bodies[1].messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_w1', content: '{"temp_c":14,"sky":"sunny"}' })
  expect(bodies[1].messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_t1', content: '14:05' })
  // 不新增用户消息；已回填的卡片折叠，展开可见结果
  await expect(page.locator('[data-role="user"]')).toHaveCount(1)
  const first = cards.nth(0)
  await expect(first).toHaveAttribute('data-state', 'done')
  await expect(first).not.toHaveAttribute('open', '')
  await expect(first.locator('summary')).toContainText('answered')
  await first.locator('summary').click()
  await expect(first.locator('[data-slot="tool-call-result"]')).toHaveText('{"temp_c":14,"sky":"sunny"}')

  // 对续写重新生成：只重做续写（同样的 tool 消息），不丢工具调用
  await page.getByRole('button', { name: 'Regenerate' }).click()
  await expect.poll(() => bodies.length).toBe(3)
  expect(bodies[2].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool'])
  await expect(cards).toHaveCount(2)
  // 刷新后工具调用与结果仍在
  await page.reload()
  await expect(page.locator('[data-slot="tool-call"]')).toHaveCount(2)
  await page.locator('[data-slot="tool-call"]').nth(1).locator('summary').click()
  await expect(page.locator('[data-slot="tool-call"]').nth(1).locator('[data-slot="tool-call-result"]')).toHaveText('14:05')
})

test('没回填就继续聊天：历史里不带孤立的 tool_calls，请求始终合法', async ({ page }) => {
  const bodies = await prepare(page, { respond: (n) => (n === 1 ? toolSse([WEATHER]) : undefined) })
  await page.goto('/portal/playground')
  await send(page, 'weather?')
  await expect(page.locator('[data-slot="tool-call"]')).toHaveCount(1)
  await send(page, 'never mind, say hi')
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Hello playground')
  // 第二次请求：没有结果的工具调用被略去（它也没有正文），只剩两条用户消息
  expect(bodies[1].messages.map((m) => [m.role, m.content])).toEqual([['user', 'weather?'], ['user', 'never mind, say hi']])
  expect(JSON.stringify(bodies[1])).not.toContain('tool_calls')
  // 旧回合的卡片不再提供填写入口，标明"未回填"
  const old = page.locator('[data-slot="tool-call"]').first()
  await expect(old.locator('summary')).toContainText('no result')
  await old.locator('summary').click()
  await expect(old.getByRole('textbox')).toHaveCount(0)
})

test('导出对话含工具调用的名称、参数与返回结果', async ({ page }) => {
  await prepare(page, { respond: (n) => (n === 1 ? toolSse([WEATHER]) : sseBody('Sunny.')) })
  await page.goto('/portal/playground')
  await send(page, 'weather?')
  await page.getByLabel('Result of get_weather').fill('sunny, 14C')
  await page.getByRole('button', { name: 'Submit results and continue' }).click()
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Sunny.')
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export conversation' }).click()])
  const text = readFileSync((await download.path())!, 'utf8')
  expect(text).toContain('## Assistant\n\n### Tool call: get_weather\n\n```json\n{\n  "city": "Paris",\n  "unit": "celsius"\n}\n```\n\n**Result**\n\n```\nsunny, 14C\n```')
  expect(text).toContain('Sunny.')
})

test('Agent 数学求值器：零 eval 精确计算并拦截除零与非法表达式', () => {
  expect(evaluateMath('(50 * 2.5) + (10 * 10)')).toBe(225)
  expect(evaluateMath('round(sqrt(2), 4)')).toBe(1.4142)
  expect(evaluateMath('2 ^ 3 ^ 2')).toBe(512)
  expect(evaluateMath('avg(10, 20, 30)')).toBe(20)
  expect(() => evaluateMath('1 / 0')).toThrow(/Division by zero/)
  expect(() => evaluateMath('alert(1)')).toThrow(/Unknown function/)
})

test('Agent 模式：自主 ReAct 多步循环自动执行计划、价目查询、算费与工作区产物预览', async ({ page }) => {
  const bodies = await prepare(page, {
    respond: (n) => {
      if (n === 1) {
        return toolSse([
          {
            id: 'call_plan_1',
            name: 'update_plan',
            args: JSON.stringify({
              steps: [
                { title: 'Lookup models and calculate cost', status: 'in_progress' },
                { title: 'Write pricing artifact', status: 'pending' },
              ],
            }),
          },
          { id: 'call_models_1', name: 'lookup_models', args: JSON.stringify({ query: 'gpt' }) },
          { id: 'call_math_1', name: 'calculate', args: JSON.stringify({ expression: '20 * 2 + 5 * 16' }) },
        ])
      }
      if (n === 2) {
        return toolSse([
          {
            id: 'call_file_1',
            name: 'write_file',
            args: JSON.stringify({
              path: 'report.md',
              content: '# Cost Report\n\nTotal estimated cost: **$120**.',
            }),
          },
          {
            id: 'call_plan_2',
            name: 'update_plan',
            args: JSON.stringify({
              steps: [
                { title: 'Lookup models and calculate cost', status: 'done' },
                { title: 'Write pricing artifact', status: 'done' },
              ],
            }),
          },
        ])
      }
      return sseBody('Done! Created `report.md` with total cost **$120**.')
    },
  })

  await page.goto('/portal/playground')
  // 切换到 Agent 模式
  await page.locator('[data-slot="playground-mode-switch"]').getByRole('button', { name: 'Agent' }).click()
  await expect(page.locator('[data-slot="agent-empty-state"]')).toBeVisible()

  await send(page, 'Analyze GPT-5 cost and write report.md')

  // 自主完成 3 步（Step 1 工具 → Step 2 写文件与更新计划 → Step 3 最终答复）
  await expect.poll(() => bodies.length).toBe(3)
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Created report.md with total cost $120.')

  // 第 1 次请求自动携带 Agent system 提示词与内置工具定义
  expect(bodies[0].messages[0].role).toBe('system')
  expect(bodies[0].tools?.some((item) => item.function.name === 'write_file')).toBe(true)
  expect(bodies[0].tools?.some((item) => item.function.name === 'calculate')).toBe(true)

  // 第 2 次请求携带内置工具自动执行的精确结果（含 lookup_models 真实价格与 calculate = 120）
  const toolMessages = bodies[1].messages.filter((m) => m.role === 'tool')
  expect(toolMessages).toHaveLength(3)
  expect(toolMessages[1].content).toContain('gpt-5')
  expect(toolMessages[2].content).toContain('"value": 120')

  // 第 3 次请求 system 提示词已自动感知新写入的 report.md
  expect(bodies[2].messages[0].content).toContain('report.md')

  // 顶部迷你计划进度条与桌面右侧工作区文件预览面板均自动就位
  await expect(page.locator('[data-slot="agent-plan-bar"]')).toContainText('2/2')
  await expect(page.locator('[data-slot="agent-workspace-panel"]')).toBeVisible()
  await expect(page.locator('[data-workspace-file="report.md"]')).toBeVisible()
  await expect(page.locator('[data-slot="agent-file-viewer"]')).toContainText('Total estimated cost: $120.')
})

test('Agent 模式：人工批准闸（Approve）、斜杠命令与多会话线程隔离切换', async ({ page }) => {
  const bodies = await prepare(page, {
    respond: (n) => {
      if (n === 1) {
        return toolSse([
          { id: 'call_wf_1', name: 'write_file', args: JSON.stringify({ path: 'hello.txt', content: 'hi from agent' }) },
        ])
      }
      return sseBody('Saved hello.txt successfully.')
    },
  })

  await page.goto('/portal/playground')
  // 通过斜杠命令 /agent 切换模式，再通过 /tools 打开工具设置切为「Approve」
  const input = page.getByPlaceholder(/Enter to send/)
  await input.fill('/ag')
  await expect(page.locator('[data-slot="playground-slash-menu"]')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-slot="agent-empty-state"]')).toBeVisible()

  await input.fill('/tools')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-slot="agent-tools-panel"]')).toBeVisible()
  await page.getByLabel('Tool execution policy').selectOption('approve')

  await send(page, 'Create hello.txt')
  await expect.poll(() => bodies.length).toBe(1)

  // Approve 模式下不自动执行，等待用户点击「Approve & run」
  const approveBtn = page.getByRole('button', { name: 'Approve & run' })
  await expect(approveBtn).toBeVisible()
  await approveBtn.click()

  await expect.poll(() => bodies.length).toBe(2)
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Saved hello.txt successfully.')
  await expect(page.locator('[data-workspace-file="hello.txt"]')).toBeVisible()

  // /new 开启全新会话线程；旧线程可在会话抽屉切回并完整保留文件与消息
  await input.fill('/new')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-role]')).toHaveCount(0)
  await expect(page.locator('[data-workspace-file="hello.txt"]')).toHaveCount(0)

  await page.getByRole('button', { name: 'Sessions' }).click()
  const sessionsDrawer = page.locator('[data-slot="agent-sessions-drawer"]')
  await expect(sessionsDrawer).toBeVisible()
  await sessionsDrawer.getByRole('button', { name: /Create hello\.txt/ }).click()
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Saved hello.txt successfully.')
  await expect(page.locator('[data-workspace-file="hello.txt"]')).toBeVisible()
})

test('Agent 系统 MCP 控制面：按权限动态发现、只读自动执行、写操作在 Auto 模式下也强制人工确认', async ({ page }) => {
  const mcpRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
  const bodies = await prepare(page, {
    respond: (n) => {
      if (n === 1) {
        return toolSse([{ id: 'call_mcp_read', name: 'diagnose', args: '{}' }])
      }
      if (n === 2) {
        return toolSse([
          {
            id: 'call_mcp_write',
            name: 'channel_toggle',
            args: JSON.stringify({ channel_id: 7, enable: false }),
          },
        ])
      }
      return sseBody('Channel #7 has been disabled after your approval.')
    },
  })

  // 注册在 prepare 之后（Playwright 路由按 LIFO 优先匹配），优先拦截同源 POST /mcp
  await page.route('**/mcp', async (route) => {
    const req = JSON.parse(route.request().postData() ?? '{}') as {
      id: number
      method: string
      params?: Record<string, unknown>
    }
    mcpRequests.push({ method: req.method, params: req.params })
    if (req.method === 'tools/list') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            tools: [
              {
                name: 'diagnose',
                description: 'Full-chain health check.',
                inputSchema: { type: 'object', properties: {} },
                annotations: { readOnlyHint: true, destructiveHint: false },
              },
              {
                name: 'channel_toggle',
                description: 'Enable/disable a channel.',
                inputSchema: {
                  type: 'object',
                  required: ['channel_id', 'enable'],
                  properties: {
                    channel_id: { type: 'integer' },
                    enable: { type: 'boolean' },
                  },
                },
                annotations: { readOnlyHint: false, destructiveHint: true },
              },
            ],
          },
        }),
      })
      return
    }
    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '')
      if (name === 'diagnose') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [{ type: 'text', text: '{"pg":"ok","cooling_channels":[7]}' }],
              structuredContent: { pg: 'ok', cooling_channels: [7] },
              isError: false,
            },
          }),
        })
        return
      }
      if (name === 'channel_toggle') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [{ type: 'text', text: '{"channel_id":7,"status":2}' }],
              structuredContent: { channel_id: 7, status: 2 },
              isError: false,
            },
          }),
        })
        return
      }
    }
    await route.fulfill({ status: 400, body: '{}' })
  })

  await page.goto('/portal/playground')
  // 默认 Chat 模式零 /mcp 请求，不影响既有契约
  await expect(page.getByText('Pick a model and send a message to start.')).toBeVisible()
  expect(mcpRequests).toHaveLength(0)

  // 切到 Agent 模式后自动发现当前账号的系统 MCP 工具
  await page.locator('[data-slot="playground-mode-switch"]').getByRole('button', { name: 'Agent' }).click()
  await expect.poll(() => mcpRequests.some((r) => r.method === 'tools/list')).toBe(true)
  await expect(page.locator('[data-slot="agent-empty-state"]')).toContainText('System MCP (2)')
  await expect(page.locator('[data-agent-starter="mcp_health"]')).toBeVisible()

  // 工具面板展示已连接状态与只读/写权限分布
  const input = page.getByPlaceholder(/Enter to send/)
  await input.fill('/tools')
  await page.keyboard.press('Enter')
  const mcpPanel = page.locator('[data-slot="agent-mcp-panel"]')
  await expect(mcpPanel).toBeVisible()
  await expect(mcpPanel).toContainText('Connected · 2 tools')
  await expect(mcpPanel).toContainText('1 read-only · 1 write')

  // 默认 Auto 策略下：Step 1 的只读 MCP 工具 diagnose 自动执行；Step 2 的写工具 channel_toggle 强制暂停等审批
  await send(page, 'Check health and disable cooling channel 7')
  await expect.poll(() => bodies.length).toBe(2)

  // 第 1 次请求的 tools 清单已合并系统 MCP 工具定义
  expect(bodies[0].tools?.some((item) => item.function.name === 'diagnose')).toBe(true)
  expect(bodies[0].tools?.some((item) => item.function.name === 'channel_toggle')).toBe(true)

  // 第 2 次请求已收到 diagnose 自动执行的观测结果
  const readToolMsg = bodies[1].messages.find((m) => m.role === 'tool')
  expect(readToolMsg?.content).toContain('"cooling_channels"')

  // 写工具 channel_toggle 绝不能在点击前被执行，且 UI 明确标出 MCP Write 与人工确认警示
  expect(mcpRequests.filter((r) => r.method === 'tools/call').map((r) => r.params?.name)).toEqual(['diagnose'])
  await expect(page.locator('[data-slot="tool-calls"]').last()).toContainText('MCP Write')
  await expect(page.locator('[data-slot="tool-calls"]').last()).toContainText('system write action(s) require explicit confirmation')

  // 人工点击「Approve & run」后，才真正发起 channel_toggle 并完成闭环
  await page.getByRole('button', { name: 'Approve & run' }).click()
  await expect.poll(() => bodies.length).toBe(3)
  expect(mcpRequests.filter((r) => r.method === 'tools/call').map((r) => r.params?.name)).toEqual([
    'diagnose',
    'channel_toggle',
  ])
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Channel #7 has been disabled after your approval.')
})

test('Agent 图片识别与 URL 安全守卫：不误判纯视觉输入模型，严防危险协议', () => {
  expect(
    isImageGenerationModel({
      model: 'gpt-4o',
      display_name: 'GPT-4o',
      vendor: 'OpenAI',
      mode: 'ratio',
      model_ratio: '1',
      completion_ratio: '4',
      cache_ratio: null,
      cache_write_ratio: null,
      audio_ratio: null,
      audio_completion_ratio: null,
      image_ratio: '2.5',
      per_call_price_micro: null,
      groups: ['default'],
    }),
  ).toBe(false)
  expect(
    isImageGenerationModel({
      model: 'custom-draw-v1',
      display_name: 'Custom Draw',
      vendor: 'Custom',
      catalog_config: { kind: 'image_generation', output_modalities: ['image'] },
      mode: 'per_call',
      model_ratio: null,
      completion_ratio: null,
      cache_ratio: null,
      cache_write_ratio: null,
      audio_ratio: null,
      audio_completion_ratio: null,
      image_ratio: null,
      per_call_price_micro: 40_000,
      groups: ['default'],
    }),
  ).toBe(true)
  expect(
    isImageGenerationModel({
      model: 'gpt-image-1',
      display_name: 'GPT Image 1',
      vendor: 'OpenAI',
      mode: 'per_call',
      model_ratio: null,
      completion_ratio: null,
      cache_ratio: null,
      cache_write_ratio: null,
      audio_ratio: null,
      audio_completion_ratio: null,
      image_ratio: null,
      per_call_price_micro: 40_000,
      groups: ['default'],
    }),
  ).toBe(true)

  expect(isSafeImageSrc('blob:http://127.0.0.1:4173/abc-123')).toBe(true)
  expect(isSafeImageSrc('https://cdn.example.com/a.png')).toBe(true)
  expect(isSafeImageSrc('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
  expect(isSafeImageSrc('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe(false)
  expect(isSafeImageSrc('javascript:alert(1)')).toBe(false)
})

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const TINY_PNG_EDIT_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

test('Agent 系统图片 API：计费生图默认确认闸、缩略图预览与工作区入库、二次改图与上下文零 base64 泄漏', async ({ page }) => {
  const imageCalls: Array<{ path: string; body: Record<string, unknown> }> = []
  const bodies = await prepare(page, {
    respond: (n) => {
      if (n === 1) {
        return toolSse([
          {
            id: 'call_img_gen_1',
            name: 'generate_image',
            args: JSON.stringify({ prompt: 'minimalist okapi gateway icon', size: '1024x1024' }),
          },
        ])
      }
      if (n === 2) {
        return sseBody('Generated `images/gen-001.png` for you.')
      }
      if (n === 3) {
        return toolSse([
          {
            id: 'call_img_edit_1',
            name: 'edit_image',
            args: JSON.stringify({
              image_path: 'images/gen-001.png',
              prompt: 'switch to neon dark theme',
            }),
          },
        ])
      }
      return sseBody('Updated to neon dark theme in `images/edit-001.png`.')
    },
  })

  // 给目录加上图片生成模型 gpt-image-1
  await page.route('**/api/pricing**', async (route) => {
    await route.fulfill({
      json: {
        ...PRICING,
        models: [
          ...PRICING.models,
          {
            model: 'gpt-image-1',
            display_name: 'GPT Image 1',
            vendor: 'OpenAI',
            catalog_config: { kind: 'image_generation', output_modalities: ['image'] },
            mode: 'per_call',
            model_ratio: null,
            completion_ratio: null,
            cache_ratio: null,
            cache_write_ratio: null,
            audio_ratio: null,
            audio_completion_ratio: null,
            image_ratio: null,
            per_call_price_micro: 40_000,
            groups: ['default', 'vip'],
          },
        ],
      },
    })
  })

  await page.route('**/api/me/playground/images/*', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    const body = JSON.parse(req.postData() ?? '{}') as Record<string, unknown>
    imageCalls.push({ path, body })
    if (path.endsWith('/generations')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          created: 1_700_000_000,
          data: [{ b64_json: TINY_PNG_B64, revised_prompt: 'clean minimalist okapi gateway icon' }],
        }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        created: 1_700_000_001,
        data: [{ b64_json: TINY_PNG_EDIT_B64, revised_prompt: 'neon dark okapi gateway icon' }],
      }),
    })
  })

  await page.goto('/portal/playground')
  await page.locator('[data-slot="playground-mode-switch"]').getByRole('button', { name: 'Agent' }).click()

  // 空状态露出图片快捷任务；工具面板自动识别出 1 个图片模型且默认开启生图确认闸
  await expect(page.locator('[data-agent-starter="image_studio"]')).toBeVisible()
  const input = page.getByPlaceholder(/Enter to send/)
  await input.fill('/tools')
  await page.keyboard.press('Enter')
  const imagePanel = page.locator('[data-slot="agent-image-panel"]')
  await expect(imagePanel).toBeVisible()
  await expect(imagePanel).toContainText('1 image model(s)')

  // 第 1 步：触发 generate_image —— Auto 模式下默认受生图确认闸拦截，点批准前绝不调图片 API
  await send(page, 'Design a gateway icon')
  await expect.poll(() => bodies.length).toBe(1)
  expect(bodies[0].tools?.some((item) => item.function.name === 'generate_image')).toBe(true)
  expect(bodies[0].tools?.some((item) => item.function.name === 'edit_image')).toBe(true)
  expect(imageCalls).toHaveLength(0)

  await expect(page.locator('[data-slot="tool-calls"]').last()).toContainText('Image API')
  await expect(page.locator('[data-slot="tool-calls"]').last()).toContainText('billed image API call(s) awaiting your confirmation')

  // 点击批准执行
  await page.getByRole('button', { name: 'Approve & run' }).click()
  await expect.poll(() => bodies.length).toBe(2)
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Generated images/gen-001.png for you.')

  // 断言后端收到的生图请求自动补全默认图片模型 gpt-image-1
  expect(imageCalls).toHaveLength(1)
  expect(imageCalls[0].path).toBe('/api/me/playground/images/generations')
  expect(imageCalls[0].body).toMatchObject({
    model: 'gpt-image-1',
    prompt: 'minimalist okapi gateway icon',
    n: 1,
    size: '1024x1024',
  })

  // 断言回传给大模型的 tool 消息含工作区路径与 revised_prompt，且严禁泄漏原始 base64
  const genToolMsg = bodies[1].messages.find((m) => m.role === 'tool')
  expect(genToolMsg?.content).toContain('images/gen-001.png')
  expect(genToolMsg?.content).toContain('clean minimalist okapi gateway icon')
  expect(genToolMsg?.content).not.toContain(TINY_PNG_B64)

  // 聊天气泡与右侧工作区均渲染出 blob: 预览图
  await expect(page.locator('[data-slot="tool-call-image"][data-image-path="images/gen-001.png"] img')).toHaveAttribute('src', /^blob:/)
  await expect(page.locator('[data-workspace-file="images/gen-001.png"]')).toBeVisible()
  await expect(page.locator('[data-slot="agent-file-viewer"] img')).toHaveAttribute('src', /^blob:/)

  // 关闭生图确认闸后，第 2 步 edit_image 在 Auto 模式下自动执行并携带工作区原图 data URL
  await page.locator('[data-workspace-tab="tools"]').click()
  await imagePanel.getByRole('switch', { name: /Confirm before billed image calls/ }).click()

  await send(page, 'Make it neon dark mode')
  await expect.poll(() => bodies.length).toBe(4)
  await expect(page.locator('[data-role="assistant"]').last()).toContainText('Updated to neon dark theme in images/edit-001.png.')

  expect(imageCalls).toHaveLength(2)
  expect(imageCalls[1].path).toBe('/api/me/playground/images/edits')
  const sentImages = imageCalls[1].body.images as Array<{ image_url: string }>
  expect(sentImages).toHaveLength(1)
  expect(sentImages[0].image_url).toMatch(/^data:image\/png;base64,/)
  await expect(page.locator('[data-slot="tool-call-image"][data-image-path="images/edit-001.png"] img')).toHaveAttribute('src', /^blob:/)
  await expect(page.locator('[data-workspace-file="images/edit-001.png"]')).toBeVisible()
})
