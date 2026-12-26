import { useCallback, useEffect, useRef, useState } from 'react'
import type { ToolCallImagePreview } from './agent-images'
import type { BuiltinToolExecResult } from './agent-tools'
import { streamChat } from './chat-stream'
import type { ChatParams, ChatUsage, ToolCallDelta } from './chat-stream'
import { toWireMessages } from './messages'
import type { AgentExecutionPolicy } from './settings'
import { getKey, hasStoredSession } from '@/lib/api'

/// 模型发起的一次工具调用。`result` 是执行或回填结果；有值才算"已回填"。
export interface ToolCall {
  id: string
  name: string
  /// 参数 JSON 文本（流式期间是残缺的）。
  arguments: string
  result?: string
  /// 是否由 Agent 运行时（本地内置工具或系统 MCP 工具）承接执行。
  builtin?: boolean
  /// 工具来源：`'local'` 浏览器本地沙箱工具；`'mcp'` Okapi 系统 MCP 控制面工具；`'image'` Okapi 图片数据面 API。
  source?: 'local' | 'mcp' | 'image'
  /// 是否为系统写/变更类工具（任何策略下都强制人工点击批准）。
  isWrite?: boolean
  /// 是否为计费媒体调用（如图片生成/编辑；受 `confirmImageCalls` 与 `agentPolicy` 约束）。
  isPaid?: boolean
  /// 当前策略与权限安全规则下，该调用是否需要等待人工批准后执行。
  requiresApproval?: boolean
  /// 工具执行耗时（毫秒）。
  durationMs?: number
  /// 工具执行状态（running / ok / error）。
  status?: 'running' | 'ok' | 'error'
  /// 若该工具创建/编辑了工作区文件，记录路径供一键跳转查看。
  artifactPath?: string
  /// 图片工具产出的轻量缩略预览列表（实际二进制留在内存 ObjectURL，不落 sessionStorage）。
  images?: ToolCallImagePreview[]
}

/// 对话里的一条（助手条带流式状态与脚注）。
export interface Turn {
  id: number
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  /// 模型在这一轮发起的工具调用（按 `index` 顺序）。
  toolCalls?: ToolCall[]
  /// 请求时填的模型（别名）；`model` 才是上游实际应答的那个，估价按请求的别名查价目。
  requested?: string
  /// 这次请求生效的价目分组（选了密钥时是该密钥的分组），估价按它取倍率。
  group?: string
  /// 选用的密钥名（登录会话为空）：对话里看得出这条是用哪把令牌调的。
  via?: string
  /// 上游实际服务的模型（可能与请求的别名不同）。
  model?: string | null
  usage?: ChatUsage | null
  /// 从发出到第一个字（正文或推理）到达的毫秒数；整条回复收尾的总毫秒数。
  ttftMs?: number
  durationMs?: number
  /// Agent 循环中的步序号（从 1 起，仅 Agent 模式下标注）。
  agentStep?: number
  /// 后端 error_code（i18n 在 errors 命名空间渲染）；有值 = 这条回复失败。
  error?: { code: string; status: number; param?: string; message?: string }
  streaming?: boolean
}

export interface AgentToolClassification {
  builtin: boolean
  source?: 'local' | 'mcp' | 'image'
  isWrite?: boolean
  isPaid?: boolean
  requiresApproval?: boolean
}

export interface AgentLoopConfig {
  enabled: boolean
  policy: AgentExecutionPolicy
  maxSteps: number
  classifyTool: (name: string) => AgentToolClassification
  executeBatch: (calls: ToolCall[], signal: AbortSignal) => Promise<Record<string, BuiltinToolExecResult>>
  /// 每一步发起前动态构造最新 system 提示词（自动包含最新工作区文件清单）。
  buildSystem?: () => string
}

export interface AgentRunState {
  active: boolean
  step: number
  maxSteps: number
  runningTool: string | null
  hitStepLimit: boolean
}

export interface SendOptions {
  model: string
  system: string
  temperature: number | null
  top_p: number | null
  max_tokens: number | null
  reasoning_effort?: string | null
  thinking_budget?: number | null
  preserve_reasoning?: boolean
  /// 工具定义（已校验的 OpenAI `tools` 数组）；空 = 不声明工具。
  tools?: unknown[] | null
  /// 选用的密钥：`keyId` 为空 = 登录会话；`group` 是该次请求生效的价目分组。
  keyId: number | null
  keyName: string | null
  group: string
  /// 可选 Agent 自动循环配置；未传或 `enabled: false` 时与原纯对话完全一致。
  agent?: AgentLoopConfig
}

