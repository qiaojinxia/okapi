import type { PoolMember } from '@/features/pools/types'
import type { EgressBinding } from '@/features/proxies/types'
import {
  KNOWN_CLIENT_TYPES,
  OVERRIDE_MATCHERS,
  OVERRIDE_OPS,
  TOOL_LOSS_POLICIES,
  type AccountControl,
  type ChannelExtensions,
  type ChannelSettings,
  type ChannelSettingsPatch,
  type ClientProfile,
  type CodexClientGate,
  type KnownClientType,
  type LocalPeriod,
  type LowBalanceRule,
  type OverrideCondition,
  type OverrideMatcher,
  type OverrideOp,
  type RequestOverrideRule,
  type ToolLossPolicy,
} from '@/lib/contracts.gen'

export {
  KNOWN_CLIENT_TYPES,
  OVERRIDE_MATCHERS,
  OVERRIDE_OPS,
  TOOL_LOSS_POLICIES,
  type AccountControl,
  type ChannelExtensions,
  type ChannelSettings,
  type ChannelSettingsPatch,
  type ClientProfile,
  type CodexClientGate,
  type KnownClientType,
  type LocalPeriod,
  type LowBalanceRule,
  type OverrideCondition,
  type OverrideMatcher,
  type OverrideOp,
  type RequestOverrideRule,
  type ToolLossPolicy,
}

/// 渠道协议：决定请求如何被转换后送往上游（见 §4.4 四象限）。
/// `openai` = 官方 OpenAI（/v1/responses 缺省直转）；`openai_compat` = 一切 OpenAI 兼容上游
/// （只保证 chat，Responses 缺省降级）；`azure` = Azure OpenAI（部署 URL + api-key 头 +
/// api-version，模型映射的值即部署名）；`bedrock` = Amazon Bedrock（InvokeModel，Anthropic 方言，
/// SigV4 或 Bedrock API key）；`vertex` = Google Vertex AI（服务账号 OAuth，Claude / Gemini）
/// ——与后端 docs/database.md channels.provider 枚举一致。
export const PROVIDERS = [
  'openai',
  'openai_compat',
  'azure',
  'anthropic',
  'gemini',
  'bedrock',
  'vertex',
  'anthropic_max',
  'codex',
  'custom_pass',
] as const
export type Provider = (typeof PROVIDERS)[number]

export interface ProviderDescriptorHints {
  auth_mode?: 'static_key' | 'oauth' | 'cloud_identity' | 'pass_through'
  native_responses?: { mode: 'unsupported' | 'optional' | 'required'; default: boolean }
  extensions?: string[]
  needs_version_segment?: boolean
  supports_balance?: boolean
  api_base_placeholder?: string
}

/// 只服务 chat 族入口、且 api_base 必填的云厂商托管上游（IMPLEMENTATION §11.35）。
/// 优先使用后端 `/admin/channels/providers` 注册表元数据，目录尚未到达时回退本地默认值。
export function isCloudManaged(provider: string, descriptor?: ProviderDescriptorHints): boolean {
  if (descriptor?.auth_mode !== undefined) {
    return descriptor.auth_mode === 'cloud_identity'
  }
  return provider === 'bedrock' || provider === 'vertex'
}

/// 是否为 OAuth 订阅型协议（如 anthropic_max / codex）：优先使用后端注册表 `auth_mode === 'oauth'`。
export function isOAuthProvider(provider: string, descriptor?: ProviderDescriptorHints): boolean {
  if (descriptor?.auth_mode !== undefined) {
    return descriptor.auth_mode === 'oauth'
  }
  return provider === 'anthropic_max' || provider === 'codex'
}

/// 是否为静态 API Key 协议（可配置声明式高级路由等能力）。
export function isStaticKeyProvider(provider: string, descriptor?: ProviderDescriptorHints): boolean {
  if (descriptor?.auth_mode !== undefined) {
    return descriptor.auth_mode === 'static_key'
  }
  return provider === 'openai' || provider === 'openai_compat' || provider === 'anthropic' || provider === 'gemini' || provider === 'azure'
}

