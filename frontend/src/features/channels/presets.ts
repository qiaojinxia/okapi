import type { AdvancedRoute } from '@/lib/contracts.gen'
import type { ChannelSettings, Provider, RequestOverrideRule } from './types'

export type VendorPresetCategory = 'cn' | 'global' | 'self_hosted' | 'bridge'

export interface ChannelVendorPreset {
  id: string
  category: VendorPresetCategory
  defaultName: string
  labelKey: string
  descKey: string
  provider: Provider
  api_base: string
  models: string[]
  settingsPatch?: Partial<ChannelSettings>
}

export interface AdvancedRoutePreset {
  id: string
  labelKey: string
  descKey: string
  route: AdvancedRoute
}

export type OverridePresetCategory = 'compat' | 'headers' | 'guard'

export interface RequestOverridePreset {
  id: string
  category: OverridePresetCategory
  labelKey: string
  descKey: string
  rules: RequestOverrideRule[]
}

/// 高频上游厂商 / 兼容渠道一键预设：
/// 内核保持 10 个标准协议底座，通过预设直接预填协议、地址、常用模型及必要的扩展头 / 声明式路由，
/// 选中后仍可在下方自由修改任何字段。
export const CHANNEL_VENDOR_PRESETS: readonly ChannelVendorPreset[] = [
  {
    id: 'deepseek',
    category: 'cn',
    defaultName: 'DeepSeek',
    labelKey: 'admin:vendorPreset_deepseek',
    descKey: 'admin:vendorPresetDesc_deepseek',
    provider: 'openai_compat',
    api_base: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'openrouter',
    category: 'global',
    defaultName: 'OpenRouter',
    labelKey: 'admin:vendorPreset_openrouter',
    descKey: 'admin:vendorPresetDesc_openrouter',
    provider: 'openai_compat',
    api_base: 'https://openrouter.ai/api/v1',
    models: ['openai/gpt-4o', 'anthropic/claude-sonnet-4', 'deepseek/deepseek-r1'],
    settingsPatch: {
      extra_headers: {
        'HTTP-Referer': 'https://okapi.local',
        'X-Title': 'Okapi',
      },
    },
  },
  {
    id: 'volcengine',
    category: 'cn',
    defaultName: 'Volcengine Ark',
    labelKey: 'admin:vendorPreset_volcengine',
    descKey: 'admin:vendorPresetDesc_volcengine',
    provider: 'openai_compat',
    api_base: 'https://ark.cn-beijing.volces.com/api/v3',
    models: ['deepseek-v3-250324', 'deepseek-r1-250120', 'doubao-1-5-pro-32k-250115'],
  },
  {
    id: 'bailian',
    category: 'cn',
    defaultName: 'Alibaba Bailian',
    labelKey: 'admin:vendorPreset_bailian',
    descKey: 'admin:vendorPresetDesc_bailian',
    provider: 'openai_compat',
    api_base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-max', 'qwen-plus', 'qwq-32b'],
  },
  {
    id: 'siliconflow',
    category: 'cn',
    defaultName: 'SiliconFlow',
    labelKey: 'admin:vendorPreset_siliconflow',
    descKey: 'admin:vendorPresetDesc_siliconflow',
    provider: 'openai_compat',
    api_base: 'https://api.siliconflow.cn/v1',
    models: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct'],
  },
  {
    id: 'zhipu',
    category: 'cn',
    defaultName: 'Zhipu GLM',
    labelKey: 'admin:vendorPreset_zhipu',
    descKey: 'admin:vendorPresetDesc_zhipu',
    provider: 'openai_compat',
    api_base: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4-plus', 'glm-4-air'],
  },
  {
    id: 'moonshot',
    category: 'cn',
    defaultName: 'Moonshot Kimi',
    labelKey: 'admin:vendorPreset_moonshot',
    descKey: 'admin:vendorPresetDesc_moonshot',
    provider: 'openai_compat',
    api_base: 'https://api.moonshot.cn/v1',
    models: ['kimi-k2-0711-preview', 'moonshot-v1-32k'],
  },
  {
    id: 'groq',
    category: 'global',
    defaultName: 'Groq',
    labelKey: 'admin:vendorPreset_groq',
    descKey: 'admin:vendorPresetDesc_groq',
    provider: 'openai_compat',
    api_base: 'https://api.groq.com/openai/v1',
    models: ['llama-3.3-70b-versatile', 'deepseek-r1-distill-llama-70b'],
  },
  {
    id: 'xai',
    category: 'global',
    defaultName: 'xAI Grok',
    labelKey: 'admin:vendorPreset_xai',
    descKey: 'admin:vendorPresetDesc_xai',
    provider: 'openai_compat',
    api_base: 'https://api.x.ai/v1',
    models: ['grok-3', 'grok-3-mini'],
  },
  {
    id: 'ollama',
    category: 'self_hosted',
    defaultName: 'Ollama Local',
    labelKey: 'admin:vendorPreset_ollama',
    descKey: 'admin:vendorPresetDesc_ollama',
    provider: 'openai_compat',
    api_base: 'http://127.0.0.1:11434/v1',
    models: ['llama3.2', 'qwen2.5:14b'],
  },
  {
    id: 'vllm',
    category: 'self_hosted',
    defaultName: 'vLLM / SGLang',
    labelKey: 'admin:vendorPreset_vllm',
    descKey: 'admin:vendorPresetDesc_vllm',
    provider: 'openai_compat',
    api_base: 'http://127.0.0.1:8000/v1',
    models: ['Qwen/Qwen2.5-72B-Instruct'],
  },
  {
    id: 'claude_to_openai_bridge',
    category: 'bridge',
    defaultName: 'Claude → OpenAI Bridge',
    labelKey: 'admin:vendorPreset_claude_to_openai_bridge',
    descKey: 'admin:vendorPresetDesc_claude_to_openai_bridge',
    provider: 'openai_compat',
    api_base: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    settingsPatch: {
      advanced_routes: [
        {
          incoming_path: '/v1/messages',
          upstream_path: '/chat/completions',
          converter: 'anthropic_to_openai',
        },
      ],
    },
  },
]

