import {
  createWorkspaceImageFromFile,
  executeImageTool,
  isImageToolName,
  isImageUploadFile,
} from './agent-images'
import { callMcpTool, type McpToolSpec } from './agent-mcp'
import type { PlaygroundMode } from './agent-sessions'
import {
  buildAgentSystemPrompt,
  buildAgentWireTools,
  executeBuiltinTool,
  isBuiltinToolName,
  normalizeWorkspacePath,
  type AgentPlanStep,
  type AgentToolGroupId,
  type BuiltinToolExecResult,
  type WorkspaceFile,
} from './agent-tools'
import type { SessionTelemetry } from './AgentWorkspacePanel'
import { estimateCost } from './cost'
import type { KeyChoice } from './keys'
import type { ParameterProfile } from './parameters'
import type { AgentExecutionPolicy } from './settings'
import type { ToolsParse } from './tools'
import type { SendOptions, ToolCall, Turn } from './use-chat-stream'
import type { PricingModel } from '@/features/public-pricing/types'

export const MAX_ATTACH_BYTES = 200_000

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}

export function collectSessionAssetIds(
  sessionFiles: Record<string, WorkspaceFile>,
  sessionTurns: Turn[],
): string[] {
  const ids = new Set<string>()
  for (const f of Object.values(sessionFiles)) {
    if (f.imageAssetId) ids.add(f.imageAssetId)
  }
  for (const turn of sessionTurns) {
    for (const call of turn.toolCalls ?? []) {
      for (const img of call.images ?? []) {
        if (img.assetId) ids.add(img.assetId)
      }
    }
  }
  return [...ids]
}

export function computeSessionTelemetry(
  turns: Turn[],
  catalog: PricingModel[],
  defaultGroup: string,
  factorOf: (code: string) => number | null,
): SessionTelemetry {
  let steps = 0
  let toolCallsOk = 0
  let toolCallsErr = 0
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  let costSum = 0
  let hasCost = false
  for (const turn of turns) {
    if (turn.role !== 'assistant' || turn.error !== undefined) continue
    steps++
    for (const call of turn.toolCalls ?? []) {
      if (call.status === 'error') toolCallsErr++
      else if (call.result !== undefined) toolCallsOk++
    }
    if (turn.usage) {
      promptTokens += turn.usage.prompt_tokens
      completionTokens += turn.usage.completion_tokens
      cachedTokens += turn.usage.cached_tokens
      const c = estimateCost(
        catalog.find((m) => m.model === turn.requested),
        factorOf(turn.group ?? defaultGroup),
        turn.usage,
      )
      if (c !== null) {
        costSum += c
        hasCost = true
      }
    }
  }
  return {
    steps,
    toolCallsOk,
    toolCallsErr,
    promptTokens,
    completionTokens,
    cachedTokens,
    totalCostMicro: hasCost ? costSum : null,
  }
}

export type AttachFileError = {
  kind: 'image_too_large' | 'image_unsupported' | 'invalid_path' | 'file_too_large'
  name: string
}

export async function readAttachedFiles(
  list: FileList,
  currentFiles: Record<string, WorkspaceFile>,
): Promise<{
  next: Record<string, WorkspaceFile>
  added: number
  lastPath: string | null
  errors: AttachFileError[]
}> {
  let added = 0
  let lastPath: string | null = null
  const next = { ...currentFiles }
  const errors: AttachFileError[] = []
  for (const file of Array.from(list)) {
    if (isImageUploadFile(file)) {
      const created = createWorkspaceImageFromFile(file)
      if ('error' in created) {
        if (created.error === 'too_large') errors.push({ kind: 'image_too_large', name: file.name })
        else if (created.error === 'unsupported') errors.push({ kind: 'image_unsupported', name: file.name })
        else errors.push({ kind: 'invalid_path', name: file.name })
        continue
      }
      next[created.file.path] = created.file
      lastPath = created.file.path
      added++
      continue
    }
    if (file.size > MAX_ATTACH_BYTES) {
      errors.push({ kind: 'file_too_large', name: file.name })
      continue
    }
    const norm = normalizeWorkspacePath(file.name)
    if (!norm) continue
    next[norm] = { path: norm, content: await file.text(), updatedAt: Date.now(), kind: 'text' }
    lastPath = norm
    added++
  }
  return { next, added, lastPath, errors }
}

export interface AgentBatchContext {
  files: Record<string, WorkspaceFile>
  plan: AgentPlanStep[]
  catalog: PricingModel[]
  availableModels: string[]
  effectiveGroup: string
  factor: number | null
  enabledToolGroups: AgentToolGroupId[]
  selectedKeyId: number | null
  defaultImageModel: string
  imageModels: string[]
  mcpToolMap: Map<string, McpToolSpec>
}

export interface AgentBatchOutcome {
  results: Record<string, BuiltinToolExecResult>
  workingFiles: Record<string, WorkspaceFile>
  filesChanged: boolean
  workingPlan: AgentPlanStep[]
  planChanged: boolean
  latestArtifact: string | null
}

