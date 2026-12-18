import { useQuery } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import {
  ArrowDown,
  Bot,
  CheckCircle2,
  Download,
  Ellipsis,
  Eraser,
  FileCode2,
  FileDown,
  History,
  Image as ImageIcon,
  KeyRound,
  ListTodo,
  Loader2,
  MessageSquare,
  PanelRight,
  Paperclip,
  Play,
  Plus,
  RotateCcw,
  Save,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Wrench,
} from 'lucide-react'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  createWorkspaceImageFromFile,
  executeImageTool,
  isImageToolName,
  isImageUploadFile,
  pickImageModels,
  revokeImageAssets,
} from './agent-images'
import {
  AGENT_MCP_OPS_STARTERS,
  callMcpTool,
  discoverMcpTools,
} from './agent-mcp'
import {
  createSession,
  deriveSessionTitle,
  readSessions,
  writeSessions,
  type PlaygroundMode,
  type PlaygroundSession,
} from './agent-sessions'
import {
  AGENT_IMAGE_STARTER,
  AGENT_STARTER_TASKS,
  ALL_AGENT_TOOL_GROUPS,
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
import {
  AgentWorkspacePanel,
  type SessionTelemetry,
  type WorkspaceTab,
} from './AgentWorkspacePanel'
import { estimateCost, outputSpeed } from './cost'
import { conversationMarkdown, downloadText } from './export'
import { modelsForKey, usePlaygroundKeys } from './keys'
import type { KeyBlock, KeyChoice } from './keys'
import { Markdown } from './markdown'
import { ModelInfo } from './ModelInfo'
import { ModelPicker } from './ModelPicker'
import { DEFAULT_PARAMETERS, loadParameters, samplingAllowed } from './parameters'
import {
  DEFAULT_TEMPERATURE,
  DEFAULT_TOP_P,
  fromSitePreset,
  removePreset,
  upsertPreset,
  useSitePresets,
  useUserPresets,
} from './presets'
import type { Preset } from './presets'
import { readSettings, writeSettings, type AgentExecutionPolicy } from './settings'
import { matchSlashCommands, SlashCommandMenu, type SlashCommandId } from './SlashCommandMenu'
import { ToolCallList } from './ToolCalls'
import { EXAMPLE_TOOLS, parseTools } from './tools'
import type { SendOptions, ToolCall, Turn } from './use-chat-stream'
import { readTurns, useChatStream } from './use-chat-stream'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { CopyButton } from '@/components/ui/copy-button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { IconButton, ICON_BUTTON_CLASS } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Menu, MenuItem } from '@/components/ui/menu'
import { Select } from '@/components/ui/select'
import { ErrorState } from '@/components/ui/state'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import { Tooltip } from '@/components/ui/tooltip'
import { nonnegative } from '@/features/public-pricing/catalog-data'
import { loadCatalog } from '@/features/public-pricing/catalog-loader'
import { chatEndpointsFor } from '@/features/public-pricing/request-examples'
import { useMe } from '@/hooks/use-auth'
import { ApiError, getKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatCount, formatMoney, formatMoneyAggregate } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

const MAX_ATTACH_BYTES = 200_000
const routeApi = getRouteApi('/portal/playground')

/// 试用台（IMPLEMENTATION §11.39）：支持「极简对话（Chat）」与「轻量 Agent 工作台（Agent）」双模式。
///
/// Chat 模式保持极简零侵入；Agent 模式内置 CSP 安全的 ReAct 工具闭环（虚拟工作区文件、计划清单、
/// 数学求值、JSON 查询、时钟与实时 Okapi 模型价目查询）、Artifacts 预览分栏、多会话线程与 `/` 斜杠命令。
export function PlaygroundPage() {
  const me = useMe()
  const { api_key_id: requestedKey, model: requestedModel } = routeApi.useSearch()
  const [continuedKey, setContinuedKey] = useState<number>()
  const [continuedModel, setContinuedModel] = useState<string>()
  const { t } = useTranslation()
  if (!me.data) {
    if (me.isError) return <ErrorState message={describeError(me.error)} onRetry={() => void me.refetch()} />
    return <div role="status" className="flex min-h-64 flex-1 flex-col justify-end gap-3 p-4 text-sm text-muted-foreground">
      {t('portal:playgroundIdentityLoading')}
      <div aria-hidden className="h-24 rounded-2xl border border-input bg-card motion-safe:animate-pulse" />
    </div>
  }
  // 手动改选只清除链接参数，保留当前输入；从侧栏返回则恢复原来的工作区。
  return <Workspace key={JSON.stringify([me.data.user_id, requestedKey ?? continuedKey, requestedModel ?? continuedModel])} userId={me.data.user_id}
    group={me.data.group} requestedKey={requestedKey} onContinue={setContinuedKey}
    requestedModel={requestedModel} onContinueModel={setContinuedModel} />
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}

function useIsDesktopSplit(): boolean {
  const [wide, setWide] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true,
  )
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)')
    const onChange = () => setWide(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return wide
}

interface WorkspaceProps {
  userId: number | undefined
  group: string
  requestedKey?: number
  requestedModel?: string
  onContinue: (keyId: number) => void
  onContinueModel: (model: string) => void
}