/// 声明式路由映射高频模板（`settings.advanced_routes`）。
export const ADVANCED_ROUTE_PRESETS: readonly AdvancedRoutePreset[] = [
  {
    id: 'openai_to_anthropic',
    labelKey: 'admin:routePreset_openai_to_anthropic',
    descKey: 'admin:routePresetDesc_openai_to_anthropic',
    route: {
      incoming_path: '/v1/chat/completions',
      upstream_path: '/v1/messages',
      converter: 'openai_to_anthropic',
      auth: { header: 'x-api-key', prefix: '' },
    },
  },
  {
    id: 'anthropic_to_openai',
    labelKey: 'admin:routePreset_anthropic_to_openai',
    descKey: 'admin:routePresetDesc_anthropic_to_openai',
    route: {
      incoming_path: '/v1/messages',
      upstream_path: '/chat/completions',
      converter: 'anthropic_to_openai',
    },
  },
  {
    id: 'responses_to_chat',
    labelKey: 'admin:routePreset_responses_to_chat',
    descKey: 'admin:routePresetDesc_responses_to_chat',
    route: {
      incoming_path: '/v1/responses',
      upstream_path: '/chat/completions',
      converter: 'responses_to_openai',
    },
  },
  {
    id: 'chat_to_responses',
    labelKey: 'admin:routePreset_chat_to_responses',
    descKey: 'admin:routePresetDesc_chat_to_responses',
    route: {
      incoming_path: '/v1/chat/completions',
      upstream_path: '/responses',
      converter: 'openai_to_responses',
    },
  },
  {
    id: 'gemini_stream_split',
    labelKey: 'admin:routePreset_gemini_stream_split',
    descKey: 'admin:routePresetDesc_gemini_stream_split',
    route: {
      incoming_path: '/v1beta/models/{model}:generateContent',
      upstream_path: '/models/{model}:generateContent',
      stream_upstream_path: '/models/{model}:streamGenerateContent?alt=sse',
      converter: 'passthrough',
    },
  },
  {
    id: 'gemini_query_auth',
    labelKey: 'admin:routePreset_gemini_query_auth',
    descKey: 'admin:routePresetDesc_gemini_query_auth',
    route: {
      incoming_path: '/v1beta/models/{model}:generateContent',
      upstream_path: '/models/{model}:generateContent',
      stream_upstream_path: '/models/{model}:streamGenerateContent?alt=sse',
      converter: 'passthrough',
      auth: { query_param: 'key' },
    },
  },
  {
    id: 'custom_versioned_chat',
    labelKey: 'admin:routePreset_custom_versioned_chat',
    descKey: 'admin:routePresetDesc_custom_versioned_chat',
    route: {
      incoming_path: '/v1/chat/completions',
      upstream_path: '/api/v2/chat/completions',
      converter: 'passthrough',
      auth: { header: 'X-API-Key', prefix: '' },
    },
  },
  {
    id: 'verbatim_passthrough',
    labelKey: 'admin:routePreset_verbatim_passthrough',
    descKey: 'admin:routePresetDesc_verbatim_passthrough',
    route: {
      incoming_path: '/v1/chat/completions',
      upstream_path: '/chat/completions',
      converter: 'passthrough',
      pass_through_body: true,
    },
  },
]