/// 是否支持指定渠道请求扩展（如 `claude_code` / `codex_client`）。
export function supportsExtension(
  provider: string,
  extension: 'claude_code' | 'codex_client',
  descriptor?: ProviderDescriptorHints,
): boolean {
  if (descriptor?.extensions !== undefined) {
    return descriptor.extensions.includes(extension)
  }
  if (extension === 'claude_code') return provider === 'anthropic' || provider === 'anthropic_max'
  return provider === 'codex'
}

/// 说 OpenAI 方言、因而有 Responses 直转/降级之选的协议（`native_responses.mode === 'optional'`）。
export function speaksOpenAi(provider: string, descriptor?: ProviderDescriptorHints): boolean {
  if (descriptor?.native_responses !== undefined) {
    return descriptor.native_responses.mode === 'optional'
  }
  return provider === 'openai' || provider === 'openai_compat'
}

/// 各协议 api_base 输入框的占位示例。优先取后端 `/admin/channels/providers` 下发的占位示例，
/// 目录到达之前按协议给本地兜底示例。
export function apiBasePlaceholder(provider: string, descriptor?: ProviderDescriptorHints): string {
  if (descriptor?.api_base_placeholder) {
    return descriptor.api_base_placeholder
  }
  switch (provider) {
    case 'azure':
      return 'https://{resource}.openai.azure.com'
    case 'anthropic':
      return 'https://api.anthropic.com/v1'
    case 'gemini':
      return 'https://generativelanguage.googleapis.com/v1beta'
    case 'bedrock':
      return 'https://bedrock-runtime.us-east-1.amazonaws.com'
    case 'vertex':
      return 'https://us-central1-aiplatform.googleapis.com/v1/projects/{project}/locations/us-central1'
    case 'anthropic_max':
      return 'https://api.anthropic.com/v1'
    case 'codex':
      return 'https://chatgpt.com/backend-api/codex'
    case 'custom_pass':
      return 'https://upstream.example.com'
    default:
      return 'https://api.openai.com/v1'
  }
}

/// 地址必须带版本段的协议：优先以后端注册表 `needs_version_segment` 为准。
export function needsVersionSegment(
  provider: string,
  apiBase: string,
  descriptor?: ProviderDescriptorHints,
): boolean {
  const requires = descriptor?.needs_version_segment ?? (provider === 'anthropic' || provider === 'gemini')
  if (!requires) return false
  try {
    const url = new URL(apiBase.trim())
    return (url.protocol === 'http:' || url.protocol === 'https:') && (url.pathname === '' || url.pathname === '/')
  } catch {
    return false
  }
}

/// `responses_native` 未显式配置时的生效缺省（与后端 `responses_native_for` 一致）。
export function defaultResponsesNative(provider: string, descriptor?: ProviderDescriptorHints): boolean {
  if (descriptor?.native_responses !== undefined) {
    return descriptor.native_responses.default
  }
  return provider === 'openai'
}

/// 列表的状态筛选；不带 = 全部。地址里写词而不写数字：数字形的字符串会被路由器序列化成
/// 带引号的 `status=%222%22`；发给接口时再换成 channels.status 的值（1 启用 / 2 停用）。
export const CHANNEL_STATUS_FILTERS = ['enabled', 'disabled'] as const
export type ChannelStatusFilter = (typeof CHANNEL_STATUS_FILTERS)[number]
export const CHANNEL_STATUS_VALUE: Record<ChannelStatusFilter, string> = { enabled: '1', disabled: '2' }

export const CHANNEL_ISSUE_FILTERS = ['no_key', 'auto_disabled'] as const
export type ChannelIssueFilter = (typeof CHANNEL_ISSUE_FILTERS)[number]

export const CHANNEL_TABS = ['list', 'create'] as const
export type ChannelTab = (typeof CHANNEL_TABS)[number]

export const CHANNEL_VIEWS = ['list', 'cards'] as const
export type ChannelViewMode = (typeof CHANNEL_VIEWS)[number]

/// `/admin/channels` 的 search params：页签、视图、分页和过滤条件。
export interface ChannelsSearch {
  tab?: ChannelTab
  view?: ChannelViewMode
  page?: number
  limit?: number
  /// 关键词（名称 / 地址）。
  q?: string
  provider?: Provider
  status?: ChannelStatusFilter
  issue?: ChannelIssueFilter
}