// 对话按用户存在 sessionStorage：离开试用台去模型广场看价、再回来，不该丢掉聊了一半的内容；
// 关掉标签页即清空（对话里可能有敏感内容，不进 localStorage）。
const MAX_STORED_TURNS = 60
const MAX_STORED_CHARS = 400_000
const storageKey = (userId: number) => `okapi.playground.chat.${userId}`

function isTurn(v: unknown): v is Turn {
  if (typeof v !== 'object' || v === null) return false
  const t = v as Record<string, unknown>
  return typeof t.id === 'number' && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string'
}

export function readTurns(userId: number | undefined): Turn[] {
  if (userId === undefined) return []
  try {
    const raw = JSON.parse(sessionStorage.getItem(storageKey(userId)) ?? '[]') as unknown
    // 上次是在流式途中离开的：残缺的回复保留原样，但不能再显示"生成中"
    return Array.isArray(raw) ? raw.filter(isTurn).map((t) => (t.streaming ? { ...t, streaming: false } : t)) : []
  } catch {
    return []
  }
}

function writeTurns(userId: number, turns: Turn[]): void {
  try {
    const kept = turns.slice(-MAX_STORED_TURNS)
    const text = JSON.stringify(kept)
    if (turns.length === 0 || text.length > MAX_STORED_CHARS) sessionStorage.removeItem(storageKey(userId))
    else sessionStorage.setItem(storageKey(userId), text)
  } catch {
    // 存储不可用（隐私模式 / 配额）：只是不保留，不影响对话本身
  }
}

/// 把一块里的工具调用增量并进已有调用：同一 `index` 按序拼接。
/// `id` / `name` 只在缺失时才采纳（有的上游每块都重发，不能叠加）；参数文本一律追加。
export function mergeToolCalls(current: ToolCall[] | undefined, deltas: ToolCallDelta[]): ToolCall[] | undefined {
  if (deltas.length === 0) return current
  const calls = [...(current ?? [])]
  for (const delta of deltas) {
    while (calls.length <= delta.index) calls.push({ id: '', name: '', arguments: '' })
    const call = calls[delta.index]
    calls[delta.index] = {
      ...call,
      id: call.id || delta.id || '',
      name: call.name || delta.name || '',
      arguments: call.arguments + delta.arguments,
    }
  }
  return calls
}

/// 收尾：丢掉没有名字的空洞，给缺 id 的调用补一个稳定 id（回填结果时按 id 配对，id 必须唯一非空），
/// 并标记工具来源与是否必须人工批准（所有写工具一律强制人工确认，防止提示词注入静默写操作）。
function settleToolCalls(
  calls: ToolCall[] | undefined,
  turnId: number,
  agent?: Pick<AgentLoopConfig, 'enabled' | 'policy' | 'classifyTool'>,
): ToolCall[] | undefined {
  const settled = (calls ?? [])
    .map((call, index): ToolCall => {
      const id = call.id || `call_${turnId}_${index}`
      if (!agent?.enabled) return { ...call, id }
      const info = agent.classifyTool(call.name)
      if (!info.builtin) return { ...call, id }
      const isWrite = info.isWrite === true
      const isPaid = info.isPaid === true
      const requiresApproval = agent.policy === 'approve' || isWrite || info.requiresApproval === true
      return {
        ...call,
        id,
        builtin: true,
        source: info.source,
        isWrite,
        isPaid,
        requiresApproval,
      }
    })
    .filter((call) => call.name !== '')
  return settled.length > 0 ? settled : undefined
}

const IDLE_AGENT: AgentRunState = {
  active: false,
  step: 0,
  maxSteps: 8,
  runningTool: null,
  hitStepLimit: false,
}