/// 条件改写规则高频模板（`settings.request_overrides`）。
export const REQUEST_OVERRIDE_PRESETS: readonly RequestOverridePreset[] = [
  {
    id: 'reasoning_strip_sampling',
    category: 'compat',
    labelKey: 'admin:overridePreset_reasoning_strip_sampling',
    descKey: 'admin:overridePresetDesc_reasoning_strip_sampling',
    rules: [
      {
        name: 'Strip temperature for reasoning models',
        enabled: true,
        conditions: [{ field: 'model', matcher: 'regex', value: '^(o1|o3|o4|gpt-5)' }],
        op: 'delete',
        path: 'temperature',
      },
      {
        name: 'Strip top_p for reasoning models',
        enabled: true,
        conditions: [{ field: 'model', matcher: 'regex', value: '^(o1|o3|o4|gpt-5)' }],
        op: 'delete',
        path: 'top_p',
      },
    ],
  },
  {
    id: 'move_max_tokens',
    category: 'compat',
    labelKey: 'admin:overridePreset_move_max_tokens',
    descKey: 'admin:overridePresetDesc_move_max_tokens',
    rules: [
      {
        name: 'Rename max_tokens to max_completion_tokens',
        enabled: true,
        conditions: [{ field: 'body:max_tokens', matcher: 'exists' }],
        op: 'move',
        from: 'max_tokens',
        path: 'max_completion_tokens',
      },
    ],
  },
  {
    id: 'default_reasoning_effort',
    category: 'compat',
    labelKey: 'admin:overridePreset_default_reasoning_effort',
    descKey: 'admin:overridePresetDesc_default_reasoning_effort',
    rules: [
      {
        name: 'Default reasoning effort',
        enabled: true,
        conditions: [{ field: 'body:reasoning.effort', matcher: 'missing' }],
        op: 'set',
        path: 'reasoning.effort',
        value: 'medium',
      },
    ],
  },
  {
    id: 'disable_qwen_thinking',
    category: 'compat',
    labelKey: 'admin:overridePreset_disable_qwen_thinking',
    descKey: 'admin:overridePresetDesc_disable_qwen_thinking',
    rules: [
      {
        name: 'Disable Qwen thinking by default',
        enabled: true,
        conditions: [{ field: 'body:enable_thinking', matcher: 'missing' }],
        op: 'set',
        path: 'enable_thinking',
        value: false,
      },
    ],
  },
  {
    id: 'strip_penalties',
    category: 'compat',
    labelKey: 'admin:overridePreset_strip_penalties',
    descKey: 'admin:overridePresetDesc_strip_penalties',
    rules: [
      {
        name: 'Strip presence_penalty',
        enabled: true,
        op: 'delete',
        path: 'presence_penalty',
      },
      {
        name: 'Strip frequency_penalty',
        enabled: true,
        op: 'delete',
        path: 'frequency_penalty',
      },
    ],
  },
  {
    id: 'openrouter_headers',
    category: 'headers',
    labelKey: 'admin:overridePreset_openrouter_headers',
    descKey: 'admin:overridePresetDesc_openrouter_headers',
    rules: [
      {
        name: 'OpenRouter HTTP-Referer',
        enabled: true,
        op: 'set_header',
        path: 'HTTP-Referer',
        value: 'https://okapi.local',
      },
      {
        name: 'OpenRouter X-Title',
        enabled: true,
        op: 'set_header',
        path: 'X-Title',
        value: 'Okapi',
      },
    ],
  },
  {
    id: 'conditional_header',
    category: 'headers',
    labelKey: 'admin:overridePreset_conditional_header',
    descKey: 'admin:overridePresetDesc_conditional_header',
    rules: [
      {
        name: 'Conditional route header',
        enabled: true,
        conditions: [{ field: 'ingress', matcher: 'eq', value: 'openai' }],
        op: 'set_header',
        path: 'X-Custom-Route',
        value: 'standard',
      },
    ],
  },
  {
    id: 'cap_temperature',
    category: 'guard',
    labelKey: 'admin:overridePreset_cap_temperature',
    descKey: 'admin:overridePresetDesc_cap_temperature',
    rules: [
      {
        name: 'Cap temperature',
        enabled: true,
        conditions: [
          { field: 'model', matcher: 'prefix', value: 'gpt-5' },
          { field: 'body:temperature', matcher: 'gt', value: 0.7 },
        ],
        op: 'set',
        path: 'temperature',
        value: 0.7,
      },
    ],
  },
  {
    id: 'block_ua',
    category: 'guard',
    labelKey: 'admin:overridePreset_block_ua',
    descKey: 'admin:overridePresetDesc_block_ua',
    rules: [
      {
        name: 'Block unwanted client',
        enabled: true,
        conditions: [{ field: 'user_agent', matcher: 'contains', value: 'LegacyBot' }],
        op: 'return_error',
        status: 403,
        value: 'client_blocked',
      },
    ],
  },
  {
    id: 'require_tenant_header',
    category: 'guard',
    labelKey: 'admin:overridePreset_require_tenant_header',
    descKey: 'admin:overridePresetDesc_require_tenant_header',
    rules: [
      {
        name: 'Require tenant header',
        enabled: true,
        conditions: [{ field: 'header:X-Tenant-Id', matcher: 'missing' }],
        op: 'return_error',
        status: 403,
        value: 'tenant_header_required',
      },
    ],
  },
]