export interface ChannelKeyRow {
  id: number
  status: number
  failed_count: number
  cooldown_until: string | null
  last_error: string | null
  weight: number
  max_concurrency: number | null
  /// 0 = 静态 key，1 = OAuth 订阅凭证（§11.38）。
  credential_kind: number
  /// 固定分配组分给这把 key（账号）的代理；null = 未分配 / 不是固定分配。
  egress_proxy_id?: number | null
  /// OAuth 凭证的 access token 到期（unix 秒）；静态 key 无此字段。
  credential_expires_at?: number
  /// False means access-token-only: no automatic or manual refresh authority.
  oauth_refreshable?: boolean
  /// 订阅账号邮箱（换码时记录），仅展示
  account_label?: string
  /// 订阅档位（额度探测时顺带查，每天一次）。Claude：pro / max_5x / max_20x / max / team / enterprise；
  /// Codex：上游 plan_type 原值（plus / pro / prolite / team / business …）
  account_plan?: string
  oauth_refresh?: {
    last_attempt_at: number | null
    last_success_at: number | null
    consecutive_failures: number
    next_retry_at: number | null
    error_code: string | null
  }
}



export function channelSettingsForSave(settings: ChannelSettings): ChannelSettings {
  const { allowed_clients, ...rest } = settings
  const cleanedClients = Array.isArray(allowed_clients)
    ? [...new Set(allowed_clients.map((v) => v.trim()).filter(Boolean))]
    : []
  const base: ChannelSettings = cleanedClients.length > 0
    ? { ...rest, allowed_clients: cleanedClients }
    : rest
  if (!base.account_control) return base
  const { usage: _retired, ...account_control } = base.account_control
  return { ...base, account_control }
}



/// 最近一次测活（Redis 30 天 TTL；没测过/已过期为 null）。
export interface ChannelProbe {
  ok: boolean
  latency_ms: number
  http_status?: number
  error_code?: string
  at: string
}

/// 最近一次上游余额查询（Redis 30 天 TTL；没查过 / 已过期为 null，IMPLEMENTATION §11.33）。
/// 金额是 `currency` 的 micro 整数，不是站内 USD 账。
export interface ChannelBalance {
  probe: string
  currency: string
  balance_micro: number
  total_micro: number | null
  used_micro: number | null
  at: string
}

/// 哪些协议有可查的余额接口（与后端注册表 `supports_balance` 一致）：
/// 优先使用 `/admin/channels/providers` 元数据，目录尚未到达时回退本地默认值。
export function balanceSupported(provider: string, descriptor?: ProviderDescriptorHints): boolean {
  if (descriptor?.supports_balance !== undefined) {
    return descriptor.supports_balance
  }
  return provider === 'openai' || provider === 'openai_compat'
}

export interface ChannelRow {
  id: number
  can_write?: boolean
  name: string
  provider: string
  api_base: string | null
  status: number
  priority: number
  /// 是否在管理端列表置顶（不影响路由调度优先级）。
  pinned?: boolean
  pinned_at?: string | null
  models: string[]
  model_mapping?: Record<string, string>
  /// 计费按上游报的用量；关着时输入 / 输出各取本地估算与上游值的较大者。订阅号缺省打开。
  trust_upstream_usage?: boolean
  keys: ChannelKeyRow[]
  settings: Partial<ChannelSettings> | null
  /// 所属池代码；空数组 = 孤儿（不在任何池，对谁都不可达）。
  pools: string[]
  /// 池成员关系明细（含成员级 priority / weight 覆盖）。
  pool_members: PoolMember[]
  /// 相对成本系数（千分比；1000 = 官方标价）。毛利核算与调度加权共用。
  cost_milli: number
  /// 出口绑定（§11.41）：继承全局默认 / 直连 / 单个代理 / 代理组。
  egress?: EgressBinding
  last_test: ChannelProbe | null
  last_balance: ChannelBalance | null
}