/// Playground 对话与 Agent ReAct 循环状态机：
/// 发送 → 流式追加 →〔若开启 Agent 且命中内置工具：自动执行 / 等待批准 → 观测并继续循环〕→ 完成 / 失败 / 中断。
/// 组件不碰 fetch / ReadableStream（frontend.mdc："SSE 封装专用 hook"）。
export function useChatStream(userId?: number, initialTurns?: Turn[]) {
  const [turns, setTurnsState] = useState<Turn[]>(() => initialTurns ?? readTurns(userId))
  const turnsRef = useRef<Turn[]>(turns)
  const [busy, setBusy] = useState(false)
  const [agentState, setAgentState] = useState<AgentRunState>(IDLE_AGENT)
  const abortRef = useRef<(() => void) | null>(null)
  const toolAbortRef = useRef<AbortController | null>(null)
  const cancelledRef = useRef(false)
  const nextId = useRef(turns.reduce((max, t) => Math.max(max, t.id), 0) + 1)

  const setTurns = useCallback((updater: Turn[] | ((prev: Turn[]) => Turn[])) => {
    const next = typeof updater === 'function' ? updater(turnsRef.current) : updater
    turnsRef.current = next
    setTurnsState(next)
  }, [])

  // 卸载时掐掉在途流与工具调用：离开页面不该让请求继续跑
  useEffect(() => () => {
    cancelledRef.current = true
    abortRef.current?.()
    toolAbortRef.current?.abort()
  }, [])

  // 流式期间每个 delta 都改 turns，不逐块写盘；收尾（busy 回落）后落一次
  useEffect(() => {
    if (!busy && userId !== undefined) writeTurns(userId, turns)
  }, [busy, turns, userId])

  const patchLast = useCallback((fn: (t: Turn) => Turn) => {
    setTurns((prev) => {
      if (prev.length === 0) return prev
      const last = prev[prev.length - 1]
      return [...prev.slice(0, -1), fn(last)]
    })
  }, [setTurns])

  const runInternalRef = useRef<(base: Turn[], text: string | null, opts: SendOptions, step: number) => void>(() => {})

  const runInternal = useCallback(
    (base: Turn[], text: string | null, opts: SendOptions, step: number) => {
      if (!hasStoredSession() || (text !== null && text.trim() === '') || opts.model.trim() === '') return
      const key = getKey() ?? ''
      cancelledRef.current = false
      const agent = opts.agent
      const systemText = agent?.enabled && agent.buildSystem ? agent.buildSystem() : opts.system
      const messages: ChatParams['messages'] = [
        ...(systemText.trim() !== '' ? [{ role: 'system' as const, content: systemText.trim() }] : []),
        ...toWireMessages(base, { model: opts.model.trim(), preserveReasoning: opts.preserve_reasoning }),
        ...(text !== null ? [{ role: 'user' as const, content: text }] : []),
      ]
      const params: ChatParams = {
        model: opts.model.trim(),
        messages,
        ...(opts.temperature !== null ? { temperature: opts.temperature } : {}),
        ...(opts.top_p !== null ? { top_p: opts.top_p } : {}),
        ...(opts.max_tokens !== null ? { max_tokens: opts.max_tokens } : {}),
        ...(opts.reasoning_effort ? { reasoning_effort: opts.reasoning_effort } : {}),
        ...(opts.thinking_budget != null ? { reasoning: { max_tokens: opts.thinking_budget } } : {}),
        ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
      }
      const userTurn: Turn | null = text === null ? null : { id: nextId.current++, role: 'user', content: text }
      const assistantTurn: Turn = {
        id: nextId.current++,
        role: 'assistant',
        content: '',
        requested: params.model,
        group: opts.group,
        via: opts.keyName ?? undefined,
        ...(agent?.enabled ? { agentStep: step } : {}),
        streaming: true,
      }
      const initial = [...base, ...(userTurn ? [userTurn] : []), assistantTurn]
      setTurns(initial)
      setBusy(true)
      if (agent?.enabled) {
        setAgentState({ active: true, step, maxSteps: agent.maxSteps, runningTool: null, hitStepLimit: false })
      } else {
        setAgentState(IDLE_AGENT)
      }
      const startedAt = performance.now()
      // 将高频 SSE token 增量合批到每帧最多一次 React 提交（60fps），收尾/报错/中断前同步冲刷，
      // 既消除 200+ token/s 导致的整页重渲染掉帧，又保持首字延迟精确且不丢任何字符。
      let pendingContent = ''
      let pendingReasoning = ''
      let pendingToolCalls: ToolCallDelta[] = []
      let pendingModel: string | null = null
      let pendingUsage: ChatUsage | null = null
      let pendingTtftMs: number | undefined
      let flushFrame = 0

      const flushPending = () => {
        if (flushFrame !== 0) {
          cancelAnimationFrame(flushFrame)
          flushFrame = 0
        }
        if (
          pendingContent === '' &&
          pendingReasoning === '' &&
          pendingToolCalls.length === 0 &&
          pendingModel === null &&
          pendingUsage === null
        ) {
          return
        }
        const contentDelta = pendingContent
        const reasoningDelta = pendingReasoning
        const toolCallDeltas = pendingToolCalls
        const modelDelta = pendingModel
        const usageDelta = pendingUsage
        const ttftDelta = pendingTtftMs
        pendingContent = ''
        pendingReasoning = ''
        pendingToolCalls = []
        pendingModel = null
        pendingUsage = null
        pendingTtftMs = undefined
        patchLast((t) => ({
          ...t,
          content: contentDelta !== '' ? t.content + contentDelta : t.content,
          reasoning: reasoningDelta !== '' ? (t.reasoning ?? '') + reasoningDelta : t.reasoning,
          toolCalls: toolCallDeltas.length > 0 ? mergeToolCalls(t.toolCalls, toolCallDeltas) : t.toolCalls,
          model: t.model ?? modelDelta,
          usage: usageDelta ?? t.usage,
          ttftMs: t.ttftMs ?? ttftDelta,
        }))
      }

      const stopStream = streamChat(params, key, {
        onDelta: (d) => {
          if (d.content !== '') pendingContent += d.content
          if (d.reasoning !== '') pendingReasoning += d.reasoning
          if (d.toolCalls.length > 0) pendingToolCalls.push(...d.toolCalls)
          if (pendingModel === null && d.model !== null) pendingModel = d.model
          if (d.usage !== null) pendingUsage = d.usage
          if (
            pendingTtftMs === undefined &&
            (d.content !== '' || d.reasoning !== '' || d.toolCalls.length > 0)
          ) {
            pendingTtftMs = Math.round(performance.now() - startedAt)
          }
          if (flushFrame === 0) {
            flushFrame = requestAnimationFrame(() => {
              flushFrame = 0
              flushPending()
            })
          }
        },
        onDone: () => {
          flushPending()
          abortRef.current = null
          const current = turnsRef.current
          if (current.length === 0) {
            setBusy(false)
            setAgentState(IDLE_AGENT)
            return
          }
          const last = current[current.length - 1]
          const settledCalls = settleToolCalls(last.toolCalls, last.id, agent)
          const settledLast: Turn = {
            ...last,
            streaming: false,
            toolCalls: settledCalls,
            durationMs: Math.round(performance.now() - startedAt),
          }
          const settledTurns = [...current.slice(0, -1), settledLast]
          setTurns(settledTurns)

          const shouldAutoRun =
            !cancelledRef.current &&
            agent?.enabled === true &&
            settledCalls !== undefined &&
            settledCalls.length > 0 &&
            settledCalls.every((c) => c.builtin === true && c.requiresApproval !== true)

          if (!shouldAutoRun) {
            setBusy(false)
            setAgentState((prev) => ({ ...prev, active: false, runningTool: null }))
            return
          }

          // 自动执行所有无需审批的工具（本地沙箱工具 + 只读系统 MCP 工具），并将结果写回当前回合
          const runningCalls: ToolCall[] = settledCalls.map((call) => ({ ...call, status: 'running' as const }))
          const runningTurns = [...settledTurns.slice(0, -1), { ...settledLast, toolCalls: runningCalls }]
          setTurns(runningTurns)
          setAgentState({
            active: true,
            step,
            maxSteps: agent.maxSteps,
            runningTool: settledCalls.map((c) => c.name).join(', '),
            hitStepLimit: false,
          })

          const toolCtrl = new AbortController()
          toolAbortRef.current = toolCtrl

          void (async () => {
            try {
              const execResults = await agent.executeBatch(settledCalls, toolCtrl.signal)
              if (toolAbortRef.current === toolCtrl) toolAbortRef.current = null
              if (cancelledRef.current || toolCtrl.signal.aborted) {
                setTurns((prev) =>
                  prev.map((t) =>
                    t.id === settledLast.id
                      ? {
                          ...t,
                          toolCalls: t.toolCalls?.map((call) =>
                            call.status === 'running' ? { ...call, status: undefined } : call,
                          ),
                        }
                      : t,
                  ),
                )
                setBusy(false)
                setAgentState(IDLE_AGENT)
                return
              }

              const filledCalls: ToolCall[] = settledCalls.map((call) => {
                const r = execResults[call.id]
                return r
                  ? {
                      ...call,
                      result: r.output,
                      durationMs: r.durationMs,
                      status: r.ok ? ('ok' as const) : ('error' as const),
                      artifactPath: r.artifactPath,
                      ...(r.images && r.images.length > 0 ? { images: r.images } : {}),
                    }
                  : { ...call, status: undefined }
              })
              const filledTurns = turnsRef.current.map((t) =>
                t.id === settledLast.id ? { ...t, toolCalls: filledCalls } : t,
              )
              setTurns(filledTurns)

              if (step >= agent.maxSteps) {
                setBusy(false)
                setAgentState({
                  active: false,
                  step,
                  maxSteps: agent.maxSteps,
                  runningTool: null,
                  hitStepLimit: true,
                })
                return
              }

              runInternalRef.current(filledTurns, null, opts, step + 1)
            } catch (err) {
              if (toolAbortRef.current === toolCtrl) toolAbortRef.current = null
              const msg = err instanceof Error ? err.message : String(err)
              setTurns((prev) =>
                prev.map((t) =>
                  t.id === settledLast.id
                    ? {
                        ...t,
                        toolCalls: settledCalls.map((call) => ({
                          ...call,
                          status: 'error' as const,
                          result: JSON.stringify({ error: msg }, null, 2),
                        })),
                      }
                    : t,
                ),
              )
              setBusy(false)
              setAgentState(IDLE_AGENT)
            }
          })()
        },
        onError: (code, status, param, message) => {
          flushPending()
          patchLast((t) => ({
            ...t,
            streaming: false,
            toolCalls: settleToolCalls(t.toolCalls, t.id, agent),
            error: { code, status, param, message },
          }))
          abortRef.current = null
          setBusy(false)
          setAgentState(IDLE_AGENT)
        },
      }, opts.keyId)
      abortRef.current = () => {
        flushPending()
        stopStream()
      }
    },
    [patchLast, setTurns],
  )

  runInternalRef.current = runInternal

  const send = useCallback(
    (text: string, opts: SendOptions) => {
      if (busy) return
      runInternal(turnsRef.current, text, opts, 1)
    },
    [busy, runInternal],
  )

  /// 重新生成最后一条回复：用同样的上文、当前参数再来一次。失败的回复也走这里（"重试"）。
  /// 上文是用户消息时，等于把那句话重新问一遍；上文是已回填结果的工具调用时，只重做续写。
  const regenerate = useCallback(
    (opts: SendOptions) => {
      if (busy) return
      const current = turnsRef.current
      const last = current.length - 1
      if (last < 1 || current[last].role !== 'assistant') return
      const before = current[last - 1]
      if (before.role === 'user') runInternal(current.slice(0, last - 1), before.content, opts, 1)
      else runInternal(current.slice(0, last), null, opts, 1)
    },
    [busy, runInternal],
  )

  /// 手动回填工具结果并让模型继续（也支持同时包含已批准的内置工具）。
  const submitToolResults = useCallback(
    (turnId: number, results: Record<string, string>, opts: SendOptions) => {
      if (busy) return
      const current = turnsRef.current
      const at = current.findIndex((t) => t.id === turnId)
      if (at < 0 || at !== current.length - 1) return
      const filled = current.map((t) =>
        t.id === turnId
          ? { ...t, toolCalls: t.toolCalls?.map((call) => ({ ...call, result: results[call.id] ?? call.result })) }
          : t,
      )
      runInternal(filled, null, opts, (current[at].agentStep ?? 1) + 1)
    },
    [busy, runInternal],
  )

  /// Approve 模式或系统 MCP 写操作等待确认时，人工批准执行该回合的待审批工具并自动续写。
  const approveToolCalls = useCallback(
    async (turnId: number, opts: SendOptions, manualOverrides: Record<string, string> = {}) => {
      if (busy || !opts.agent?.enabled) return
      const current = turnsRef.current
      const at = current.findIndex((t) => t.id === turnId)
      if (at < 0 || at !== current.length - 1) return
      const target = current[at]
      const pendingBuiltin = (target.toolCalls ?? []).filter(
        (call) => call.result === undefined && call.builtin === true && (manualOverrides[call.id] ?? '').trim() === '',
      )
      cancelledRef.current = false
      setBusy(true)
      const pendingIds = new Set(pendingBuiltin.map((c) => c.id))
      if (pendingBuiltin.length > 0) {
        setTurns(
          current.map((t) =>
            t.id === turnId
              ? {
                  ...t,
                  toolCalls: t.toolCalls?.map((call) =>
                    pendingIds.has(call.id) ? { ...call, status: 'running' as const } : call,
                  ),
                }
              : t,
          ),
        )
        setAgentState({
          active: true,
          step: target.agentStep ?? 1,
          maxSteps: opts.agent.maxSteps,
          runningTool: pendingBuiltin.map((c) => c.name).join(', '),
          hitStepLimit: false,
        })
      }

      const toolCtrl = new AbortController()
      toolAbortRef.current = toolCtrl
      try {
        const execResults =
          pendingBuiltin.length > 0 ? await opts.agent.executeBatch(pendingBuiltin, toolCtrl.signal) : {}
        if (toolAbortRef.current === toolCtrl) toolAbortRef.current = null
        if (cancelledRef.current || toolCtrl.signal.aborted) {
          setTurns((prev) =>
            prev.map((t) =>
              t.id === turnId
                ? {
                    ...t,
                    toolCalls: t.toolCalls?.map((call) =>
                      call.status === 'running' ? { ...call, status: undefined } : call,
                    ),
                  }
                : t,
            ),
          )
          setBusy(false)
          setAgentState(IDLE_AGENT)
          return
        }

        const latest = turnsRef.current
        const updatedCalls = (target.toolCalls ?? []).map((call) => {
          if (call.result !== undefined) return call
          const manual = manualOverrides[call.id]
          if (manual !== undefined && manual.trim() !== '') {
            return { ...call, result: manual, status: undefined }
          }
          const exec = execResults[call.id]
          return exec
            ? {
                ...call,
                result: exec.output,
                durationMs: exec.durationMs,
                status: exec.ok ? ('ok' as const) : ('error' as const),
                artifactPath: exec.artifactPath,
                ...(exec.images && exec.images.length > 0 ? { images: exec.images } : {}),
              }
            : { ...call, status: undefined }
        })
        const filled = latest.map((t) => (t.id === turnId ? { ...t, toolCalls: updatedCalls } : t))
        setTurns(filled)
        if (updatedCalls.every((c) => c.result !== undefined)) {
          runInternalRef.current(filled, null, opts, (target.agentStep ?? 1) + 1)
        } else {
          setBusy(false)
          setAgentState(IDLE_AGENT)
        }
      } catch (err) {
        if (toolAbortRef.current === toolCtrl) toolAbortRef.current = null
        const msg = err instanceof Error ? err.message : String(err)
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId
              ? {
                  ...t,
                  toolCalls: t.toolCalls?.map((call) =>
                    pendingIds.has(call.id)
                      ? { ...call, status: 'error' as const, result: JSON.stringify({ error: msg }, null, 2) }
                      : call,
                  ),
                }
              : t,
          ),
        )
        setBusy(false)
        setAgentState(IDLE_AGENT)
      }
    },
    [busy, setTurns],
  )

  /// 达到步数上限后，一键继续执行下一轮 Agent 循环。
  const continueAgent = useCallback(
    (opts: SendOptions) => {
      if (busy) return
      const current = turnsRef.current
      if (current.length === 0) return
      runInternal(current, null, opts, 1)
    },
    [busy, runInternal],
  )

  const stop = useCallback(() => {
    cancelledRef.current = true
    abortRef.current?.()
    abortRef.current = null
    toolAbortRef.current?.abort()
    toolAbortRef.current = null
    patchLast((t) => ({
      ...t,
      streaming: false,
      toolCalls: t.toolCalls?.map((call) => (call.status === 'running' ? { ...call, status: undefined } : call)),
    }))
    setBusy(false)
    setAgentState(IDLE_AGENT)
  }, [patchLast])

  const clear = useCallback(() => {
    cancelledRef.current = true
    abortRef.current?.()
    abortRef.current = null
    toolAbortRef.current?.abort()
    toolAbortRef.current = null
    setTurns([])
    setBusy(false)
    setAgentState(IDLE_AGENT)
  }, [setTurns])

  /// 切换多会话线程时整体替换当前回合列表，同时更新自增 ID 水位避免 key 冲突。
  const replaceTurns = useCallback(
    (next: Turn[]) => {
      cancelledRef.current = true
      abortRef.current?.()
      abortRef.current = null
      toolAbortRef.current?.abort()
      toolAbortRef.current = null
      nextId.current = Math.max(nextId.current, next.reduce((max, t) => Math.max(max, t.id), 0) + 1)
      setTurns(next)
      setBusy(false)
      setAgentState(IDLE_AGENT)
    },
    [setTurns],
  )

  return {
    turns,
    busy,
    agentState,
    send,
    regenerate,
    submitToolResults,
    approveToolCalls,
    continueAgent,
    stop,
    clear,
    replaceTurns,
  }
}