function Workspace({ userId, group, requestedKey, requestedModel, onContinue, onContinueModel }: WorkspaceProps) {
  const [catalogTrial] = useState(requestedModel !== undefined)
  const storeId = catalogTrial ? undefined : userId
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const isDesktop = useIsDesktopSplit()
  const ids = {
    key: useId(),
    model: useId(),
    list: useId(),
    system: useId(),
    temp: useId(),
    topP: useId(),
    max: useId(),
    effort: useId(),
    budget: useId(),
    tools: useId(),
    preset: useId(),
    input: useId(),
  }
  const { confirm, dialog } = useConfirm()

  const [saved] = useState(() => requestedKey === undefined ? readSettings(storeId) : null)
  const [mode, setMode] = useState<PlaygroundMode>(saved?.mode ?? 'chat')
  const [agentPolicy, setAgentPolicy] = useState<AgentExecutionPolicy>(saved?.agentPolicy ?? 'auto')
  const [agentMaxSteps, setAgentMaxSteps] = useState<number>(saved?.agentMaxSteps ?? 8)
  const [enabledToolGroups, setEnabledToolGroups] = useState<AgentToolGroupId[]>(
    saved?.enabledToolGroups ?? [...ALL_AGENT_TOOL_GROUPS],
  )
  const [mcpEnabled, setMcpEnabled] = useState<boolean>(saved?.mcpEnabled ?? true)
  const [defaultImageModel, setDefaultImageModel] = useState<string>(saved?.defaultImageModel ?? '')
  const [confirmImageCalls, setConfirmImageCalls] = useState<boolean>(saved?.confirmImageCalls ?? true)

  const [initialStore] = useState(() => readSessions(storeId, readTurns(storeId), saved?.mode ?? 'chat'))
  const [initialActive] = useState(() => requestedKey !== undefined && !catalogTrial ? createSession('chat')
    : initialStore.sessions.find(s => s.id === initialStore.activeId) ?? initialStore.sessions[0])
  const [sessions, setSessions] = useState<PlaygroundSession[]>(initialStore.sessions)
  const [activeSessionId, setActiveSessionId] = useState(initialActive.id)

  const chat = useChatStream(requestedKey === undefined ? storeId : undefined, initialActive?.turns ?? [])
  const [files, setFilesState] = useState<Record<string, WorkspaceFile>>(initialActive?.files ?? {})
  const filesRef = useRef(files)
  const [plan, setPlanState] = useState<AgentPlanStep[]>(initialActive?.plan ?? [])
  const planRef = useRef(plan)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('files')
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const attachInputRef = useRef<HTMLInputElement>(null)

  const setFiles = useCallback(
    (updater: Record<string, WorkspaceFile> | ((prev: Record<string, WorkspaceFile>) => Record<string, WorkspaceFile>)) => {
      const next = typeof updater === 'function' ? updater(filesRef.current) : updater
      filesRef.current = next
      setFilesState(next)
    },
    [],
  )

  const setPlan = useCallback(
    (updater: AgentPlanStep[] | ((prev: AgentPlanStep[]) => AgentPlanStep[])) => {
      const next = typeof updater === 'function' ? updater(planRef.current) : updater
      planRef.current = next
      setPlanState(next)
    },
    [],
  )

  const [model, setModel] = useState(requestedModel ?? saved?.model ?? '')
  const [system, setSystem] = useState(saved?.system ?? '')
  const [temperature, setTemperature] = useState(
    saved?.temperature ?? (DEFAULT_TEMPERATURE === null ? '' : String(DEFAULT_TEMPERATURE)),
  )
  const [topP, setTopP] = useState(saved?.topP ?? (DEFAULT_TOP_P === null ? '' : String(DEFAULT_TOP_P)))
  const [maxTokens, setMaxTokens] = useState(saved?.maxTokens ?? '')
  const [reasoningEffort, setReasoningEffort] = useState(saved?.reasoningEffort ?? '')
  const [thinkingBudget, setThinkingBudget] = useState(saved?.thinkingBudget ?? '')
  const [tools, setTools] = useState(saved?.tools ?? '')
  const [toolsOpen, setToolsOpen] = useState((saved?.tools ?? '').trim() !== '')
  const toolsParsed = useMemo(() => parseTools(tools), [tools])
  const navigate = routeApi.useNavigate()
  const [savedKeyId, setSavedKeyId] = useState(() => (catalogTrial ? readSettings(userId) : saved)?.keyId ?? '')
  const keyId = requestedKey === undefined ? savedKeyId : String(requestedKey)
  const [presetName, setPresetName] = useState('')
  const [draft, setDraft] = useState('')
  const [slashIndex, setSlashIndex] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)

  // 模型候选：本分组可用（模型广场与接入指南同口径），允许手输——目录缓存可能落后于站长刚加的模型
  const pricing = useQuery({
    queryKey: qk.playgroundCatalog(userId),
    queryFn: () => loadCatalog(getKey() ?? ''),
    enabled: userId !== undefined,
    staleTime: 60_000,
  })
  const catalog = pricing.data?.models ?? []
  const keys = usePlaygroundKeys()
  const selectedKey = keys.choices.find((k) => String(k.id) === keyId && k.blocked === null) ?? null
  const strictKey = requestedKey !== undefined || (catalogTrial && keyId !== '')
  const keyPending = keyId !== '' && (keys.isPending || (strictKey && keys.isFetching))
  const keyGone = keyId !== '' && !keyPending && selectedKey === null
  const keyBlocked = strictKey && (keyGone || keys.isError)
  const keyReady = !keyPending && !keyBlocked
  const effectiveGroup = selectedKey?.group ?? group
  const available = modelsForKey(catalog, effectiveGroup, selectedKey?.allowlist ?? null)
    .map((m) => m.model)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const imageModels = useMemo(
    () => pickImageModels(catalog, available).map((m) => m.model),
    [catalog, available],
  )
  const modelValue = model !== '' ? model : (available[0] ?? '')
  const factorOf = (code: string) => (code ? nonnegative(pricing.data?.groups.find((g) => g.code === code)?.ratio) : 1)
  const factor = factorOf(effectiveGroup)
  const modelEntry = catalog.find((m) => m.model === modelValue.trim())
  const catalogReady = pricing.isSuccess && !pricing.isFetching
  const modelDenied = catalogTrial ? keyReady && catalogReady && (!available.includes(modelValue.trim()) || chatEndpointsFor(modelEntry, effectiveGroup)?.length === 0)
    : modelEntry !== undefined && !available.includes(modelEntry.model)
  const modelReady = keyReady && (!catalogTrial || (catalogReady && !modelDenied))

  const parameters = useQuery({
    queryKey: qk.playgroundParameters(userId, selectedKey?.id ?? null, modelValue.trim()),
    queryFn: ({ signal }) => loadParameters(modelValue.trim(), selectedKey?.id ?? null, signal),
    enabled: userId !== undefined && modelReady && modelValue.trim() !== '',
    staleTime: 30_000,
    retry: false,
  })
  const profile = parameters.data ?? DEFAULT_PARAMETERS
  const effortValue = profile.efforts.includes(reasoningEffort) ? reasoningEffort : ''
  const sampling =
    samplingAllowed(profile, effortValue) && (!profile.sampling_requires_no_budget || thinkingBudget.trim() === '')
  const tempEnabled = sampling && profile.temperature_max !== null
  const topPEnabled = sampling && profile.top_p

  // 系统 MCP 工具动态发现：仅 Agent 模式下查询同源 POST /mcp，Chat 模式零额外请求。
  // 服务端严格按当前账号 RBAC 权限与全局 mcp_write_enabled 过滤返回。
  const mcpQuery = useQuery({
    queryKey: qk.playgroundMcpTools(userId),
    queryFn: ({ signal }) => discoverMcpTools(signal),
    enabled: userId !== undefined && mode === 'agent',
    staleTime: 60_000,
    retry: false,
  })
  const activeMcpTools = useMemo(
    () => (mode === 'agent' && mcpEnabled ? (mcpQuery.data?.tools ?? []) : []),
    [mode, mcpEnabled, mcpQuery.data],
  )
  const mcpToolMap = useMemo(
    () => new Map(activeMcpTools.map((tool) => [tool.name, tool])),
    [activeMcpTools],
  )

  const sitePresets = useSitePresets()
  const userPresets = useUserPresets(userId)

  const tempNum = !tempEnabled || temperature.trim() === '' ? null : Number(temperature)
  const topPNum = !topPEnabled || topP.trim() === '' ? null : Number(topP)
  const maxNum = maxTokens.trim() === '' ? null : Number(maxTokens)
  const budgetNum = profile.budget_min === null || thinkingBudget.trim() === '' ? null : Number(thinkingBudget)
  const budgetOk =
    budgetNum === null ||
    (Number.isInteger(budgetNum) &&
      budgetNum >= profile.budget_min! &&
      budgetNum <= profile.budget_max! &&
      (maxNum === null || maxNum > budgetNum))
  const tempOk = tempNum === null || (Number.isFinite(tempNum) && tempNum >= 0 && tempNum <= profile.temperature_max!)
  const topPOk = topPNum === null || (Number.isFinite(topPNum) && topPNum >= 0 && topPNum <= 1)
  const maxOk = maxNum === null || (Number.isInteger(maxNum) && maxNum > 0)
  const paramsOk =
    tempOk &&
    topPOk &&
    maxOk &&
    budgetOk &&
    toolsParsed.error === null &&
    modelValue.trim() !== '' &&
    modelReady && (!catalogTrial || parameters.isSuccess) &&
    !parameters.isFetching
  const trialFailure = catalogTrial && keyReady && (pricing.isError || (modelReady && parameters.isError))
  const noModel = modelValue.trim() === '' && keyReady
  const paramsInvalid = !(tempOk && topPOk && maxOk && budgetOk)

  const hasCustomSettings = Boolean(
    system.trim() !== '' ||
      tools.trim() !== '' ||
      tempNum !== null ||
      topPNum !== null ||
      maxNum !== null ||
      effortValue !== '' ||
      budgetNum !== null,
  )

  // 持久化配置（含 Agent 模式、策略、步数与启用的内置工具组）
  useEffect(() => {
    if (storeId !== undefined && requestedKey === undefined) {
      writeSettings(storeId, {
        model,
        system,
        temperature,
        topP,
        maxTokens,
        keyId: savedKeyId,
        reasoningEffort,
        thinkingBudget,
        tools,
        mode,
        agentPolicy,
        agentMaxSteps,
        enabledToolGroups,
        mcpEnabled,
        defaultImageModel,
        confirmImageCalls,
      })
    }
  }, [
    storeId,
    requestedKey,
    model,
    system,
    temperature,
    topP,
    maxTokens,
    savedKeyId,
    reasoningEffort,
    thinkingBudget,
    tools,
    mode,
    agentPolicy,
    agentMaxSteps,
    enabledToolGroups,
    mcpEnabled,
    defaultImageModel,
    confirmImageCalls,
  ])

  // 同步当前活跃会话快照到会话列表与 sessionStorage（流式结束后落盘）
  useEffect(() => {
    if (chat.busy) return
    setSessions((prev) => {
      const nextTitle = deriveSessionTitle(chat.turns)
      const exists = prev.some((s) => s.id === activeSessionId)
      if (requestedKey !== undefined && !exists && !chat.turns.length && !plan.length && !Object.keys(files).length) return prev
      const updated: PlaygroundSession[] = exists
        ? prev.map((s) =>
            s.id === activeSessionId
              ? {
                  ...s,
                  title: chat.turns.length ? nextTitle || s.title : '',
                  mode,
                  turns: chat.turns,
                  files,
                  plan,
                  updatedAt: Date.now(),
                }
              : s,
          )
        : [
            {
              id: activeSessionId,
              title: nextTitle,
              mode,
              turns: chat.turns,
              files,
              plan,
              updatedAt: Date.now(),
            },
            ...prev,
          ]
      if (storeId !== undefined) writeSessions(storeId, updated, requestedKey === undefined ? activeSessionId : initialStore.activeId)
      return updated
    })
  }, [chat.busy, chat.turns, files, plan, mode, activeSessionId, storeId, requestedKey, initialStore.activeId])

  useEffect(() => {
    if (!parameters.data) return
    if (!tempEnabled) setTemperature('')
    if (!topPEnabled) setTopP('')
    if (!profile.efforts.includes(reasoningEffort)) setReasoningEffort('')
    if (profile.budget_min === null) setThinkingBudget('')
  }, [parameters.data, tempEnabled, topPEnabled, profile.efforts, profile.budget_min, reasoningEffort])

  const resetParameters = () => {
    setTemperature('')
    setTopP('')
    setMaxTokens('')
    setReasoningEffort('')
    setThinkingBudget('')
  }

  const selectModel = (next: string) => {
    setModel(next)
    if (requestedModel !== undefined) {
      onContinueModel(requestedModel)
      void navigate({ search: { api_key_id: requestedKey }, replace: true, resetScroll: false })
    }
  }

  const changeModel = (next: string) => {
    resetParameters()
    selectModel(next)
  }

  const applyPreset = (p: Preset) => {
    selectModel(p.model)
    setSystem(p.system)
    setTemperature(p.temperature === null ? '' : String(p.temperature))
    setTopP(p.top_p === null ? '' : String(p.top_p))
    setMaxTokens(p.max_tokens === null ? '' : String(p.max_tokens))
    setReasoningEffort(p.reasoning_effort ?? '')
    setThinkingBudget(p.thinking_budget == null ? '' : String(p.thinking_budget))
    setPresetName(p.name)
  }
  const currentPreset = (): Preset | null =>
    paramsOk && presetName.trim() !== ''
      ? {
          name: presetName.trim(),
          model: modelValue.trim(),
          system,
          temperature: tempNum,
          top_p: topPNum,
          max_tokens: maxNum,
          reasoning_effort: effortValue || null,
          thinking_budget: budgetNum,
        }
      : null

  const keyLabel = (k: KeyChoice) => k.name || t('flow:unnamed_api_key')

  /// 执行一批 Agent 工具（本地 CSP 安全沙箱工具 + 已授权的 Okapi 系统 MCP 工具），实时同步工作区与计划。
  const executeAgentBatch = useCallback(
    async (calls: ToolCall[], signal: AbortSignal): Promise<Record<string, BuiltinToolExecResult>> => {
      let workingFiles = filesRef.current
      let workingPlan = planRef.current
      let filesChanged = false
      let planChanged = false
      let latestArtifact: string | null = null
      const results: Record<string, BuiltinToolExecResult> = {}

      for (const call of calls) {
        if (signal.aborted) break
        const localRes = executeBuiltinTool(call.name, call.arguments, {
          files: workingFiles,
          plan: workingPlan,
          catalog,
          availableModels: available,
          effectiveGroup,
          factor,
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
        if (isImageToolName(call.name) && enabledToolGroups.includes('image')) {
          const imgRes = await executeImageTool(
            call.name,
            call.arguments,
            {
              files: workingFiles,
              selectedKeyId: selectedKey?.id ?? null,
              defaultImageModel,
              imageModels,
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
        if (mcpToolMap.has(call.name)) {
          results[call.id] = await callMcpTool(call.name, call.arguments, signal)
        }
      }

      if (filesChanged) {
        setFiles(workingFiles)
        if (latestArtifact) {
          setSelectedFile(latestArtifact)
          if (isDesktop) {
            setWorkspaceTab('files')
            setWorkspaceOpen(true)
          }
        }
      }
      if (planChanged) {
        setPlan(workingPlan)
        if (!filesChanged && isDesktop && !workspaceOpen) {
          setWorkspaceTab('plan')
          setWorkspaceOpen(true)
        }
      }
      return results
    },
    [
      available,
      catalog,
      defaultImageModel,
      effectiveGroup,
      enabledToolGroups,
      factor,
      imageModels,
      isDesktop,
      mcpToolMap,
      selectedKey?.id,
      setFiles,
      setPlan,
      workspaceOpen,
    ],
  )

  const options = (): SendOptions => {
    const isAgent = mode === 'agent'
    const mergedTools = isAgent
      ? buildAgentWireTools(enabledToolGroups, toolsParsed.tools, activeMcpTools)
      : toolsParsed.tools
    return {
      model: modelValue,
      system,
      temperature: tempNum,
      top_p: topPNum,
      max_tokens: maxNum,
      reasoning_effort: effortValue || null,
      thinking_budget: budgetNum,
      preserve_reasoning: profile.preserve_reasoning,
      tools: mergedTools && mergedTools.length > 0 ? mergedTools : null,
      keyId: selectedKey?.id ?? null,
      keyName: selectedKey ? keyLabel(selectedKey) : null,
      group: effectiveGroup,
      ...(isAgent
        ? {
            agent: {
              enabled: true,
              policy: agentPolicy,
              maxSteps: agentMaxSteps,
              classifyTool: (name: string) => {
                if (isBuiltinToolName(name)) return { builtin: true, source: 'local', isWrite: false }
                if (isImageToolName(name) && enabledToolGroups.includes('image')) {
                  return {
                    builtin: true,
                    source: 'image',
                    isWrite: false,
                    isPaid: true,
                    requiresApproval: confirmImageCalls,
                  }
                }
                const mcp = mcpToolMap.get(name)
                if (mcp) return { builtin: true, source: 'mcp', isWrite: !mcp.readOnly }
                return { builtin: false }
              },
              executeBatch: executeAgentBatch,
              buildSystem: () =>
                buildAgentSystemPrompt(system, filesRef.current, enabledToolGroups, activeMcpTools, {
                  enabled: enabledToolGroups.includes('image'),
                  defaultModel: defaultImageModel.trim(),
                  models: imageModels,
                  confirmBeforeRun: confirmImageCalls || agentPolicy === 'approve',
                }),
            },
          }
        : {}),
    }
  }

  const changeKey = (value: string) => {
    resetParameters()
    const next = keys.choices.find((k) => String(k.id) === value && k.blocked === null) ?? null
    const nextAvailable = modelsForKey(catalog, next?.group ?? group, next?.allowlist ?? null).map((m) => m.model)
    if (!catalogTrial && model !== '' && catalog.some((m) => m.model === model) && !nextAvailable.includes(model)) setModel('')
    setSavedKeyId(value)
    if (requestedKey !== undefined) {
      onContinue(requestedKey)
      void navigate({ search: { model: requestedModel }, replace: true, resetScroll: false })
    }
  }

  const logRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [away, setAway] = useState(false)
  const toBottom = () => {
    stick.current = true
    setAway(false)
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight })
  }
  useEffect(() => {
    if (stick.current) logRef.current?.scrollTo({ top: logRef.current.scrollHeight })
  }, [chat.turns])

  const startNewSession = (targetMode: PlaygroundMode = mode) => {
    const fresh = createSession(targetMode)
    setSessions((prev) => [fresh, ...prev])
    setActiveSessionId(fresh.id)
    setMode(targetMode)
    chat.replaceTurns([])
    setFiles({})
    setPlan([])
    setSelectedFile(null)
    setDraft('')
    setSessionsOpen(false)
  }

  const switchSession = (session: PlaygroundSession) => {
    setActiveSessionId(session.id)
    setMode(session.mode)
    chat.replaceTurns(session.turns)
    setFiles(session.files)
    setPlan(session.plan)
    setSelectedFile(Object.keys(session.files)[0] ?? null)
    setSessionsOpen(false)
  }

  const collectSessionAssetIds = (sessionFiles: Record<string, WorkspaceFile>, sessionTurns: Turn[]): string[] => {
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

  const deleteSession = (id: string) => {
    setSessions((prev) => {
      const target = prev.find((s) => s.id === id)
      if (target) {
        revokeImageAssets(collectSessionAssetIds(target.files, target.turns))
      }
      const remaining = prev.filter((s) => s.id !== id)
      if (remaining.length === 0) {
        const fresh = createSession(mode)
        setActiveSessionId(fresh.id)
        chat.replaceTurns([])
        setFiles({})
        setPlan([])
        setSelectedFile(null)
        return [fresh]
      }
      if (id === activeSessionId) {
        const next = remaining[0]
        setActiveSessionId(next.id)
        setMode(next.mode)
        chat.replaceTurns(next.turns)
        setFiles(next.files)
        setPlan(next.plan)
        setSelectedFile(Object.keys(next.files)[0] ?? null)
      }
      return remaining
    })
  }

  const clearCurrent = () => {
    revokeImageAssets(collectSessionAssetIds(filesRef.current, chat.turns))
    chat.clear()
    setFiles({})
    setPlan([])
    setSelectedFile(null)
  }

  const exportChat = () => {
    const usageLine = (turn: Turn) =>
      [
        turn.model,
        turn.usage &&
          t('portal:playgroundUsage', {
            prompt: turn.usage.prompt_tokens,
            completion: turn.usage.completion_tokens,
          }),
      ]
        .filter(Boolean)
        .join(' · ')
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
    downloadText(
      `playground-${stamp}.md`,
      conversationMarkdown(chat.turns, {
        title: t('portal:playgroundExportTitle'),
        user: t('portal:playgroundRoleUser'),
        assistant: t('portal:playgroundRoleAssistant'),
        toolCall: t('portal:playgroundExportToolCall'),
        toolResult: t('portal:playgroundExportToolResult'),
        usage: usageLine,
      }),
    )
  }

  const slashMatches = useMemo(() => slashDismissed ? [] : matchSlashCommands(draft), [draft, slashDismissed])
  const safeSlashIndex = slashMatches.length > 0 ? slashIndex % slashMatches.length : 0
  const activeCommand = slashMatches[safeSlashIndex]

  const runSlashCommand = (cmd: SlashCommandId) => {
    setDraft('')
    setSlashIndex(0)
    switch (cmd) {
      case 'agent':
        setMode('agent')
        toast.success(t('portal:agentModeSwitched'))
        break
      case 'chat':
        setMode('chat')
        break
      case 'new':
        startNewSession(mode)
        break
      case 'files':
        setWorkspaceTab('files')
        setWorkspaceOpen(true)
        break
      case 'plan':
        setWorkspaceTab('plan')
        setWorkspaceOpen(true)
        break
      case 'tools':
        setWorkspaceTab('tools')
        setWorkspaceOpen(true)
        break
      case 'export':
        if (chat.turns.length > 0) exportChat()
        break
      case 'clear':
        if (chat.turns.length > 0) confirmClear()
        break
    }
  }

  const confirmClear = () => confirm({
    title: t('portal:playgroundClearTitle'),
    description: t('portal:playgroundClearDesc'),
    confirmLabel: t('portal:playgroundClear'),
    onConfirm: clearCurrent,
  })

  const submit = () => {
    if (activeCommand) {
      runSlashCommand(activeCommand.id)
      return
    }
    if (!paramsOk || chat.busy || draft.trim() === '') return
    chat.send(draft, options())
    setDraft('')
    toBottom()
  }

  const regenerate = () => {
    if (!paramsOk || chat.busy) return
    chat.regenerate(options())
    toBottom()
  }

  const handleAttachFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return
    let added = 0
    let lastPath: string | null = null
    const next = { ...filesRef.current }
    for (const file of Array.from(list)) {
      if (isImageUploadFile(file)) {
        const created = createWorkspaceImageFromFile(file)
        if ('error' in created) {
          if (created.error === 'too_large') toast.error(t('portal:agentImageTooLarge', { name: file.name }))
          else if (created.error === 'unsupported') toast.error(t('portal:agentImageUnsupported', { name: file.name }))
          else toast.error(t('portal:agentFileInvalidPath'))
          continue
        }
        next[created.file.path] = created.file
        lastPath = created.file.path
        added++
        continue
      }
      if (file.size > MAX_ATTACH_BYTES) {
        toast.error(t('portal:agentFileTooLarge', { name: file.name }))
        continue
      }
      const norm = normalizeWorkspacePath(file.name)
      if (!norm) continue
      next[norm] = { path: norm, content: await file.text(), updatedAt: Date.now(), kind: 'text' }
      lastPath = norm
      added++
    }
    if (added > 0) {
      setFiles(next)
      if (lastPath) setSelectedFile(lastPath)
      if (mode !== 'agent') setMode('agent')
      toast.success(t('portal:agentFilesUploaded', { n: added }))
    }
  }

  const toggleToolGroup = (g: AgentToolGroupId) => {
    setEnabledToolGroups((prev) =>
      prev.includes(g) ? prev.filter((item) => item !== g) : [...prev, g],
    )
  }

  const openArtifactFile = (path: string) => {
    setSelectedFile(path)
    setWorkspaceTab('files')
    setWorkspaceOpen(true)
  }

  const telemetry: SessionTelemetry = useMemo(() => {
    let steps = 0
    let toolCallsOk = 0
    let toolCallsErr = 0
    let promptTokens = 0
    let completionTokens = 0
    let cachedTokens = 0
    let costSum = 0
    let hasCost = false
    for (const turn of chat.turns) {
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
          factorOf(turn.group ?? group),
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
  }, [chat.turns, catalog, group, pricing.data])

  const blockedLabel: Record<KeyBlock, string> = {
    disabled: t('portal:playgroundKeyDisabled'),
    expired: t('portal:playgroundKeyExpired'),
    not_saved: t('portal:playgroundKeyNotSaved'),
    unavailable: t('portal:playgroundKeyUnavailable'),
  }
  const keyIssue = keyBlocked
    ? keys.isError ? t('portal:playgroundKeysFailed') : t('portal:playgroundKeyRequired', { id: keyId })
    : keyGone ? t('portal:playgroundKeyGone') : null
  const keyName = selectedKey ? keyLabel(selectedKey) : t('portal:playgroundSessionShort')
  const keyOptions = [
    ...(keyBlocked || keyPending ? [{ value: 'pending', label: t(keyPending ? 'common:loading' : 'portal:playgroundChooseKey'), disabled: true }] : []),
    { value: '', label: t('portal:playgroundKeyLogin') },
    ...keys.choices.map((k) => ({
      value: String(k.id),
      label: `${keyLabel(k)} · ${k.prefix}…${k.blocked ? ` — ${blockedLabel[k.blocked]}` : ''}`,
      disabled: k.blocked !== null,
    })),
  ]
  const starters = [t('portal:playgroundStarter1'), t('portal:playgroundStarter2'), t('portal:playgroundStarter3')]
  const lastAssistant = chat.turns.map((turn) => turn.role).lastIndexOf('assistant')
  const fileCount = Object.keys(files).length
  const planDone = plan.filter((s) => s.status === 'done').length
  const activeStep = plan.find((s) => s.status === 'in_progress')
  const nothingToClear = chat.turns.length === 0 && fileCount === 0 && plan.length === 0
  const workspaceBadgeCount = fileCount + plan.length

  const workspaceElement = (
    <AgentWorkspacePanel
      tab={workspaceTab}
      onTabChange={setWorkspaceTab}
      plan={plan}
      files={files}
      selectedFile={selectedFile}
      onSelectFile={setSelectedFile}
      onUpsertFile={(path, content) => {
        setFiles((prev) => ({ ...prev, [path]: { path, content, updatedAt: Date.now() } }))
      }}
      onDeleteFile={(path) => {
        setFiles((prev) => {
          const next = { ...prev }
          delete next[path]
          return next
        })
        if (selectedFile === path) setSelectedFile(null)
      }}
      onUploadFiles={handleAttachFiles}
      enabledGroups={enabledToolGroups}
      onToggleGroup={toggleToolGroup}
      imageModels={imageModels}
      defaultImageModel={defaultImageModel}
      onDefaultImageModelChange={setDefaultImageModel}
      confirmImageCalls={confirmImageCalls}
      onConfirmImageCallsChange={setConfirmImageCalls}
      mcpEnabled={mcpEnabled}
      onToggleMcp={() => setMcpEnabled((v) => !v)}
      mcpCatalog={mcpQuery.data ?? null}
      mcpLoading={mcpQuery.isFetching}
      mcpError={mcpQuery.isError}
      onRefreshMcp={() => void mcpQuery.refetch()}
      policy={agentPolicy}
      onPolicyChange={setAgentPolicy}
      maxSteps={agentMaxSteps}
      onMaxStepsChange={setAgentMaxSteps}
      telemetry={telemetry}
      locale={locale}
      onClose={() => setWorkspaceOpen(false)}
    />
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      {dialog}
      <h1 className="sr-only">{t('portal:playgroundTitle')}</h1>

      <section className="@container/playground relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b border-border/70 px-2 py-1.5 sm:px-4 @min-[50rem]/playground:grid-cols-[minmax(0,auto)_minmax(16rem,1fr)_auto] @min-[50rem]/playground:py-2">
          <div className="flex min-w-0 max-w-80 items-center">
            <ModelPicker
              value={modelValue}
              available={available}
              catalog={catalog}
              factor={factor}
              locale={locale}
              emptyHint={t('portal:playgroundNoModels')}
              onSelect={changeModel}
            />
          </div>
          <div className="col-span-full row-start-2 flex min-w-0 items-center justify-between gap-2 @min-[50rem]/playground:col-span-1 @min-[50rem]/playground:row-start-1 @min-[50rem]/playground:col-start-2 @min-[50rem]/playground:justify-start">
            <div role="group" data-slot="playground-mode-switch" aria-label={t('portal:agentModeSwitch')}
              className="inline-flex shrink-0 items-center rounded-lg border border-border/80 bg-muted/45 p-0.5">
              {(['chat', 'agent'] as const).map(kind => {
                const Icon = kind === 'chat' ? MessageSquare : Sparkles
                return <button key={kind} type="button" aria-pressed={mode === kind} onClick={() => setMode(kind)}
                  className={cn('inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-md px-2 text-[13px] font-medium transition-colors outline-none focus-visible:outline-2 focus-visible:outline-ring md:min-h-7',
                    mode === kind ? 'bg-card text-primary-ink shadow-xs' : 'text-muted-foreground hover:text-foreground')}>
                  <Icon aria-hidden className="size-3.5 max-[360px]:hidden" />
                  {t(kind === 'chat' ? 'portal:agentModeChat' : 'portal:agentModeAgent')}
                </button>
              })}
            </div>
            <button type="button" data-slot="playground-identity" aria-haspopup="dialog" onClick={() => setConfigOpen(true)}
              className="flex min-h-11 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground outline-none hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-ring md:min-h-8">
              {keyReady ? <>
                {selectedKey && <KeyRound aria-hidden className="size-3.5 shrink-0" />}
                <span className="truncate font-medium text-foreground" title={keyName}>{keyName}</span>
                {effectiveGroup && <span className="max-w-24 shrink-0 truncate tabular-nums max-sm:max-w-[4.5rem]" title={t('portal:playgroundKeyGroup', { group: effectiveGroup })}>· {effectiveGroup}</span>}
              </> : <span>{t(keyPending ? 'common:loading' : 'portal:playgroundChooseKey')}</span>}
            </button>
          </div>

          <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-self-end gap-0.5 @min-[50rem]/playground:col-start-3">
            {(mode === 'agent' || workspaceBadgeCount > 0) && (
              <Tooltip content={t('portal:agentWorkspaceToggle')}>
                <Button
                  type="button"
                  variant={workspaceOpen ? 'secondary' : 'ghost'}
                  size="sm"
                  aria-label={t('portal:agentWorkspaceToggle')}
                  aria-pressed={workspaceOpen}
                  onClick={() => setWorkspaceOpen((v) => !v)}
                  className="h-11 min-w-11 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground md:h-8"
                >
                  <PanelRight aria-hidden className="h-4 w-4" />
                  <span className="hidden md:inline">{t('portal:agentWorkspaceShort')}</span>
                  {workspaceBadgeCount > 0 && (
                    <Badge variant="muted" className="min-h-4 px-1.5 py-0 font-mono text-[10px] tabular-nums">
                      {workspaceBadgeCount}
                    </Badge>
                  )}
                </Button>
              </Tooltip>
            )}
            <div className="hidden items-center gap-0.5 @min-[50rem]/playground:flex">
              <IconButton icon={History} label={t('portal:agentSessionsTitle')} onClick={() => setSessionsOpen(true)} />
              <IconButton icon={FileDown} label={t('portal:playgroundExport')} disabled={!chat.turns.length} onClick={exportChat} />
              <IconButton icon={Eraser} label={t('portal:playgroundClear')} disabled={nothingToClear} onClick={confirmClear} />
            </div>
            <div className="flex @min-[50rem]/playground:hidden">
              <Menu strategy="fixed" trigger={<Button type="button" variant="ghost" size="icon" className={ICON_BUTTON_CLASS} aria-label={t('common:moreActions')}><Ellipsis aria-hidden /></Button>}>
                <MenuItem icon={History} onSelect={() => setSessionsOpen(true)}>{t('portal:agentSessionsTitle')}</MenuItem>
                <MenuItem icon={FileDown} disabled={!chat.turns.length} onSelect={exportChat}>{t('portal:playgroundExport')}</MenuItem>
                <MenuItem icon={Eraser} destructive disabled={nothingToClear} onSelect={confirmClear}>{t('portal:playgroundClear')}</MenuItem>
              </Menu>
            </div>
            <Tooltip content={t('portal:playgroundSettings')}>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('portal:playgroundSettings')}
                aria-expanded={configOpen}
                onClick={() => setConfigOpen(true)}
                className="relative h-11 w-11 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground md:h-8 md:w-8"
              >
                <SlidersHorizontal className="h-4 w-4" />
                {hasCustomSettings && (
                  <span aria-hidden className="absolute top-2 right-2 h-1.5 w-1.5 rounded-full bg-primary md:top-1.5 md:right-1.5" />
                )}
              </Button>
            </Tooltip>
          </div>
        </header>

        {/* 主体：左侧对话与输入，桌面端右侧按需展开 Agent 工作区分栏 */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {/* 活跃计划迷你进度条 */}
            {plan.length > 0 && (
              <button
                type="button"
                data-slot="agent-plan-bar"
                onClick={() => {
                  setWorkspaceTab('plan')
                  setWorkspaceOpen(true)
                }}
                className="flex shrink-0 cursor-pointer items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-4 py-1.5 text-left text-xs transition-colors hover:bg-muted/45"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {activeStep ? (
                    <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin text-primary-ink" />
                  ) : (
                    <CheckCircle2 aria-hidden className="h-3.5 w-3.5 shrink-0 text-success-ink" />
                  )}
                  <span className="truncate font-medium text-foreground">
                    {activeStep ? activeStep.title : t('portal:agentPlanAllDone')}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                  <ListTodo aria-hidden className="h-3.5 w-3.5" />
                  <span>
                    {planDone}/{plan.length}
                  </span>
                </div>
              </button>
            )}

            {/* 对话区：居中单栏阅读宽度 */}
            <div
              ref={logRef}
              onScroll={() => {
                const el = logRef.current
                if (!el) return
                const gap = el.scrollHeight - el.scrollTop - el.clientHeight
                stick.current = gap < 80
                setAway(gap >= 80)
              }}
              className="flex min-h-0 flex-1 flex-col overflow-y-auto"
              aria-live="polite"
            >
              <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-5 px-4 py-6 sm:px-6">
                {chat.turns.length === 0 ? (
                  mode === 'agent' ? (
                    <div
                      data-slot="agent-empty-state"
                      className="m-auto flex w-full max-w-2xl flex-col items-center gap-5 text-center"
                    >
                      <div className="flex flex-col items-center gap-2.5">
                        <span
                          aria-hidden
                          className="flex h-11 w-11 items-center justify-center rounded-xl border border-primary-soft-border bg-primary-subtle text-primary-ink"
                        >
                          <Sparkles className="h-5 w-5" />
                        </span>
                        <div className="space-y-1">
                          <p className="text-base font-semibold tracking-[-0.01em] text-foreground">
                            {t('portal:agentEmptyTitle')}
                          </p>
                          <p className="max-w-lg text-xs leading-5 text-muted-foreground">
                            {t('portal:agentEmptyDesc')}
                          </p>
                        </div>
                        <div className="flex flex-wrap justify-center gap-1.5 pt-0.5">
                          {activeMcpTools.length > 0 && (
                            <Badge variant="info" className="text-[11px]">
                              {t('portal:agentMcpChip', { n: activeMcpTools.length })}
                            </Badge>
                          )}
                          {enabledToolGroups.map((g) => (
                            <Badge key={g} variant="muted" className="text-[11px]">
                              {t(`portal:agentToolGroup_${g}`)}
                            </Badge>
                          ))}
                        </div>
                      </div>

                      {!draft.trim() && <div className="grid w-full grid-cols-1 gap-2.5 text-left sm:grid-cols-2">
                        {[
                          ...(enabledToolGroups.includes('image') &&
                          (imageModels.length > 0 || defaultImageModel.trim() !== '')
                            ? [AGENT_IMAGE_STARTER]
                            : []),
                          ...(mcpEnabled && mcpQuery.data?.hasAdminTools ? AGENT_MCP_OPS_STARTERS : []),
                          ...AGENT_STARTER_TASKS,
                        ].map((task) => (
                          <button
                            key={task.id}
                            type="button"
                            data-agent-starter={task.id}
                            onClick={() => {
                              setDraft(t(task.promptKey))
                              document.getElementById(ids.input)?.focus()
                            }}
                            className="flex cursor-pointer flex-col gap-1.5 rounded-xl border border-border/80 bg-background/60 p-3.5 text-left outline-none transition-[color,background-color,border-color] hover:border-primary/45 hover:bg-primary-subtle/35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[13px] font-medium text-foreground">
                                {t(task.titleKey)}
                              </span>
                              <Badge variant="info" className="min-h-4 shrink-0 px-1.5 py-0 text-[10px]">
                                {t(task.badgeKey)}
                              </Badge>
                            </div>
                            <span className="text-xs leading-5 text-muted-foreground">
                              {t(task.descKey)}
                            </span>
                          </button>
                        ))}
                      </div>}
                    </div>
                  ) : (
                    <div className="m-auto flex w-full max-w-lg flex-col items-center gap-5 text-center">
                      <div className="flex flex-col items-center gap-2.5">
                        <span
                          aria-hidden
                          className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-muted/50 text-foreground/75"
                        >
                          <Bot className="h-5 w-5" />
                        </span>
                        <div className="space-y-1">
                          <p className="text-base font-medium tracking-[-0.01em] text-foreground">
                            {modelEntry?.display_name || modelValue || t('portal:playgroundTitle')}
                          </p>
                          <p className="text-xs text-muted-foreground">{t('portal:playgroundEmpty')}</p>
                        </div>
                      </div>
                      {!draft.trim() && <ul className="grid w-full gap-2" aria-label={t('portal:playgroundStartersLabel')}>
                        {starters.map((starter) => (
                          <li key={starter}>
                            <button
                              type="button"
                              onClick={() => {
                                setDraft(starter)
                                document.getElementById(ids.input)?.focus()
                              }}
                              className="w-full rounded-xl border border-border/80 bg-background/60 px-3.5 py-2.5 text-left text-[13px] text-foreground/85 outline-none transition-[color,background-color,border-color] hover:border-foreground/15 hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                            >
                              {starter}
                            </button>
                          </li>
                        ))}
                      </ul>}
                      <button
                        type="button"
                        onClick={() => setMode('agent')}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-primary-soft-border bg-primary-subtle px-3 py-1.5 text-xs font-medium text-primary-ink transition-colors hover:bg-primary-soft"
                      >
                        <Sparkles aria-hidden className="h-3.5 w-3.5" />
                        {t('portal:agentTryCallout')}
                      </button>
                    </div>
                  )
                ) : (
                  chat.turns.map((turn, index) => (
                    <TurnBubble
                      key={turn.id}
                      turn={turn}
                      locale={locale}
                      cost={
                        turn.role === 'assistant'
                          ? estimateCost(
                              catalog.find((m) => m.model === turn.requested),
                              factorOf(turn.group ?? group),
                              turn.usage,
                            )
                          : null
                      }
                      onRegenerate={index === lastAssistant && !chat.busy && paramsOk ? regenerate : undefined}
                      onToolResults={
                        index === lastAssistant && !chat.busy && paramsOk
                          ? (results) => {
                              chat.submitToolResults(turn.id, results, options())
                              toBottom()
                            }
                          : undefined
                      }
                      onApproveTools={
                        index === lastAssistant && !chat.busy && paramsOk && mode === 'agent'
                          ? (manual) => {
                              void chat.approveToolCalls(turn.id, options(), manual)
                              toBottom()
                            }
                          : undefined
                      }
                      onOpenArtifact={openArtifactFile}
                    />
                  ))
                )}
              </div>
            </div>

            {away && chat.turns.length > 0 && (
              <button
                type="button"
                onClick={toBottom}
                aria-label={t('portal:playgroundJumpLatest')}
                className="absolute bottom-28 left-1/2 inline-flex h-8 -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-card px-3 text-xs text-muted-foreground shadow-popover outline-none transition-[color,background-color,border-color] hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                <ArrowDown aria-hidden className="h-3.5 w-3.5" />
                {t('portal:playgroundJumpLatest')}
              </button>
            )}

            {/* 底部一体化圆角输入框 + Agent 运行态栏 + 斜杠命令面板 */}
            <div className="shrink-0 px-3 pt-2 pb-3 sm:px-6 sm:pb-4">
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
                {chat.agentState.active && (
                  <div
                    role="status"
                    data-slot="agent-run-banner"
                    className="flex items-center justify-between gap-2 rounded-xl border border-primary-soft-border bg-primary-subtle px-3 py-1.5 text-xs text-primary-ink"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      <span className="truncate font-medium">
                        {chat.agentState.runningTool
                          ? t('portal:agentStatusRunningTool', {
                              step: chat.agentState.step,
                              max: chat.agentState.maxSteps,
                              tool: chat.agentState.runningTool,
                            })
                          : t('portal:agentStatusThinking', {
                              step: chat.agentState.step,
                              max: chat.agentState.maxSteps,
                            })}
                      </span>
                    </div>
                  </div>
                )}

                {chat.agentState.hitStepLimit && !chat.busy && (
                  <div
                    role="status"
                    data-slot="agent-step-limit"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning-soft-border bg-warning-soft px-3 py-2 text-xs text-warning-ink"
                  >
                    <span>{t('portal:agentStepLimitNotice', { n: chat.agentState.maxSteps })}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="bg-card text-foreground"
                      disabled={!paramsOk}
                      onClick={() => {
                        chat.continueAgent(options())
                        toBottom()
                      }}
                    >
                      <Play className="h-3 w-3" />
                      {t('portal:agentContinue')}
                    </Button>
                  </div>
                )}

                {(keyIssue || modelDenied || trialFailure || toolsParsed.error !== null || noModel || paramsInvalid) && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-warning-ink" role="status">
                    {keyIssue && <span>{keyIssue}</span>}
                    {keyBlocked && <button type="button" onClick={() => setConfigOpen(true)} className="font-medium underline underline-offset-2 max-md:min-h-11">{t('portal:playgroundChooseKey')}</button>}
                    {keyBlocked && keys.isError && <Button type="button" size="sm" variant="outline" onClick={() => void keys.refetch()}>{t('common:retry')}</Button>}
                    {trialFailure && <><span>{t('portal:playgroundTrialFailed')}</span>
                      <Button type="button" size="sm" variant="outline" onClick={() => void (pricing.isError ? pricing : parameters).refetch()}>{t('common:retry')}</Button></>}
                    {modelDenied && <span>{t(catalogTrial ? 'portal:playgroundTrialDenied' : 'portal:playgroundModelDenied')}</span>}
                    {noModel && <span>{t('portal:playgroundNeedModel')}</span>}
                    {paramsInvalid && (
                      <button
                        type="button"
                        className="rounded-sm underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                        onClick={() => setConfigOpen(true)}
                      >
                        {t('portal:playgroundParamsInvalid')}
                      </button>
                    )}
                    {toolsParsed.error !== null && (
                      <button
                        type="button"
                        className="rounded-sm underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                        onClick={() => setConfigOpen(true)}
                      >
                        {t(toolsParsed.error === 'syntax' ? 'portal:playgroundToolsSyntax' : 'portal:playgroundToolsShape')}
                      </button>
                    )}
                  </div>
                )}

                {slashMatches.length > 0 && (
                  <SlashCommandMenu
                    commands={slashMatches}
                    selectedIndex={safeSlashIndex}
                    onSelect={runSlashCommand}
                  />
                )}

                <form
                  className="rounded-2xl border border-input bg-background/60 shadow-card transition-[border-color,background-color] focus-within:border-primary focus-within:bg-card focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-primary/45"
                  onSubmit={(e) => {
                    e.preventDefault()
                    submit()
                  }}
                >
                  {fileCount > 0 && mode === 'agent' && (
                    <div className="flex flex-wrap items-center gap-1.5 border-b border-border/50 px-3 py-2">
                      {Object.keys(files)
                        .sort()
                        .slice(0, 6)
                        .map((path) => (
                          <button
                            key={path}
                            type="button"
                            onClick={() => openArtifactFile(path)}
                            className="inline-flex max-w-44 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground/85 hover:bg-muted"
                          >
                            {files[path]?.kind === 'image' ? (
                              <ImageIcon aria-hidden className="h-3 w-3 shrink-0 text-primary-ink" />
                            ) : (
                              <FileCode2 aria-hidden className="h-3 w-3 shrink-0 text-primary-ink" />
                            )}
                            <span className="truncate">{path}</span>
                          </button>
                        ))}
                      {fileCount > 6 && (
                        <button
                          type="button"
                          onClick={() => {
                            setWorkspaceTab('files')
                            setWorkspaceOpen(true)
                          }}
                          className="cursor-pointer rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                        >
                          +{fileCount - 6}
                        </button>
                      )}
                    </div>
                  )}

                  <textarea
                    id={ids.input}
                    rows={2}
                    className="block max-h-48 min-h-14 w-full resize-none overflow-y-auto bg-transparent px-4 pt-3 pb-1.5 font-sans text-base leading-6 text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground md:text-sm"
                    value={draft}
                    placeholder={
                      mode === 'agent'
                        ? t('portal:agentInputPlaceholder')
                        : t('portal:playgroundInputPlaceholder')
                    }
                    aria-label={t('portal:playgroundInputPlaceholder')}
                    onChange={(e) => {
                      setDraft(e.target.value)
                      setSlashDismissed(false)
                      setSlashIndex(0)
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                      if (activeCommand) {
                        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                          e.preventDefault()
                          const step = e.key === 'ArrowDown' ? 1 : -1
                          setSlashIndex(i => (i + step + slashMatches.length) % slashMatches.length)
                          return
                        }
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          setSlashDismissed(true)
                          return
                        }
                        if (e.key === 'Tab' && !e.shiftKey) {
                          e.preventDefault()
                          submit()
                          return
                        }
                      }
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        submit()
                      }
                    }}
                  />
                  <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-2.5">
                    <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                      <Tooltip content={t('portal:agentAttachFile')}>
                        <button
                          type="button"
                          aria-label={t('portal:agentAttachFile')}
                          onClick={() => attachInputRef.current?.click()}
                          className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary/70"
                        >
                          <Paperclip className="h-3.5 w-3.5" />
                        </button>
                      </Tooltip>
                      <input
                        ref={attachInputRef}
                        type="file"
                        multiple
                        accept=".txt,.md,.markdown,.json,.csv,.html,.htm,.svg,.js,.ts,.tsx,.jsx,.py,.rs,.go,.yaml,.yml,.toml,.sql,.css,.sh,.png,.jpg,.jpeg,.webp,.gif,image/png,image/jpeg,image/webp,image/gif"
                        className="hidden"
                        onChange={(e) => {
                          void handleAttachFiles(e.target.files)
                          e.target.value = ''
                        }}
                      />
                      {modelValue && <span className="truncate font-mono">{modelValue}</span>}
                      {mode === 'agent' && (
                        <button
                          type="button"
                          onClick={() => {
                            setWorkspaceTab('tools')
                            setWorkspaceOpen(true)
                          }}
                          className="hidden shrink-0 cursor-pointer items-center gap-1 rounded-md bg-primary-subtle px-1.5 py-0.5 text-[11px] text-primary-ink transition-colors hover:bg-primary-soft sm:inline-flex"
                        >
                          <Wrench aria-hidden className="h-3 w-3" />
                          <span>
                            {activeMcpTools.length > 0
                              ? t('portal:agentToolsSummaryWithMcp', {
                                  n: enabledToolGroups.length,
                                  mcp: activeMcpTools.length,
                                  policy:
                                    agentPolicy === 'auto'
                                      ? t('portal:agentPolicyAutoShort')
                                      : t('portal:agentPolicyApproveShort'),
                                })
                              : t('portal:agentToolsSummaryChip', {
                                  n: enabledToolGroups.length,
                                  policy:
                                    agentPolicy === 'auto'
                                      ? t('portal:agentPolicyAutoShort')
                                      : t('portal:agentPolicyApproveShort'),
                                })}
                          </span>
                        </button>
                      )}
                      {hasCustomSettings && (
                        <button
                          type="button"
                          onClick={() => setConfigOpen(true)}
                          className="shrink-0 rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-muted-foreground outline-none transition-[color,background-color] hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                        >
                          {t('portal:playgroundCustomized')}
                        </button>
                      )}
                    </div>
                    {chat.busy ? (
                      <Button type="button" variant="outline" size="sm" className="h-8 rounded-xl px-3" onClick={chat.stop}>
                        <Square className="h-3.5 w-3.5" />
                        {t('portal:playgroundStop')}
                      </Button>
                    ) : (
                      <Button type="submit" size="sm" className="h-8 max-w-full rounded-xl px-3.5" disabled={!activeCommand && (!paramsOk || draft.trim() === '')}>
                        {activeCommand ? <Play className="h-3.5 w-3.5" /> : <Send className="h-3.5 w-3.5" />}
                        {activeCommand ? t('portal:playgroundRunCommand', { command: activeCommand.command }) : t('portal:playgroundSend')}
                      </Button>
                    )}
                  </div>
                </form>
              </div>
            </div>
          </div>

          {/* 桌面端右侧 Agent 工作区分栏 */}
          {isDesktop && workspaceOpen && (
            <div className="hidden w-[380px] shrink-0 border-l border-border/70 lg:flex lg:flex-col xl:w-[420px]">
              {workspaceElement}
            </div>
          )}
        </div>
      </section>

      {/* 窄屏 Agent 工作区抽屉 */}
      {!isDesktop && (
        <Drawer
          open={workspaceOpen}
          onClose={() => setWorkspaceOpen(false)}
          title={t('portal:agentWorkspaceTitle')}
          size="lg"
        >
          {workspaceElement}
        </Drawer>
      )}

      {/* 多会话线程抽屉 */}
      <Drawer
        open={sessionsOpen}
        onClose={() => setSessionsOpen(false)}
        title={t('portal:agentSessionsTitle')}
        description={t('portal:agentSessionsDesc')}
        size="md"
      >
        <div data-slot="agent-sessions-drawer" className="flex flex-col gap-3">
          <Button type="button" size="sm" className="w-full" onClick={() => startNewSession(mode)}>
            <Plus className="h-3.5 w-3.5" />
            {t('portal:agentSessionNew')}
          </Button>
          <ul className="flex flex-col gap-1.5">
            {sessions.map((s) => {
              const active = s.id === activeSessionId
              const fCount = Object.keys(s.files).length
              return (
                <li
                  key={s.id}
                  className={cn(
                    'flex items-center gap-2 rounded-xl border p-2.5 transition-colors',
                    active
                      ? 'border-primary/50 bg-primary-subtle'
                      : 'border-border/80 bg-card hover:bg-muted/35',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => switchSession(s)}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left"
                  >
                    <div className="flex items-center gap-1.5">
                      <Badge variant={s.mode === 'agent' ? 'info' : 'muted'} className="min-h-4 px-1.5 py-0 text-[10px]">
                        {s.mode === 'agent' ? t('portal:agentModeAgent') : t('portal:agentModeChat')}
                      </Badge>
                      <span className="truncate text-xs font-medium text-foreground">
                        {s.title || t('portal:agentSessionUntitled')}
                      </span>
                    </div>
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      {t('portal:agentSessionMeta', { turns: s.turns.length, files: fCount })}
                    </span>
                  </button>
                  <IconButton
                    icon={Trash2}
                    label={t('common:delete')}
                    variant="destructive"
                    onClick={() => deleteSession(s.id)}
                  />
                </li>
              )
            })}
          </ul>
        </div>
      </Drawer>

      {/* 高级设置抽屉：保持完整密钥、自定义模型 ID、系统提示词、工具定义、采样参数与预设能力 */}
      <Drawer
        open={configOpen}
        onClose={() => setConfigOpen(false)}
        title={t('portal:playgroundSettings')}
        description={t('portal:playgroundDesc')}
        size="md"
      >
        <div className="form-sections">
          <FieldGroup title={t('portal:playgroundSectionModel')}>
            <Field label={t('portal:playgroundKey')} htmlFor={ids.key} hint={t('portal:playgroundKeyHint')}>
              <Select id={ids.key} className="w-full" value={keyReady ? String(selectedKey?.id ?? '') : 'pending'} options={keyOptions} onChange={changeKey} />
            </Field>
            {selectedKey && (
              <div className="-mt-1 flex flex-wrap gap-1" data-slot="playground-key-info">
                <Badge variant="muted">{t('portal:playgroundKeyGroup', { group: effectiveGroup || '—' })}</Badge>
                <Badge variant="muted">
                  {selectedKey.allowlist === null
                    ? t('portal:playgroundKeyNoAllowlist')
                    : t('portal:playgroundKeyAllowlist', { n: selectedKey.allowlist.length })}
                </Badge>
                {selectedKey.quotaLeftMicro !== null && (
                  <Badge variant="muted">
                    {t('portal:playgroundKeyQuotaLeft', { amount: formatMoney(selectedKey.quotaLeftMicro, locale) })}
                  </Badge>
                )}
              </div>
            )}
            {keyIssue && <p className="-mt-1 text-xs text-warning-ink">{keyIssue}</p>}
            {keys.choices.some((k) => k.blocked === 'not_saved') && (
              <p className="-mt-1 text-xs text-muted-foreground">{t('portal:playgroundKeyNotSavedHint')}</p>
            )}

            <Field
              label={t('portal:guideModel')}
              htmlFor={ids.model}
              hint={pricing.isSuccess && available.length === 0 ? t('portal:playgroundNoModels') : t('portal:playgroundModelHint')}
            >
              <Input
                id={ids.model}
                list={ids.list}
                value={modelValue}
                spellCheck={false}
                placeholder={t('portal:guideModelPlaceholder')}
                onChange={(e) => changeModel(e.target.value)}
              />
              <datalist id={ids.list}>
                {available.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </Field>
            {modelEntry ? (
              <ModelInfo model={modelEntry} factor={factor} />
            ) : (
              pricing.isSuccess &&
              modelValue.trim() !== '' && (
                <p className="-mt-1 text-xs text-warning-ink">{t('portal:playgroundModelUnlisted')}</p>
              )
            )}
            {modelDenied && (
              <p className="-mt-1 text-xs text-warning-ink" role="status">
                {t('portal:playgroundModelDenied')}
              </p>
            )}
          </FieldGroup>

          <FieldGroup title={t('portal:playgroundSectionPrompt')}>
            <Field label={t('portal:playgroundSystem')} htmlFor={ids.system}>
              <Textarea
                id={ids.system}
                rows={4}
                className="font-sans"
                value={system}
                placeholder={t('portal:playgroundSystemPlaceholder')}
                onChange={(e) => setSystem(e.target.value)}
              />
            </Field>
            <details open={toolsOpen} data-slot="playground-tools" className="config-disclosure border-b border-border">
              <summary
                className="flex-wrap gap-y-1"
                onClick={event => {
                  event.preventDefault()
                  setToolsOpen(open => !open)
                }}
              >
                <span>{t('portal:playgroundTools')}</span>
                {toolsParsed.tools !== null && (
                  <span className="text-xs font-normal text-muted-foreground tabular-nums">{t('portal:playgroundToolsCount', { n: toolsParsed.tools.length })}</span>
                )}
                {!toolsOpen && toolsParsed.error && <span className="text-xs font-normal text-destructive-ink">
                  {t(toolsParsed.error === 'syntax' ? 'portal:playgroundToolsSyntax' : 'portal:playgroundToolsShape')}
                </span>}
              </summary>
              <div className="flex min-w-0 flex-col gap-2">
                <Field
                  label={t('portal:playgroundToolsJson')}
                  htmlFor={ids.tools}
                  hint={t('portal:playgroundToolsHint')}
                  error={
                    toolsParsed.error === null
                      ? null
                      : t(toolsParsed.error === 'syntax' ? 'portal:playgroundToolsSyntax' : 'portal:playgroundToolsShape')
                  }
                >
                  <Textarea
                    id={ids.tools}
                    rows={7}
                    spellCheck={false}
                    value={tools}
                    aria-invalid={toolsParsed.error !== null}
                    placeholder='[{"type":"function","function":{"name":"get_weather","parameters":{}}}]'
                    onChange={(e) => setTools(e.target.value)}
                  />
                </Field>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => setTools(EXAMPLE_TOOLS)}>
                    {t('portal:playgroundToolsExample')}
                  </Button>
                  <Button type="button" variant="ghost" size="sm" disabled={tools === ''} onClick={() => setTools('')}>
                    {t('portal:playgroundToolsClear')}
                  </Button>
                </div>
              </div>
            </details>
          </FieldGroup>

          <FieldGroup title={t('portal:playgroundSectionParams')}>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-2.5 text-xs text-muted-foreground" role="status">
              <span>
                {parameters.isFetching
                  ? t('portal:playgroundParametersLoading')
                  : parameters.isError
                    ? t('portal:playgroundParametersUnavailable')
                    : profile.known
                      ? t('portal:playgroundParametersAuto')
                      : t('portal:playgroundParametersUnknown')}
              </span>
              {(temperature !== '' || topP !== '' || maxTokens !== '' || reasoningEffort !== '' || thinkingBudget !== '') && (
                <Button type="button" variant="ghost" size="xs" className="shrink-0" onClick={resetParameters}>
                  <RotateCcw className="h-3 w-3" />
                  {t('portal:playgroundResetParams')}
                </Button>
              )}
            </div>
            {profile.efforts.length > 0 && (
              <Field label={t('portal:playgroundEffort')} htmlFor={ids.effort} hint={t('portal:playgroundEffortHint')}>
                <Select
                  id={ids.effort}
                  className="w-full"
                  value={effortValue}
                  onChange={setReasoningEffort}
                  options={[
                    { value: '', label: t('portal:playgroundFollowModel', { level: profile.default_effort ?? '—' }) },
                    ...profile.efforts.map((e) => ({
                      value: e,
                      label: t(`portal:playgroundEffort_${e}`, { defaultValue: e }),
                    })),
                  ]}
                />
              </Field>
            )}
            {profile.budget_min !== null && (
              <Field
                label={t('portal:playgroundThinkingBudget')}
                htmlFor={ids.budget}
                hint={t('portal:playgroundBudgetHint')}
                error={budgetOk ? null : t('portal:playgroundBudgetRange', { min: profile.budget_min, max: profile.budget_max })}
              >
                <Input
                  id={ids.budget}
                  inputMode="numeric"
                  value={thinkingBudget}
                  placeholder={t('portal:playgroundAuto')}
                  aria-invalid={!budgetOk}
                  onChange={(e) => setThinkingBudget(e.target.value)}
                />
              </Field>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Field label="temperature" htmlFor={ids.temp} error={tempOk ? null : t('portal:playgroundRange', { min: 0, max: profile.temperature_max })}>
                <Input
                  id={ids.temp}
                  inputMode="decimal"
                  disabled={!tempEnabled}
                  value={tempEnabled ? temperature : ''}
                  placeholder={tempEnabled ? t('portal:playgroundAuto') : t('portal:playgroundParameterManaged')}
                  aria-invalid={!tempOk}
                  onChange={(e) => setTemperature(e.target.value)}
                />
              </Field>
              <Field label="top_p" htmlFor={ids.topP} error={topPOk ? null : t('portal:playgroundRange', { min: 0, max: 1 })}>
                <Input
                  id={ids.topP}
                  inputMode="decimal"
                  disabled={!topPEnabled}
                  value={topPEnabled ? topP : ''}
                  placeholder={topPEnabled ? t('portal:playgroundAuto') : t('portal:playgroundParameterManaged')}
                  aria-invalid={!topPOk}
                  onChange={(e) => setTopP(e.target.value)}
                />
              </Field>
              <Field className="col-span-2" label={t('portal:playgroundOutputCap')} htmlFor={ids.max} error={maxOk ? null : t('portal:playgroundPositiveInt')}>
                <Input
                  id={ids.max}
                  inputMode="numeric"
                  value={maxTokens}
                  placeholder={t('portal:playgroundAuto')}
                  aria-invalid={!maxOk}
                  onChange={(e) => setMaxTokens(e.target.value)}
                />
              </Field>
            </div>
          </FieldGroup>

          <FieldGroup title={t('portal:playgroundPresets')}>
            <div className="flex items-end gap-2">
              <Field label={t('portal:playgroundPresetName')} htmlFor={ids.preset} className="flex-1">
                <Input
                  id={ids.preset}
                  value={presetName}
                  placeholder={t('portal:playgroundPresetPlaceholder')}
                  onChange={(e) => setPresetName(e.target.value)}
                />
              </Field>
              <Button
                variant="outline"
                size="sm"
                disabled={userId === undefined || currentPreset() === null}
                onClick={() => {
                  const p = currentPreset()
                  if (userId !== undefined && p) {
                    upsertPreset(userId, p)
                    toast.success(t('portal:playgroundPresetSaved', { name: p.name }))
                  }
                }}
              >
                <Save className="h-3.5 w-3.5" />
                {t('common:save')}
              </Button>
            </div>
            {userPresets.length > 0 && (
              <ul className="flex flex-col gap-1">
                {userPresets.map((p) => (
                  <li key={p.name} className="flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1">
                    <button
                      type="button"
                      title={`${p.name} · ${p.model}`}
                      className="min-w-0 flex-1 truncate rounded-sm text-left text-sm outline-none hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                      onClick={() => {
                        applyPreset(p)
                        toast.success(t('portal:playgroundPresetApplied', { name: p.name }))
                      }}
                    >
                      {p.name}
                      <span className="ml-2 font-mono text-xs text-muted-foreground">{p.model}</span>
                    </button>
                    <IconButton
                      icon={Trash2}
                      label={t('common:delete')}
                      variant="destructive"
                      onClick={() => userId !== undefined && removePreset(userId, p.name)}
                    />
                  </li>
                ))}
              </ul>
            )}
            {(sitePresets.data?.data.length ?? 0) > 0 && (
              <>
                <span className="mt-1 text-xs font-medium text-muted-foreground">{t('portal:playgroundSitePresets')}</span>
                <ul className="flex flex-col gap-1">
                  {sitePresets.data?.data.map((p) => (
                    <li key={p.name} className="flex items-center gap-1 rounded-md border border-dashed border-border bg-card px-2 py-1">
                      <span className="min-w-0 flex-1 truncate text-sm" title={`${p.name} · ${p.model}`}>
                        {p.name}
                        <span className="ml-2 font-mono text-xs text-muted-foreground">{p.model}</span>
                      </span>
                      <IconButton
                        icon={Download}
                        label={t('portal:playgroundImport')}
                        onClick={() => {
                          const local = fromSitePreset(p)
                          applyPreset(local)
                          if (userId !== undefined) upsertPreset(userId, local)
                          toast.success(t('portal:playgroundImported', { name: p.name }))
                        }}
                      />
                    </li>
                  ))}
                </ul>
              </>
            )}
          </FieldGroup>
        </div>
      </Drawer>
    </div>
  )
}