/// 执行一批 Agent 工具（本地 CSP 安全沙箱工具 + 图像工具 + 已授权的 Okapi 系统 MCP 工具）。
export async function runAgentToolBatch(
  calls: ToolCall[],
  ctx: AgentBatchContext,
  signal: AbortSignal,
): Promise<AgentBatchOutcome> {
  let workingFiles = ctx.files
  let workingPlan = ctx.plan
  let filesChanged = false
  let planChanged = false
  let latestArtifact: string | null = null
  const results: Record<string, BuiltinToolExecResult> = {}

  for (const call of calls) {
    if (signal.aborted) break
    const localRes = executeBuiltinTool(call.name, call.arguments, {
      files: workingFiles,
      plan: workingPlan,
      catalog: ctx.catalog,
      availableModels: ctx.availableModels,
      effectiveGroup: ctx.effectiveGroup,
      factor: ctx.factor,
    })
    if (localRes) {
      results[call.id] = localRes
      if (localRes.nextFiles) {
        workingFiles = localRes.nextFiles
        filesChanged = true
      }
      if (localRes.nextPlan) {
        workingPlan = localRes.nextPlan
        planChanged = true
      }
      if (localRes.artifactPath) {
        latestArtifact = localRes.artifactPath
      }
      continue
    }
    if (isImageToolName(call.name) && ctx.enabledToolGroups.includes('image')) {
      const imgRes = await executeImageTool(
        call.name,
        call.arguments,
        {
          files: workingFiles,
          selectedKeyId: ctx.selectedKeyId,
          defaultImageModel: ctx.defaultImageModel,
          imageModels: ctx.imageModels,
        },
        signal,
      )
      results[call.id] = imgRes
      if (imgRes.nextFiles) {
        workingFiles = imgRes.nextFiles
        filesChanged = true
      }
      if (imgRes.artifactPath) {
        latestArtifact = imgRes.artifactPath
      }
      continue
    }
    if (ctx.mcpToolMap.has(call.name)) {
      results[call.id] = await callMcpTool(call.name, call.arguments, signal)
    }
  }

  return { results, workingFiles, filesChanged, workingPlan, planChanged, latestArtifact }
}

export interface BuildSendOptionsParams {
  mode: PlaygroundMode
  modelValue: string
  system: string
  tempNum: number | null
  topPNum: number | null
  maxNum: number | null
  effortValue: string
  budgetNum: number | null
  profile: ParameterProfile
  toolsParsed: ToolsParse
  selectedKey: KeyChoice | null
  keyName: string | null
  effectiveGroup: string
  agentPolicy: AgentExecutionPolicy
  agentMaxSteps: number
  enabledToolGroups: AgentToolGroupId[]
  activeMcpTools: McpToolSpec[]
  mcpToolMap: Map<string, McpToolSpec>
  defaultImageModel: string
  imageModels: string[]
  confirmImageCalls: boolean
  getFiles: () => Record<string, WorkspaceFile>
  executeBatch: (calls: ToolCall[], signal: AbortSignal) => Promise<Record<string, BuiltinToolExecResult>>
}

export function buildSendOptions(p: BuildSendOptionsParams): SendOptions {
  const isAgent = p.mode === 'agent'
  const mergedTools = isAgent
    ? buildAgentWireTools(p.enabledToolGroups, p.toolsParsed.tools, p.activeMcpTools)
    : p.toolsParsed.tools
  return {
    model: p.modelValue,
    system: p.system,
    temperature: p.tempNum,
    top_p: p.topPNum,
    max_tokens: p.maxNum,
    reasoning_effort: p.effortValue || null,
    thinking_budget: p.budgetNum,
    preserve_reasoning: p.profile.preserve_reasoning,
    tools: mergedTools && mergedTools.length > 0 ? mergedTools : null,
    keyId: p.selectedKey?.id ?? null,
    keyName: p.selectedKey ? p.keyName : null,
    group: p.effectiveGroup,
    ...(isAgent
      ? {
          agent: {
            enabled: true,
            policy: p.agentPolicy,
            maxSteps: p.agentMaxSteps,
            classifyTool: (name: string) => {
              if (isBuiltinToolName(name)) return { builtin: true, source: 'local', isWrite: false }
              if (isImageToolName(name) && p.enabledToolGroups.includes('image')) {
                return {
                  builtin: true,
                  source: 'image',
                  isWrite: false,
                  isPaid: true,
                  requiresApproval: p.confirmImageCalls,
                }
              }
              const mcp = p.mcpToolMap.get(name)
              if (mcp) return { builtin: true, source: 'mcp', isWrite: !mcp.readOnly }
              return { builtin: false }
            },
            executeBatch: p.executeBatch,
            buildSystem: () =>
              buildAgentSystemPrompt(p.system, p.getFiles(), p.enabledToolGroups, p.activeMcpTools, {
                enabled: p.enabledToolGroups.includes('image'),
                defaultModel: p.defaultImageModel.trim(),
                models: p.imageModels,
                confirmBeforeRun: p.confirmImageCalls || p.agentPolicy === 'approve',
              }),
          },
        }
      : {}),
  }
}
