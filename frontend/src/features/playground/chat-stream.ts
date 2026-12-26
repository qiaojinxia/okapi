/// OpenAI Chat Completions 流式响应的浏览器侧解析（IMPLEMENTATION §11.39）。
///
/// 不用 `EventSource`：它只支持 GET、不能带 Authorization 头。这里用 `fetch` + `ReadableStream`
/// 手切 SSE：按空行分事件、取 `data:` 行、`[DONE]` 收尾。纯函数部分（`parseSseChunk` /
/// `applyChunk`）与网络无关，便于单测与 e2e 桩。

export interface ChatUsage {
  prompt_tokens: number
  completion_tokens: number
  cached_tokens: number
  reasoning_tokens: number
}

/// 流式里一个工具调用的增量：同一个 `index` 的片段按到达顺序拼成完整调用——
/// `id` / `name` 通常只在首块出现，`arguments` 是分片的 JSON 文本。
export interface ToolCallDelta {
  index: number
  id?: string
  name?: string
  arguments: string
}

export interface StreamDelta {
  /// 正文增量（可能为空串）。
  content: string
  /// 推理增量（reasoning_content / reasoning）；客户端可选择折叠显示。
  reasoning: string
  /// 本块里的工具调用增量（没有则为空数组）。
  toolCalls: ToolCallDelta[]
  /// 上游实际服务的模型名（首个带 model 的块）。
  model: string | null
  usage: ChatUsage | null
  finish: string | null
}

interface RawChunk {
  /// Responses 事件才有（`response.output_text.delta` 等）；Chat Completions 块没有。
  type?: string
  delta?: string
  response?: { model?: string; usage?: { input_tokens?: number; output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number } } | null }
  model?: string
  choices?: Array<{
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string | null } }> | null
    }
    finish_reason?: string | null
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
    completion_tokens_details?: { reasoning_tokens?: number }
  } | null
}

/// 一条回复里工具调用 `index` 的上限（不含）。`index` 决定合并时预留的数组长度：异常或被篡改的
/// 上游给一个 1e9（或 JSON 里的 1e400 → Infinity），会一次塞进上亿个空调用把标签页卡死；
/// 小数 index 合并时取不到槽位会直接抛错。超界 / 非整数的增量整条丢弃。
export const MAX_TOOL_CALLS = 256

/// 一个 SSE 事件的 data 行 JSON → 增量。认不出的块返回空增量而不是抛错：
/// 上游偶发的心跳 / 未知事件不该打断一段正在显示的回复。
export function applyChunk(data: string): StreamDelta {
  let raw: RawChunk
  try {
    raw = JSON.parse(data) as RawChunk
  } catch {
    return emptyDelta()
  }
  return applyParsedChunk(raw)
}

function emptyDelta(): StreamDelta {
  return { content: '', reasoning: '', toolCalls: [], model: null, usage: null, finish: null }
}

function applyParsedChunk(raw: RawChunk): StreamDelta {
  const empty = emptyDelta()
  if (typeof raw.type === 'string' && raw.type.startsWith('response.')) return applyResponsesEvent(raw, empty)
  const choice = raw.choices?.[0]
  const usage = raw.usage
    ? {
        prompt_tokens: raw.usage.prompt_tokens ?? 0,
        completion_tokens: raw.usage.completion_tokens ?? 0,
        cached_tokens: raw.usage.prompt_tokens_details?.cached_tokens ?? 0,
        reasoning_tokens: raw.usage.completion_tokens_details?.reasoning_tokens ?? 0,
      }
    : null
  return {
    content: choice?.delta?.content ?? '',
    reasoning: choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? '',
    toolCalls: (choice?.delta?.tool_calls ?? []).flatMap((call, position) => {
      const index = typeof call.index === 'number' && call.index >= 0 ? call.index : position
      if (!Number.isInteger(index) || index >= MAX_TOOL_CALLS) return []
      return [{
        index,
        ...(typeof call.id === 'string' && call.id !== '' ? { id: call.id } : {}),
        ...(typeof call.function?.name === 'string' && call.function.name !== '' ? { name: call.function.name } : {}),
        arguments: typeof call.function?.arguments === 'string' ? call.function.arguments : '',
      }]
    }),
    model: typeof raw.model === 'string' && raw.model !== '' ? raw.model : null,
    usage,
    finish: choice?.finish_reason ?? null,
  }
}

/// Responses 流（Codex 渠道的账号测试）：只取正文 / 推理摘要增量与收尾 usage。
function applyResponsesEvent(raw: RawChunk, empty: StreamDelta): StreamDelta {
  const delta = typeof raw.delta === 'string' ? raw.delta : ''
  switch (raw.type) {
    case 'response.output_text.delta':
      return { ...empty, content: delta }
    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta':
      return { ...empty, reasoning: delta }
    case 'response.created':
      return { ...empty, model: raw.response?.model ?? null }
    case 'response.completed': {
      const usage = raw.response?.usage
      return { ...empty, finish: 'stop', usage: usage ? {
        prompt_tokens: usage.input_tokens ?? 0,
        completion_tokens: usage.output_tokens ?? 0,
        cached_tokens: usage.input_tokens_details?.cached_tokens ?? 0,
        reasoning_tokens: usage.output_tokens_details?.reasoning_tokens ?? 0,
      } : null }
    }
    default:
      return empty
  }
}

