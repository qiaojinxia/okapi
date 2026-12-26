import { useQuery } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { ArrowDown, CheckCircle2, ListTodo, Loader2 } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { pickImageModels, revokeImageAssets } from './agent-images'
import { discoverMcpTools } from './agent-mcp'
import {
  createSession,
  deriveSessionTitle,
  readSessions,
  writeSessions,
  type PlaygroundMode,
  type PlaygroundSession,
} from './agent-sessions'
import {
  ALL_AGENT_TOOL_GROUPS,
  type AgentPlanStep,
  type AgentToolGroupId,
  type BuiltinToolExecResult,
  type WorkspaceFile,
} from './agent-tools'
import type { WorkspaceTab } from './AgentWorkspacePanel'
import { estimateCost } from './cost'
import { conversationMarkdown, downloadText } from './export'
import { modelsForKey, usePlaygroundKeys, type KeyChoice } from './keys'
import { DEFAULT_PARAMETERS, loadParameters, samplingAllowed } from './parameters'
import {
  buildSendOptions,
  collectSessionAssetIds,
  computeSessionTelemetry,
  readAttachedFiles,
  runAgentToolBatch,
} from './playground-helpers'
import { PlaygroundComposer, type PlaygroundComposerHandle } from './PlaygroundComposer'
import { PlaygroundEmptyState } from './PlaygroundEmptyState'
import { PlaygroundHeader } from './PlaygroundHeader'
import { PlaygroundSessionsDrawer } from './PlaygroundSessionsDrawer'
import { PlaygroundSettingsDrawer } from './PlaygroundSettingsDrawer'
import { DEFAULT_TEMPERATURE, DEFAULT_TOP_P, type Preset } from './presets'
import { readSettings, writeSettings, type AgentExecutionPolicy } from './settings'
import type { SlashCommandId } from './SlashCommandMenu'
import { parseTools } from './tools'
import { TurnBubble } from './TurnBubble'
import { readTurns, useChatStream, type ToolCall, type Turn } from './use-chat-stream'
import { useConfirm } from '@/components/ui/confirm'
import { Drawer } from '@/components/ui/drawer'
import { ErrorState, LoadingState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { nonnegative } from '@/features/public-pricing/catalog-data'
import { loadCatalog } from '@/features/public-pricing/catalog-loader'
import { chatEndpointsFor } from '@/features/public-pricing/request-examples'
import { useMe } from '@/hooks/use-auth'
import { getKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'

const routeApi = getRouteApi('/portal/playground')

// Agent 工作区面板（文件预览 / 计划 / 工具 / MCP）只在展开时下载，避免 Chat 首屏背负其体积。
const AgentWorkspacePanel = lazy(() =>
  import('./AgentWorkspacePanel').then((mod) => ({ default: mod.AgentWorkspacePanel })),
)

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
  const inputId = useId()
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
  const [configOpen, setConfigOpen] = useState(false)
  const [hasDraft, setHasDraft] = useState(false)
  const composerRef = useRef<PlaygroundComposerHandle>(null)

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
  const toolsParsed = useMemo(() => parseTools(tools), [tools])
  const navigate = routeApi.useNavigate()
  const [savedKeyId, setSavedKeyId] = useState(() => (catalogTrial ? readSettings(userId) : saved)?.keyId ?? '')
  const keyId = requestedKey === undefined ? savedKeyId : String(requestedKey)

  // 模型候选：本分组可用（模型广场与接入指南同口径），允许手输——目录缓存可能落后于站长刚加的模型
  const pricing = useQuery({
    queryKey: qk.playgroundCatalog(userId),
    queryFn: () => loadCatalog(getKey() ?? ''),
    enabled: userId !== undefined,
    staleTime: 60_000,
  })
  const catalog = pricing.data?.models ?? []
  const catalogByModel = useMemo(
    () => new Map(catalog.map((item) => [item.model, item])),
    [catalog],
  )
  const keys = usePlaygroundKeys()
  const selectedKey = keys.choices.find((k) => String(k.id) === keyId && k.blocked === null) ?? null
  const strictKey = requestedKey !== undefined || (catalogTrial && keyId !== '')
  const keyPending = keyId !== '' && (keys.isPending || (strictKey && keys.isFetching))
  const keyGone = keyId !== '' && !keyPending && selectedKey === null
  const keyBlocked = strictKey && (keyGone || keys.isError)
  const keyReady = !keyPending && !keyBlocked
  const effectiveGroup = selectedKey?.group ?? group
  const available = useMemo(
    () =>
      modelsForKey(catalog, effectiveGroup, selectedKey?.allowlist ?? null)
        .map((m) => m.model)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    [catalog, effectiveGroup, selectedKey?.allowlist],
  )
  const imageModels = useMemo(
    () => pickImageModels(catalog, available).map((m) => m.model),
    [catalog, available],
  )
  const modelValue = model !== '' ? model : (available[0] ?? '')
  const factorOf = useCallback(
    (code: string) => (code ? nonnegative(pricing.data?.groups.find((g) => g.code === code)?.ratio) : 1),
    [pricing.data],
  )
  const factor = factorOf(effectiveGroup)
  const modelEntry = catalogByModel.get(modelValue.trim())
  const catalogReady = pricing.isSuccess && !pricing.isFetching
  const modelDenied = catalogTrial
    ? keyReady && catalogReady && (!available.includes(modelValue.trim()) || chatEndpointsFor(modelEntry, effectiveGroup)?.length === 0)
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
    modelReady &&
    (!catalogTrial || parameters.isSuccess) &&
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
  }

  const keyLabel = (k: KeyChoice) => k.name || t('flow:unnamed_api_key')

  const executeAgentBatch = useCallback(
    async (calls: ToolCall[], signal: AbortSignal): Promise<Record<string, BuiltinToolExecResult>> => {
      const outcome = await runAgentToolBatch(
        calls,
        {
          files: filesRef.current,
          plan: planRef.current,
          catalog,
          availableModels: available,
          effectiveGroup,
          factor,
          enabledToolGroups,
          selectedKeyId: selectedKey?.id ?? null,
          defaultImageModel,
          imageModels,
          mcpToolMap,
        },
        signal,
      )
      if (outcome.filesChanged) {
        setFiles(outcome.workingFiles)
        if (outcome.latestArtifact) {
          setSelectedFile(outcome.latestArtifact)
          if (isDesktop) {
            setWorkspaceTab('files')
            setWorkspaceOpen(true)
          }
        }
      }
      if (outcome.planChanged) {
        setPlan(outcome.workingPlan)
        if (!outcome.filesChanged && isDesktop && !workspaceOpen) {
          setWorkspaceTab('plan')
          setWorkspaceOpen(true)
        }
      }
      return outcome.results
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

  const options = () =>
    buildSendOptions({
      mode,
      modelValue,
      system,
      tempNum,
      topPNum,
      maxNum,
      effortValue,
      budgetNum,
      profile,
      toolsParsed,
      selectedKey,
      keyName: selectedKey ? keyLabel(selectedKey) : null,
      effectiveGroup,
      agentPolicy,
      agentMaxSteps,
      enabledToolGroups,
      activeMcpTools,
      mcpToolMap,
      defaultImageModel,
      imageModels,
      confirmImageCalls,
      getFiles: () => filesRef.current,
      executeBatch: executeAgentBatch,
    })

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
  const toBottom = useCallback(() => {
    stick.current = true
    setAway(false)
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight })
  }, [])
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
    composerRef.current?.setDraft('')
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

  const deleteSession = (id: string) => {
    setSessions((prev) => {
      const target = prev.find((s) => s.id === id)
      if (target) revokeImageAssets(collectSessionAssetIds(target.files, target.turns))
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

  const confirmClear = () =>
    confirm({
      title: t('portal:playgroundClearTitle'),
      description: t('portal:playgroundClearDesc'),
      confirmLabel: t('portal:playgroundClear'),
      onConfirm: clearCurrent,
    })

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

  const openWorkspaceTab = useCallback((tab: WorkspaceTab) => {
    setWorkspaceTab(tab)
    setWorkspaceOpen(true)
  }, [])

  const openArtifactFile = useCallback(
    (path: string) => {
      setSelectedFile(path)
      openWorkspaceTab('files')
    },
    [openWorkspaceTab],
  )

  const runSlashCommand = (cmd: SlashCommandId) => {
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
        openWorkspaceTab('files')
        break
      case 'plan':
        openWorkspaceTab('plan')
        break
      case 'tools':
        openWorkspaceTab('tools')
        break
      case 'export':
        if (chat.turns.length > 0) exportChat()
        break
      case 'clear':
        if (chat.turns.length > 0) confirmClear()
        break
    }
  }

  const optionsRef = useRef(options)
  optionsRef.current = options

  const sendDraft = (text: string): boolean => {
    if (!paramsOk || chat.busy || text.trim() === '') return false
    chat.send(text, options())
    toBottom()
    return true
  }

  const regenerate = useCallback(() => {
    if (!paramsOk || chat.busy) return
    chat.regenerate(optionsRef.current())
    toBottom()
  }, [paramsOk, chat, toBottom])

  const submitLastToolResults = useCallback(
    (turnId: number, results: Record<string, string>) => {
      chat.submitToolResults(turnId, results, optionsRef.current())
      toBottom()
    },
    [chat, toBottom],
  )

  const approveLastTools = useCallback(
    (turnId: number, manual: Record<string, string>) => {
      void chat.approveToolCalls(turnId, optionsRef.current(), manual)
      toBottom()
    },
    [chat, toBottom],
  )

  const handleAttachFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return
    const { next, added, lastPath, errors } = await readAttachedFiles(list, filesRef.current)
    for (const err of errors) {
      if (err.kind === 'image_too_large') toast.error(t('portal:agentImageTooLarge', { name: err.name }))
      else if (err.kind === 'image_unsupported') toast.error(t('portal:agentImageUnsupported', { name: err.name }))
      else if (err.kind === 'file_too_large') toast.error(t('portal:agentFileTooLarge', { name: err.name }))
      else toast.error(t('portal:agentFileInvalidPath'))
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

  const telemetry = useMemo(
    () => computeSessionTelemetry(chat.turns, catalog, group, factorOf),
    [chat.turns, catalog, group, factorOf],
  )

  const keyIssue = keyBlocked
    ? keys.isError ? t('portal:playgroundKeysFailed') : t('portal:playgroundKeyRequired', { id: keyId })
    : keyGone ? t('portal:playgroundKeyGone') : null
  const keyName = selectedKey ? keyLabel(selectedKey) : t('portal:playgroundSessionShort')
  const lastAssistant = chat.turns.map((turn) => turn.role).lastIndexOf('assistant')
  const fileCount = Object.keys(files).length
  const planDone = plan.filter((s) => s.status === 'done').length
  const activeStep = plan.find((s) => s.status === 'in_progress')
  const nothingToClear = chat.turns.length === 0 && fileCount === 0 && plan.length === 0
  const workspaceBadgeCount = fileCount + plan.length

  const workspaceElement = (
    <Suspense fallback={<LoadingState />}>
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
    </Suspense>
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      {dialog}
      <h1 className="sr-only">{t('portal:playgroundTitle')}</h1>

      <section className="@container/playground relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <PlaygroundHeader
          modelValue={modelValue}
          available={available}
          catalog={catalog}
          factor={factor}
          locale={locale}
          onSelectModel={changeModel}
          mode={mode}
          onModeChange={setMode}
          keyReady={keyReady}
          keyPending={keyPending}
          hasSelectedKey={selectedKey !== null}
          keyName={keyName}
          effectiveGroup={effectiveGroup}
          workspaceOpen={workspaceOpen}
          workspaceBadgeCount={workspaceBadgeCount}
          onToggleWorkspace={() => setWorkspaceOpen((v) => !v)}
          onOpenSessions={() => setSessionsOpen(true)}
          hasTurns={chat.turns.length > 0}
          onExport={exportChat}
          nothingToClear={nothingToClear}
          onConfirmClear={confirmClear}
          configOpen={configOpen}
          hasCustomSettings={hasCustomSettings}
          onOpenConfig={() => setConfigOpen(true)}
        />

        {/* 主体：左侧对话与输入，桌面端右侧按需展开 Agent 工作区分栏 */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {/* 活跃计划迷你进度条 */}
            {plan.length > 0 && (
              <button
                type="button"
                data-slot="agent-plan-bar"
                onClick={() => openWorkspaceTab('plan')}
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
                  <PlaygroundEmptyState
                    mode={mode}
                    modelTitle={modelEntry?.display_name || modelValue}
                    hasDraft={hasDraft}
                    activeMcpCount={activeMcpTools.length}
                    enabledToolGroups={enabledToolGroups}
                    showImageStarter={
                      enabledToolGroups.includes('image') &&
                      (imageModels.length > 0 || defaultImageModel.trim() !== '')
                    }
                    showMcpOpsStarters={mcpEnabled && Boolean(mcpQuery.data?.hasAdminTools)}
                    onPickPrompt={(prompt) => {
                      composerRef.current?.setDraft(prompt)
                      composerRef.current?.focus()
                    }}
                    onSwitchToAgent={() => setMode('agent')}
                  />
                ) : (
                  chat.turns.map((turn, index) => (
                    <TurnBubble
                      key={turn.id}
                      turn={turn}
                      locale={locale}
                      cost={
                        turn.role === 'assistant'
                          ? estimateCost(
                              turn.requested ? catalogByModel.get(turn.requested) : undefined,
                              factorOf(turn.group ?? group),
                              turn.usage,
                            )
                          : null
                      }
                      onRegenerate={index === lastAssistant && !chat.busy && paramsOk ? regenerate : undefined}
                      onToolResults={
                        index === lastAssistant && !chat.busy && paramsOk
                          ? (results) => submitLastToolResults(turn.id, results)
                          : undefined
                      }
                      onApproveTools={
                        index === lastAssistant && !chat.busy && paramsOk && mode === 'agent'
                          ? (manual) => approveLastTools(turn.id, manual)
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

            <PlaygroundComposer
              ref={composerRef}
              inputId={inputId}
              mode={mode}
              onHasDraftChange={setHasDraft}
              busy={chat.busy}
              paramsOk={paramsOk}
              agentState={chat.agentState}
              keyIssue={keyIssue}
              keyBlocked={keyBlocked}
              keysError={keys.isError}
              onRetryKeys={() => void keys.refetch()}
              trialFailure={trialFailure}
              onRetryTrial={() => void (pricing.isError ? pricing : parameters).refetch()}
              modelDenied={modelDenied}
              catalogTrial={catalogTrial}
              noModel={noModel}
              paramsInvalid={paramsInvalid}
              toolsError={toolsParsed.error}
              onOpenConfig={() => setConfigOpen(true)}
              files={files}
              onOpenArtifact={openArtifactFile}
              onOpenWorkspaceTab={openWorkspaceTab}
              onAttachFiles={handleAttachFiles}
              modelValue={modelValue}
              enabledToolGroupCount={enabledToolGroups.length}
              activeMcpCount={activeMcpTools.length}
              agentPolicy={agentPolicy}
              hasCustomSettings={hasCustomSettings}
              onRunSlashCommand={runSlashCommand}
              onSend={sendDraft}
              onStop={chat.stop}
              onContinueAgent={() => {
                chat.continueAgent(options())
                toBottom()
              }}
            />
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

      <PlaygroundSessionsDrawer
        open={sessionsOpen}
        onClose={() => setSessionsOpen(false)}
        mode={mode}
        sessions={sessions}
        activeSessionId={activeSessionId}
        onNewSession={startNewSession}
        onSwitchSession={switchSession}
        onDeleteSession={deleteSession}
      />

      <PlaygroundSettingsDrawer
        open={configOpen}
        onClose={() => setConfigOpen(false)}
        userId={userId}
        locale={locale}
        keyReady={keyReady}
        keyPending={keyPending}
        keyBlocked={keyBlocked}
        keyIssue={keyIssue}
        keyChoices={keys.choices}
        selectedKey={selectedKey}
        onChangeKey={changeKey}
        effectiveGroup={effectiveGroup}
        pricingReady={pricing.isSuccess}
        available={available}
        modelValue={modelValue}
        modelEntry={modelEntry}
        modelDenied={modelDenied}
        factor={factor}
        onChangeModel={changeModel}
        system={system}
        onSystemChange={setSystem}
        tools={tools}
        toolsParsed={toolsParsed}
        onToolsChange={setTools}
        profile={profile}
        parametersFetching={parameters.isFetching}
        parametersError={parameters.isError}
        temperature={temperature}
        onTemperatureChange={setTemperature}
        topP={topP}
        onTopPChange={setTopP}
        maxTokens={maxTokens}
        onMaxTokensChange={setMaxTokens}
        reasoningEffort={reasoningEffort}
        effortValue={effortValue}
        onReasoningEffortChange={setReasoningEffort}
        thinkingBudget={thinkingBudget}
        onThinkingBudgetChange={setThinkingBudget}
        tempEnabled={tempEnabled}
        topPEnabled={topPEnabled}
        tempOk={tempOk}
        topPOk={topPOk}
        maxOk={maxOk}
        budgetOk={budgetOk}
        paramsOk={paramsOk}
        tempNum={tempNum}
        topPNum={topPNum}
        maxNum={maxNum}
        budgetNum={budgetNum}
        onResetParameters={resetParameters}
        onApplyPreset={applyPreset}
      />
    </div>
  )
}