/// 一条消息气泡。流式时只有最后一条的 `turn` 引用在变；其余气泡（以及打字时的整页重渲染）直接跳过。
const TurnBubble = memo(function TurnBubble({
  turn,
  locale,
  cost,
  onRegenerate,
  onToolResults,
  onApproveTools,
  onOpenArtifact,
}: {
  turn: Turn
  locale: string
  cost: number | null
  onRegenerate?: () => void
  onToolResults?: (results: Record<string, string>) => void
  onApproveTools?: (manualOverrides: Record<string, string>) => void
  onOpenArtifact?: (path: string) => void
}) {
  const { t } = useTranslation()
  if (turn.role === 'user') {
    return (
      <div className="flex justify-end" data-role="user">
        <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-sm bg-muted px-4 py-2.5 text-sm leading-6 text-foreground [overflow-wrap:anywhere]">
          {turn.content}
        </div>
      </div>
    )
  }
  const done = !turn.streaming && turn.error === undefined
  const speed = turn.usage ? outputSpeed(turn.usage.completion_tokens, turn.ttftMs, turn.durationMs) : null
  return (
    <div className="flex items-start gap-3" data-role="assistant">
      <span
        aria-hidden
        className={cn(
          'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border',
          turn.agentStep
            ? 'border-primary-soft-border bg-primary-subtle text-primary-ink'
            : 'border-border bg-muted/40 text-foreground/75',
        )}
      >
        {turn.agentStep ? <Sparkles className="h-3.5 w-3.5" /> : <Bot className="h-3.5 w-3.5" />}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="min-w-0 text-sm leading-6 text-foreground">
          {turn.reasoning !== undefined && turn.reasoning !== '' && (
            <details className="config-disclosure mb-2.5 text-xs text-muted-foreground">
              <summary>{t('portal:playgroundReasoning')}</summary>
              <div className="leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.reasoning}</div>
            </details>
          )}
          {turn.content !== '' && <Markdown source={turn.content} />}
          {turn.toolCalls !== undefined && turn.toolCalls.length > 0 && (
            <ToolCallList
              calls={turn.toolCalls}
              streaming={turn.streaming === true}
              onSubmit={onToolResults}
              onApprove={onApproveTools}
              onOpenArtifact={onOpenArtifact}
            />
          )}
          {done && turn.content === '' && (!turn.toolCalls || turn.toolCalls.length === 0) && (
            <p className="text-xs italic text-muted-foreground">{t('portal:playgroundStopped')}</p>
          )}
          {turn.streaming && (
            <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-current align-text-bottom" aria-hidden />
          )}
          {turn.error !== undefined && (
            <div
              className="mt-1.5 flex flex-wrap items-start justify-between gap-2 rounded-lg border border-destructive-subtle-border bg-destructive-subtle px-3 py-2 text-xs text-destructive-ink"
              role="alert"
            >
              <div className="min-w-0 flex-1">
                {describeError(new ApiError(turn.error.status, turn.error.code, turn.error.param))}
                {turn.error.message && <span className="mt-1 block whitespace-pre-wrap">{turn.error.message}</span>}
              </div>
              {onRegenerate && (
                <Button type="button" size="xs" variant="outline" onClick={onRegenerate} className="shrink-0 bg-card text-foreground">
                  <RotateCcw className="h-3 w-3" />
                  {t('portal:playgroundRetry')}
                </Button>
              )}
            </div>
          )}
        </div>
        {(done || turn.error !== undefined) && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
            {turn.agentStep !== undefined && (
              <Badge variant="info" className="min-h-4 px-1.5 py-0 font-mono text-[10px]">
                {t('portal:agentStepBadge', { n: turn.agentStep })}
              </Badge>
            )}
            {turn.via && <Badge variant="outline">{t('portal:playgroundVia', { name: turn.via })}</Badge>}
            {done && turn.model && <span className="font-mono text-foreground/75">{turn.model}</span>}
            {done && turn.usage && (
              <span>
                {t('portal:playgroundUsage', {
                  prompt: formatCount(turn.usage.prompt_tokens, locale),
                  completion: formatCount(turn.usage.completion_tokens, locale),
                })}
                {turn.usage.cached_tokens > 0 &&
                  ` · ${t('portal:playgroundCached', { n: formatCount(turn.usage.cached_tokens, locale) })}`}
              </span>
            )}
            {done && turn.ttftMs !== undefined && (
              <span title={t('portal:playgroundTtftHint')}>
                {t('portal:playgroundTtft', { time: formatDuration(turn.ttftMs) })}
              </span>
            )}
            {done && speed !== null && (
              <span>{t('portal:playgroundSpeed', { n: speed.toFixed(speed >= 100 ? 0 : 1) })}</span>
            )}
            {done && cost !== null && (
              <span title={t('portal:playgroundCostHint')}>
                {t('portal:playgroundCost', { cost: formatMoneyAggregate(cost, locale, true) })}
              </span>
            )}
            <span className="ml-auto flex items-center gap-0.5">
              {done && turn.content !== '' && (
                <CopyButton value={turn.content} label={t('portal:playgroundCopyReply')} size="xs" />
              )}
              {onRegenerate && turn.error === undefined && (
                <IconButton icon={RotateCcw} label={t('portal:playgroundRegenerate')} onClick={onRegenerate} className="h-6 w-6" />
              )}
            </span>
          </div>
        )}
      </div>
    </div>
  )
})