/// 把新到的字节切成完整 SSE 事件的 data 载荷；未闭合的尾巴留在 `carry` 里等下一块。
export function parseSseChunk(carry: string, chunk: string): { events: string[]; carry: string } {
  const text = carry + chunk
  const parts = text.split(/\r?\n\r?\n/)
  const rest = parts.pop() ?? ''
  const events: string[] = []
  for (const block of parts) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (data !== '') events.push(data)
  }
  return { events, carry: rest }
}

/// 发给上游的工具调用（assistant 消息里的 `tool_calls`）。
export interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; reasoning_content?: string; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface ChatParams {
  model: string
  messages: ChatMessage[]
  temperature?: number
  top_p?: number
  max_tokens?: number
  reasoning_effort?: string
  reasoning?: { max_tokens: number }
  /// 工具定义（OpenAI `tools` 形状）；缺省 = 不声明任何工具。
  tools?: unknown[]
}

export interface StreamCallbacks {
  onDelta: (delta: StreamDelta) => void
  onDone: () => void
  /// `status` 为 HTTP 状态（网络 / 流中断为 0），供 `errors:http_<status>` 兜底文案。
  onError: (code: string, status: number, param?: string, message?: string) => void
}

interface ErrorEnvelope {
  error?: { code?: string; type?: string; param?: string; message?: string }
}

function errorMessage(error: ErrorEnvelope['error']): string | undefined {
  if (typeof error?.message !== 'string') return undefined
  const message = error.message.trim()
  return message && message !== error.code && message !== error.type ? message.slice(0, 2000) : undefined
}

/// 发起一次流式对话。`key` 是登录 key（页内直用，不落任何文件）。返回中断函数。
/// 中继地址是同源 `/api/me/playground/chat`：数据面不开 CORS，控制面在本进程内转交处理器。
/// `selectedKeyId` 非空时，请求改以该令牌（须与登录 key 同属一个用户）的身份调用。
export function streamChat(params: ChatParams, key: string, cb: StreamCallbacks, selectedKeyId: number | null = null): () => void {
  // 选用的令牌只带 id：明文由服务端解出并以它的身份调用，不经过浏览器
  return streamSse('/api/me/playground/chat', { ...params, stream: true }, key, cb,
    selectedKeyId !== null ? { 'X-Okapi-Playground-Key': String(selectedKeyId) } : {})
}

/// 同源 POST 一个流式请求并按 SSE 解析（试用台与渠道账号测试共用）。返回中断函数。
export function streamSse(url: string, body: unknown, key: string, cb: StreamCallbacks, headers: Record<string, string> = {}): () => void {
  const controller = new AbortController()
  void (async () => {
    let resp: Response
    try {
      const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers }
      if (key) reqHeaders.Authorization = `Bearer ${key}`
      resp = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: reqHeaders,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch {
      if (!controller.signal.aborted) cb.onError('network_error', 0)
      return
    }
    if (!resp.ok) {
      let code = `http_${resp.status}`
      let param: string | undefined
      let message: string | undefined
      try {
        const body = (await resp.json()) as ErrorEnvelope
        code = body.error?.code ?? body.error?.type ?? code
        param = body.error?.param
        message = errorMessage(body.error)
      } catch {
        // 非 JSON 错误体：保留 http_<status>
      }
      cb.onError(code, resp.status, param, message)
      return
    }
    const reader = resp.body?.getReader()
    if (!reader) {
      cb.onError('stream_unavailable', 0)
      return
    }
    const decoder = new TextDecoder()
    let carry = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const parsed = parseSseChunk(carry, decoder.decode(value, { stream: true }))
        carry = parsed.carry
        for (const data of parsed.events) {
          if (data === '[DONE]') {
            cb.onDone()
            return
          }
          let parsedJson: (RawChunk & ErrorEnvelope) | null = null
          try {
            parsedJson = JSON.parse(data) as RawChunk & ErrorEnvelope
          } catch {
            // Keep unknown or malformed SSE chunks compatible with applyChunk.
          }
          const error = parsedJson?.error
          if (error && typeof error === 'object') {
            cb.onError(error.code ?? error.type ?? 'stream_error', 0, error.param, errorMessage(error))
            await reader.cancel().catch(() => {})
            return
          }
          if (parsedJson) cb.onDelta(applyParsedChunk(parsedJson))
        }
      }
      // 没有 [DONE] 也算正常收尾（Anthropic / Gemini 方言经转换后可能不发）
      cb.onDone()
    } catch {
      if (!controller.signal.aborted) cb.onError('stream_error', 0)
    }
  })()
  return () => controller.abort()
}