export function readSettings(raw: Partial<ChannelSettings> | null): ChannelSettings {
  // settings.proxy_url 已退役（§11.41 出口绑定）：残留值不能被抽屉整体回写（后端会 400）
  const { proxy_url: _retired, ...opaque } = (raw ?? {}) as Partial<ChannelSettings> & { proxy_url?: unknown }
  return {
    // Preserve opaque provider/extension settings when editing unrelated form fields.
    ...opaque,
    thinking_to_content: raw?.thinking_to_content ?? false,
    bill_by_response_model: raw?.bill_by_response_model ?? false,
    strip_request_fields: raw?.strip_request_fields ?? [],
    ...(Array.isArray(raw?.allowed_clients) && raw.allowed_clients.length > 0
      ? { allowed_clients: raw.allowed_clients.filter((v): v is string => typeof v === 'string' && v.trim() !== '') }
      : {}),
    // 不在这里补缺省：未配置就保持 undefined，保存回去仍是"跟随协议缺省"，
    // 站长改协议时不会被一个早先写死的布尔值绊住
    ...(typeof raw?.responses_native === 'boolean' ? { responses_native: raw.responses_native } : {}),
    ...(raw?.tool_loss_policy && TOOL_LOSS_POLICIES.includes(raw.tool_loss_policy) ? { tool_loss_policy: raw.tool_loss_policy } : {}),
    ...(typeof raw?.api_version === 'string' && raw.api_version !== ''
      ? { api_version: raw.api_version }
      : {}),
    ...(typeof raw?.aws_region === 'string' && raw.aws_region !== ''
      ? { aws_region: raw.aws_region }
      : {}),
    ...(raw?.extra_headers && typeof raw.extra_headers === 'object' && !Array.isArray(raw.extra_headers)
      ? { extra_headers: raw.extra_headers }
      : {}),
    ...(raw?.inject_request_fields &&
    typeof raw.inject_request_fields === 'object' &&
    !Array.isArray(raw.inject_request_fields)
      ? { inject_request_fields: raw.inject_request_fields }
      : {}),
    ...(Array.isArray(raw?.request_overrides) && raw.request_overrides.length > 0
      ? { request_overrides: raw.request_overrides }
      : {}),
    ...(raw?.status_code_mapping &&
    typeof raw.status_code_mapping === 'object' &&
    !Array.isArray(raw.status_code_mapping) &&
    Object.keys(raw.status_code_mapping).length > 0
      ? { status_code_mapping: raw.status_code_mapping }
      : {}),
    ...(Array.isArray(raw?.advanced_routes) && raw.advanced_routes.length > 0
      ? { advanced_routes: raw.advanced_routes }
      : {}),
  }
}

/// 供应商控制台地址（new-api #7146"渠道里加供应商网站跳转"）：查余额 / 看状态页时
/// 直达。已知供应商给控制台用量页；OpenAI 兼容与自定义透传取 api_base 的站点根——
/// 多数兼容站的控制台就在同一域名下；解析不出合法 URL 时不显示链接。
export function providerConsoleUrl(provider: string, apiBase: string | null): string | null {
  switch (provider) {
    case 'openai':
      return 'https://platform.openai.com/usage'
    case 'anthropic':
      return 'https://console.anthropic.com/settings/usage'
    case 'gemini':
      return 'https://aistudio.google.com/'
    case 'azure':
      // 资源端点是数据面地址，控制台在 Azure Portal / AI Foundry；部署管理走后者
      return 'https://ai.azure.com/'
    case 'bedrock':
      return 'https://console.aws.amazon.com/bedrock/'
    case 'vertex':
      return 'https://console.cloud.google.com/vertex-ai'
    case 'anthropic_max':
      return 'https://claude.ai/settings/usage'
    case 'codex':
      return 'https://chatgpt.com/'
    default: {
      if (apiBase === null) return null
      try {
        const u = new URL(apiBase)
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null
      } catch {
        return null
      }
    }
  }
}

/// 相对成本：千分比整数 ↔ 表单里的倍数字符串（"0.5" ↔ 500）。
export function costMilliToRatio(milli: number): string {
  return (milli / 1000).toString()
}

const invalidCost = { milli: null, error: 'admin:channelQuickCostInvalid' } as const

export function parseChannelCost(text: string) {
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text.trim())
  if (!match || (!match[1] && !match[2])) return invalidCost
  const whole = Number(match[1])
  const fraction = match[2] ?? ''
  if (whole > 100 || (whole === 100 && /[1-9]/.test(fraction))) return invalidCost
  if (fraction.length > 3) return { milli: null, error: 'admin:channelCostPrecision' } as const
  return { milli: whole * 1000 + Number(fraction.padEnd(3, '0')), error: undefined }
}

export function ratioToCostMilli(text: string): number | null {
  return parseChannelCost(text).milli
}
