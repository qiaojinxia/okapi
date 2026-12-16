import { ALL_AGENT_TOOL_GROUPS, type AgentToolGroupId } from './agent-tools'
import type { PlaygroundMode } from './agent-sessions'

export type AgentExecutionPolicy = 'auto' | 'approve'

/// 试用台的模型 / 系统提示词 / 采样参数 / Agent 运行配置记在本机（按用户隔离）：
/// 刷新或离开再回来还是上次那套。存的是输入框里的原文，校验仍在页面里做——存储里的值不可信。
export interface Settings {
  model: string
  system: string
  temperature: string
  topP: string
  maxTokens: string
  /// 选用的密钥 id（字符串）；'' = 用登录会话本身。
  keyId: string
  reasoningEffort: string
  thinkingBudget: string
  /// 工具定义原文（JSON 文本，可空）。
  tools: string
  /// 对话模式：'chat' 极简纯对话（默认，保证旧接口契约零变化）；'agent' 开启 ReAct 工具闭环与工作区。
  mode: PlaygroundMode
  /// Agent 内置工具执行策略：'auto' 自动循环执行；'approve' 执行前人工确认。
  agentPolicy: AgentExecutionPolicy
  /// Agent 单轮最多连续自主执行步数。
  agentMaxSteps: number
  /// 启用的内置 Agent 工具组。
  enabledToolGroups: AgentToolGroupId[]
  /// 是否在 Agent 模式下挂载当前账号有权调用的 Okapi 系统 MCP 工具。
  mcpEnabled: boolean
  /// Agent 生图 / 改图工具的默认图片模型（空 = 自动取目录中首个可用图片模型，或由模型自行指定）。
  defaultImageModel: string
  /// Auto 模式下调用计费图片 API 前是否强制暂停等待人工点击确认（默认 true，防模型误触高额出图）。
  confirmImageCalls: boolean
}

const key = (userId: number) => `okapi.playground.settings.${userId}`
// keyId / mode 等为后加字段：旧存档里没有时按安全默认值回填
const FIELDS: Array<keyof Settings> = ['model', 'system', 'temperature', 'topP', 'maxTokens']
const VALID_GROUPS = new Set<string>(ALL_AGENT_TOOL_GROUPS)

export function readSettings(userId: number | undefined): Settings | null {
  if (userId === undefined) return null
  try {
    const raw = JSON.parse(localStorage.getItem(key(userId)) ?? 'null') as Record<string, unknown> | null
    if (raw === null || typeof raw !== 'object' || FIELDS.some((f) => typeof raw[f] !== 'string')) return null
    const hasImageSetting = typeof raw.confirmImageCalls === 'boolean'
    const rawGroups = Array.isArray(raw.enabledToolGroups)
      ? raw.enabledToolGroups.filter((g): g is AgentToolGroupId => typeof g === 'string' && VALID_GROUPS.has(g))
      : [...ALL_AGENT_TOOL_GROUPS]
    // 兼容已有用户旧存档：首次升级到带 image 工具组的版本时自动启用 image 工具组
    if (!hasImageSetting && Array.isArray(raw.enabledToolGroups) && !rawGroups.includes('image')) {
      rawGroups.push('image')
    }
    const rawSteps = typeof raw.agentMaxSteps === 'number' && Number.isInteger(raw.agentMaxSteps)
      ? Math.min(Math.max(raw.agentMaxSteps, 1), 16)
      : 8
    return {
      ...(raw as unknown as Settings),
      keyId: typeof raw.keyId === 'string' ? raw.keyId : '',
      reasoningEffort: typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort : '',
      thinkingBudget: typeof raw.thinkingBudget === 'string' ? raw.thinkingBudget : '',
      tools: typeof raw.tools === 'string' ? raw.tools : '',
      mode: raw.mode === 'agent' ? 'agent' : 'chat',
      agentPolicy: raw.agentPolicy === 'approve' ? 'approve' : 'auto',
      agentMaxSteps: rawSteps,
      enabledToolGroups: rawGroups,
      mcpEnabled: typeof raw.mcpEnabled === 'boolean' ? raw.mcpEnabled : true,
      defaultImageModel: typeof raw.defaultImageModel === 'string' ? raw.defaultImageModel : '',
      confirmImageCalls: typeof raw.confirmImageCalls === 'boolean' ? raw.confirmImageCalls : true,
    }
  } catch {
    return null
  }
}

export function writeSettings(userId: number, settings: Settings): void {
  try {
    localStorage.setItem(key(userId), JSON.stringify(settings))
  } catch {
    // 存储不可用：只是不记住
  }
}
