import type { AgentStarterTask, BuiltinToolExecResult } from './agent-tools'
import { getKey, getLoginMode } from '@/lib/api'

/// Okapi 内置系统 MCP 服务（`POST /mcp`）发现出的单个工具定义。
/// 工具清单由服务端按当前用户 RBAC 权限与全局 `mcp_write_enabled` 动态过滤返回。
export interface McpToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /// `true` = 只读查询（Auto 模式下可自动执行）；`false` = 写操作（任何模式下都必须经人工点击批准）。
  readOnly: boolean
  /// `true` = 管理员/运维级工具（非普通用户自助查询）。
  adminScope: boolean
}

export interface McpCatalog {
  tools: McpToolSpec[]
  readCount: number
  writeCount: number
  hasAdminTools: boolean
}

/// 服务端早期版本未带 `annotations.readOnlyHint` 时的只读兜底白名单（其余一律按写工具 fail-closed 处理）。
const KNOWN_READ_ONLY_MCP_TOOLS = new Set<string>([
  'query_balance',
  'query_usage',
  'list_my_keys',
  'list_models_pricing',
  'explain_bill',
  'platform_kpi',
  'channel_health',
  'usage_stats',
  'search_logs',
  'reconciliation_status',
  'dlq_list',
  'diagnose',
])

/// 普通用户自助查询工具（无需管理员权限点）。
const USER_SELF_SERVICE_MCP_TOOLS = new Set<string>([
  'query_balance',
  'query_usage',
  'list_my_keys',
  'list_models_pricing',
  'explain_bill',
])

/// 当用户拥有运维级系统 MCP 权限时，在 Agent 空状态追加的系统巡检/运营快捷任务。
export const AGENT_MCP_OPS_STARTERS: readonly AgentStarterTask[] = [
  {
    id: 'mcp_health',
    titleKey: 'portal:agentMcpStarterHealthTitle',
    descKey: 'portal:agentMcpStarterHealthDesc',
    promptKey: 'portal:agentMcpStarterHealthPrompt',
    badgeKey: 'portal:agentMcpBadge',
  },
  {
    id: 'mcp_kpi',
    titleKey: 'portal:agentMcpStarterKpiTitle',
    descKey: 'portal:agentMcpStarterKpiDesc',
    promptKey: 'portal:agentMcpStarterKpiPrompt',
    badgeKey: 'portal:agentMcpBadge',
  },
]

const MAX_TOOL_OUTPUT_CHARS = 64_000
const DISCOVER_TIMEOUT_MS = 10_000
const CALL_TIMEOUT_MS = 25_000

let rpcSeq = 1

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createLinkedSignal(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  cleanup: () => void
  timedOut: () => boolean
} {
  const controller = new AbortController()
  let didTimeout = false
  const timer = setTimeout(() => {
    didTimeout = true
    controller.abort()
  }, timeoutMs)
  const onParentAbort = () => controller.abort()
  if (parent) {
    if (parent.aborted) {
      controller.abort()
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
    timedOut: () => didTimeout,
  }
}

async function postMcpRpc(
  method: string,
  params: unknown,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<{
  ok: true
  result: Record<string, unknown>
} | {
  ok: false
  code: number | string
  message: string
}> {
  const key = getKey()
  if (!key && getLoginMode() !== 'account') {
    return { ok: false, code: 'auth', message: 'Not authenticated' }
  }
  const id = rpcSeq++
  const linked = createLinkedSignal(parentSignal, timeoutMs)
  try {
    const response = await fetch('/mcp', {
      method: 'POST',
      redirect: 'error',
      // 复用同源登录会话 Cookie（纯 Cookie 会话免本地 Bearer）或显式 API Key，严禁发往第三方 URL
      credentials: 'same-origin',
      signal: linked.signal,
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params }),
      }),
    })
    if (!response.ok) {
      const code = response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : `http_${response.status}`
      return { ok: false, code, message: `MCP endpoint returned HTTP ${response.status}` }
    }
    let data: unknown
    try {
      data = await response.json()
    } catch {
      return { ok: false, code: 'invalid_response', message: 'MCP endpoint returned non-JSON payload' }
    }
    if (!isRecord(data) || data.jsonrpc !== '2.0') {
      return { ok: false, code: 'invalid_response', message: 'Invalid JSON-RPC response envelope' }
    }
    if (isRecord(data.error)) {
      const errCode = typeof data.error.code === 'number' ? data.error.code : 'rpc_error'
      const errMsg = typeof data.error.message === 'string' ? data.error.message : 'MCP RPC error'
      return { ok: false, code: errCode, message: errMsg }
    }
    if (!isRecord(data.result)) {
      return { ok: false, code: 'invalid_response', message: 'Missing JSON-RPC result object' }
    }
    return { ok: true, result: data.result }
  } catch (err) {
    if (parentSignal?.aborted) {
      return { ok: false, code: 'aborted', message: 'Tool call cancelled by user' }
    }
    if (linked.timedOut()) {
      return { ok: false, code: 'timeout', message: `MCP request timed out after ${Math.round(timeoutMs / 1000)}s` }
    }
    return { ok: false, code: 'network', message: err instanceof Error ? err.message : String(err) }
  } finally {
    linked.cleanup()
  }
}

/// 通过同源 `POST /mcp` (`tools/list`) 动态发现当前登录账号有权调用的系统 MCP 工具清单。
export async function discoverMcpTools(signal?: AbortSignal): Promise<McpCatalog> {
  const res = await postMcpRpc('tools/list', undefined, signal, DISCOVER_TIMEOUT_MS)
  if (!res.ok) {
    throw new Error(res.message)
  }
  const rawList = Array.isArray(res.result.tools) ? res.result.tools : []
  const tools: McpToolSpec[] = []
  for (const item of rawList) {
    if (!isRecord(item) || typeof item.name !== 'string' || item.name.trim() === '') continue
    const annotations = isRecord(item.annotations) ? item.annotations : null
    // 优先信任服务端标准 MCP annotations.readOnlyHint；未知工具一律按写操作 fail-closed
    const readOnly =
      typeof annotations?.readOnlyHint === 'boolean'
        ? annotations.readOnlyHint
        : KNOWN_READ_ONLY_MCP_TOOLS.has(item.name)
    const inputSchema = isRecord(item.inputSchema)
      ? item.inputSchema
      : { type: 'object', properties: {} }
    tools.push({
      name: item.name,
      description: typeof item.description === 'string' ? item.description : '',
      inputSchema,
      readOnly,
      adminScope: !USER_SELF_SERVICE_MCP_TOOLS.has(item.name),
    })
  }
  const readCount = tools.filter((t) => t.readOnly).length
  const writeCount = tools.length - readCount
  const hasAdminTools = tools.some((t) => t.adminScope)
  return { tools, readCount, writeCount, hasAdminTools }
}

/// 将发现出的系统 MCP 工具转换为发往模型上游的 OpenAI `tools` 定义数组。
export function mcpToolsToWire(tools: readonly McpToolSpec[]): unknown[] {
  return tools.map((tool) => {
    const scopeHint = tool.readOnly
      ? '[Okapi System MCP · Read-only]'
      : '[Okapi System MCP · Write action, requires explicit human approval]'
    const description = tool.description ? `${tool.description} ${scopeHint}` : scopeHint
    return {
      type: 'function',
      function: {
        name: tool.name,
        description,
        parameters: tool.inputSchema,
      },
    }
  })
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n... [truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars]`
}

function formatMcpResultText(result: Record<string, unknown>): string {
  if (result.structuredContent !== undefined) {
    try {
      return truncateOutput(JSON.stringify(result.structuredContent, null, 2))
    } catch {
      // 回落到 content 文本
    }
  }
  if (Array.isArray(result.content)) {
    const chunks = result.content
      .filter((c): c is Record<string, unknown> => isRecord(c) && typeof c.text === 'string')
      .map((c) => String(c.text))
    if (chunks.length > 0) {
      const joined = chunks.join('\n')
      try {
        return truncateOutput(JSON.stringify(JSON.parse(joined), null, 2))
      } catch {
        return truncateOutput(joined)
      }
    }
  }
  return truncateOutput(JSON.stringify(result, null, 2))
}

/// 调用同源 Okapi 系统 MCP 工具（`POST /mcp` `tools/call`）。
/// 权限校验、写工具三道闸与 `mcp:{key_id}` 审计日志全部由服务端强制执行。
export async function callMcpTool(
  name: string,
  rawArgs: string,
  signal?: AbortSignal,
): Promise<BuiltinToolExecResult> {
  const start = performance.now()
  const elapsed = () => Math.max(1, Math.round(performance.now() - start))

  let parsedArgs: Record<string, unknown> = {}
  if (rawArgs.trim() !== '') {
    try {
      const parsed = JSON.parse(rawArgs) as unknown
      if (!isRecord(parsed)) {
        return {
          ok: false,
          output: JSON.stringify({ error: 'Tool arguments must be a JSON object' }, null, 2),
          durationMs: elapsed(),
        }
      }
      parsedArgs = parsed
    } catch (err) {
      return {
        ok: false,
        output: JSON.stringify(
          { error: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}` },
          null,
          2,
        ),
        durationMs: elapsed(),
      }
    }
  }

  const rpc = await postMcpRpc('tools/call', { name, arguments: parsedArgs }, signal, CALL_TIMEOUT_MS)
  if (!rpc.ok) {
    return {
      ok: false,
      output: JSON.stringify({ error: rpc.message, code: rpc.code }, null, 2),
      durationMs: elapsed(),
    }
  }
  const isError = rpc.result.isError === true
  return {
    ok: !isError,
    output: formatMcpResultText(rpc.result),
    durationMs: elapsed(),
  }
}
