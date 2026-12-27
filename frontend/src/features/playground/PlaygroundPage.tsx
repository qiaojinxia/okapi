import { getRouteApi } from '@tanstack/react-router'
import { ArrowDown, CheckCircle2, ListTodo, Loader2 } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { revokeImageAssets } from './agent-images'
import {
  createSession,
  deriveSessionTitle,
  readSessions,
  writeSessions,
  type PlaygroundMode,
  type PlaygroundSession,
} from './agent-sessions'
import type { AgentPlanStep, BuiltinToolExecResult, WorkspaceFile } from './agent-tools'
import type { WorkspaceTab } from './AgentWorkspacePanel'
import { estimateCost } from './cost'
import { conversationMarkdown, downloadText } from './export'
import type { KeyChoice } from './keys'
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
import type { SlashCommandId } from './SlashCommandMenu'
import { TurnBubble } from './TurnBubble'
import { readTurns, useChatStream, type ToolCall, type Turn } from './use-chat-stream'
import { usePlaygroundConfig } from './use-playground-config'
import { useConfirm } from '@/components/ui/confirm'
import { Drawer } from '@/components/ui/drawer'
import { ErrorState, LoadingState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { useMe } from '@/hooks/use-auth'
import { describeError } from '@/lib/i18n'

const routeApi = getRouteApi('/portal/playground')

// Agent 工作区与设置/会话抽屉全部按需懒加载：60fps 流式输出期间关闭态抽屉零渲染零打包负担。
const AgentWorkspacePanel = lazy(() =>
  import('./AgentWorkspacePanel').then((mod) => ({ default: mod.AgentWorkspacePanel })),
)
const PlaygroundSessionsDrawer = lazy(() =>
  import('./PlaygroundSessionsDrawer').then((mod) => ({ default: mod.PlaygroundSessionsDrawer })),
)
const PlaygroundSettingsDrawer = lazy(() =>
  import('./PlaygroundSettingsDrawer').then((mod) => ({ default: mod.PlaygroundSettingsDrawer })),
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
    return (
      <div role="status" className="flex min-h-64 flex-1 flex-col justify-end gap-3 p-4 text-sm text-muted-foreground">
        {t('portal:playgroundIdentityLoading')}
        <div aria-hidden className="h-24 rounded-2xl border border-input bg-card motion-safe:animate-pulse" />
      </div>
    )
  }
  // 手动改选只清除链接参数，保留当前输入；从侧栏返回则恢复原来的工作区。
  return (
    <Workspace
      key={JSON.stringify([me.data.user_id, requestedKey ?? continuedKey, requestedModel ?? continuedModel])}
      userId={me.data.user_id}
      group={me.data.group}
      requestedKey={requestedKey}
      onContinue={setContinuedKey}
      requestedModel={requestedModel}
      onContinueModel={setContinuedModel}
    />
  )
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
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const isDesktop = useIsDesktopSplit()
  const inputId = useId()
  const { confirm, dialog } = useConfirm()

  const cfg = usePlaygroundConfig({
    userId,
    group,
    requestedKey,
    requestedModel,
    onContinue,
    onContinueModel,
  })
  const { catalogTrial, storeId, mode, setMode } = cfg

  const [initialStore] = useState(() => readSessions(storeId, readTurns(storeId), cfg.savedMode))
  const [initialActive] = useState(() =>
    requestedKey !== undefined && !catalogTrial
      ? createSession('chat')
      : initialStore.sessions.find((s) => s.id === initialStore.activeId) ?? initialStore.sessions[0],
  )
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

  const keyLabel = (k: KeyChoice) => k.name || t('flow:unnamed_api_key')

  const executeAgentBatch = useCallback(
    async (calls: ToolCall[], signal: AbortSignal): Promise<Record<string, BuiltinToolExecResult>> => {
      const outcome = await runAgentToolBatch(
        calls,
        {
          files: filesRef.current,
          plan: planRef.current,
          catalog: cfg.catalog,
          availableModels: cfg.available,
          effectiveGroup: cfg.effectiveGroup,
          factor: cfg.factor,
          enabledToolGroups: cfg.enabledToolGroups,
          selectedKeyId: cfg.selectedKey?.id ?? null,
          defaultImageModel: cfg.defaultImageModel,
          imageModels: cfg.imageModels,
          mcpToolMap: cfg.mcpToolMap,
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
      cfg.available,
      cfg.catalog,
      cfg.defaultImageModel,
      cfg.effectiveGroup,
      cfg.enabledToolGroups,
      cfg.factor,
      cfg.imageModels,
      cfg.mcpToolMap,
      cfg.selectedKey?.id,
      isDesktop,
      setFiles,
      setPlan,
      workspaceOpen,
    ],
  )

  const options = () =>
    buildSendOptions({
      mode,
      modelValue: cfg.modelValue,
      system: cfg.system,
      tempNum: cfg.tempNum,
      topPNum: cfg.topPNum,
      maxNum: cfg.maxNum,
      effortValue: cfg.effortValue,
      budgetNum: cfg.budgetNum,
      profile: cfg.profile,
      toolsParsed: cfg.toolsParsed,
      selectedKey: cfg.selectedKey,
      keyName: cfg.selectedKey ? keyLabel(cfg.selectedKey) : null,
      effectiveGroup: cfg.effectiveGroup,
      agentPolicy: cfg.agentPolicy,
      agentMaxSteps: cfg.agentMaxSteps,
      enabledToolGroups: cfg.enabledToolGroups,
      activeMcpTools: cfg.activeMcpTools,
      mcpToolMap: cfg.mcpToolMap,
      defaultImageModel: cfg.defaultImageModel,
      imageModels: cfg.imageModels,
      confirmImageCalls: cfg.confirmImageCalls,
      getFiles: () => filesRef.current,
      executeBatch: executeAgentBatch,
    })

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
    if (!cfg.paramsOk || chat.busy || text.trim() === '') return false
    chat.send(text, options())
    toBottom()
    return true
  }

  const regenerate = useCallback(() => {
    if (!cfg.paramsOk || chat.busy) return
    chat.regenerate(optionsRef.current())
    toBottom()
  }, [cfg.paramsOk, chat, toBottom])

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

  const actionRef = useRef({
    exportChat,
    confirmClear,
    runSlashCommand,
    sendDraft,
    handleAttachFiles,
    retryKeys: () => void cfg.keys.refetch(),
    retryTrial: () => void (cfg.pricing.isError ? cfg.pricing : cfg.parameters).refetch(),
    continueAgent: () => {
      chat.continueAgent(optionsRef.current())
      toBottom()
    },
  })
  actionRef.current = {
    exportChat,
    confirmClear,
    runSlashCommand,
    sendDraft,
    handleAttachFiles,
    retryKeys: () => void cfg.keys.refetch(),
    retryTrial: () => void (cfg.pricing.isError ? cfg.pricing : cfg.parameters).refetch(),
    continueAgent: () => {
      chat.continueAgent(optionsRef.current())
      toBottom()
    },
  }
  const onToggleWorkspace = useCallback(() => setWorkspaceOpen((v) => !v), [])
  const onOpenSessions = useCallback(() => setSessionsOpen(true), [])
  const onOpenConfig = useCallback(() => setConfigOpen(true), [])
  const onExportChat = useCallback(() => actionRef.current.exportChat(), [])
  const onConfirmClear = useCallback(() => actionRef.current.confirmClear(), [])
  const onRunSlashCommand = useCallback((cmd: SlashCommandId) => actionRef.current.runSlashCommand(cmd), [])
  const onSendDraft = useCallback((text: string) => actionRef.current.sendDraft(text), [])
  const onAttachFiles = useCallback((list: FileList | null) => actionRef.current.handleAttachFiles(list), [])
  const onRetryKeys = useCallback(() => actionRef.current.retryKeys(), [])
  const onRetryTrial = useCallback(() => actionRef.current.retryTrial(), [])
  const onContinueAgent = useCallback(() => actionRef.current.continueAgent(), [])

  const telemetry = useMemo(
    () => computeSessionTelemetry(chat.turns, cfg.catalog, group, cfg.factorOf),
    [chat.turns, cfg.catalog, group, cfg.factorOf],
  )

  const keyIssue = cfg.keyBlocked
    ? cfg.keys.isError ? t('portal:playgroundKeysFailed') : t('portal:playgroundKeyRequired', { id: cfg.keyId })
    : cfg.keyGone ? t('portal:playgroundKeyGone') : null
  const keyName = cfg.selectedKey ? keyLabel(cfg.selectedKey) : t('portal:playgroundSessionShort')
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
        enabledGroups={cfg.enabledToolGroups}
        onToggleGroup={cfg.toggleToolGroup}
        imageModels={cfg.imageModels}
        defaultImageModel={cfg.defaultImageModel}
        onDefaultImageModelChange={cfg.setDefaultImageModel}
        confirmImageCalls={cfg.confirmImageCalls}
        onConfirmImageCallsChange={cfg.setConfirmImageCalls}
        mcpEnabled={cfg.mcpEnabled}
        onToggleMcp={() => cfg.setMcpEnabled((v) => !v)}
        mcpCatalog={cfg.mcpQuery.data ?? null}
        mcpLoading={cfg.mcpQuery.isFetching}
        mcpError={cfg.mcpQuery.isError}
        onRefreshMcp={() => void cfg.mcpQuery.refetch()}
        policy={cfg.agentPolicy}
        onPolicyChange={cfg.setAgentPolicy}
        maxSteps={cfg.agentMaxSteps}
        onMaxStepsChange={cfg.setAgentMaxSteps}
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
      {/* 仅在流式启停状态变化时通知读屏，避免挂在滚动容器上导致逐 token 重建无障碍树 */}
      <span role="status" aria-live="polite" className="sr-only">
        {chat.busy ? t('common:loading') : ''}
      </span>

      <section className="@container/playground relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <PlaygroundHeader
          modelValue={cfg.modelValue}
          available={cfg.available}
          catalog={cfg.catalog}
          factor={cfg.factor}
          locale={locale}
          onSelectModel={cfg.changeModel}
          mode={mode}
          onModeChange={setMode}
          keyReady={cfg.keyReady}
          keyPending={cfg.keyPending}
          hasSelectedKey={cfg.selectedKey !== null}
          keyName={keyName}
          effectiveGroup={cfg.effectiveGroup}
          workspaceOpen={workspaceOpen}
          workspaceBadgeCount={workspaceBadgeCount}
          onToggleWorkspace={onToggleWorkspace}
          onOpenSessions={onOpenSessions}
          hasTurns={chat.turns.length > 0}
          onExport={onExportChat}
          nothingToClear={nothingToClear}
          onConfirmClear={onConfirmClear}
          configOpen={configOpen}
          hasCustomSettings={cfg.hasCustomSettings}
          onOpenConfig={onOpenConfig}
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
            >
              <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-5 px-4 py-6 sm:px-6">
                {chat.turns.length === 0 ? (
                  <PlaygroundEmptyState
                    mode={mode}
                    modelTitle={cfg.modelEntry?.display_name || cfg.modelValue}
                    hasDraft={hasDraft}
                    activeMcpCount={cfg.activeMcpTools.length}
                    enabledToolGroups={cfg.enabledToolGroups}
                    showImageStarter={
                      cfg.enabledToolGroups.includes('image') &&
                      (cfg.imageModels.length > 0 || cfg.defaultImageModel.trim() !== '')
                    }
                    showMcpOpsStarters={cfg.mcpEnabled && Boolean(cfg.mcpQuery.data?.hasAdminTools)}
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
                              turn.requested ? cfg.catalogByModel.get(turn.requested) : undefined,
                              cfg.factorOf(turn.group ?? group),
                              turn.usage,
                            )
                          : null
                      }
                      onRegenerate={index === lastAssistant && !chat.busy && cfg.paramsOk ? regenerate : undefined}
                      onToolResults={
                        index === lastAssistant && !chat.busy && cfg.paramsOk
                          ? (results) => submitLastToolResults(turn.id, results)
                          : undefined
                      }
                      onApproveTools={
                        index === lastAssistant && !chat.busy && cfg.paramsOk && mode === 'agent'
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
              paramsOk={cfg.paramsOk}
              agentState={chat.agentState}
              keyIssue={keyIssue}
              keyBlocked={cfg.keyBlocked}
              keysError={cfg.keys.isError}
              onRetryKeys={onRetryKeys}
              trialFailure={cfg.trialFailure}
              onRetryTrial={onRetryTrial}
              modelDenied={cfg.modelDenied}
              catalogTrial={catalogTrial}
              noModel={cfg.noModel}
              paramsInvalid={cfg.paramsInvalid}
              toolsError={cfg.toolsParsed.error}
              onOpenConfig={onOpenConfig}
              files={files}
              onOpenArtifact={openArtifactFile}
              onOpenWorkspaceTab={openWorkspaceTab}
              onAttachFiles={onAttachFiles}
              modelValue={cfg.modelValue}
              enabledToolGroupCount={cfg.enabledToolGroups.length}
              activeMcpCount={cfg.activeMcpTools.length}
              agentPolicy={cfg.agentPolicy}
              hasCustomSettings={cfg.hasCustomSettings}
              onRunSlashCommand={onRunSlashCommand}
              onSend={onSendDraft}
              onStop={chat.stop}
              onContinueAgent={onContinueAgent}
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

      {sessionsOpen && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}

      {configOpen && (
        <Suspense fallback={null}>
          <PlaygroundSettingsDrawer
            open={configOpen}
            onClose={() => setConfigOpen(false)}
            userId={userId}
            locale={locale}
            keyReady={cfg.keyReady}
            keyPending={cfg.keyPending}
            keyBlocked={cfg.keyBlocked}
            keyIssue={keyIssue}
            keyChoices={cfg.keys.choices}
            selectedKey={cfg.selectedKey}
            onChangeKey={cfg.changeKey}
            effectiveGroup={cfg.effectiveGroup}
            pricingReady={cfg.pricing.isSuccess}
            available={cfg.available}
            modelValue={cfg.modelValue}
            modelEntry={cfg.modelEntry}
            modelDenied={cfg.modelDenied}
            factor={cfg.factor}
            onChangeModel={cfg.changeModel}
            system={cfg.system}
            onSystemChange={cfg.setSystem}
            tools={cfg.tools}
            toolsParsed={cfg.toolsParsed}
            onToolsChange={cfg.setTools}
            profile={cfg.profile}
            parametersFetching={cfg.parameters.isFetching}
            parametersError={cfg.parameters.isError}
            temperature={cfg.temperature}
            onTemperatureChange={cfg.setTemperature}
            topP={cfg.topP}
            onTopPChange={cfg.setTopP}
            maxTokens={cfg.maxTokens}
            onMaxTokensChange={cfg.setMaxTokens}
            reasoningEffort={cfg.reasoningEffort}
            effortValue={cfg.effortValue}
            onReasoningEffortChange={cfg.setReasoningEffort}
            thinkingBudget={cfg.thinkingBudget}
            onThinkingBudgetChange={cfg.setThinkingBudget}
            tempEnabled={cfg.tempEnabled}
            topPEnabled={cfg.topPEnabled}
            tempOk={cfg.tempOk}
            topPOk={cfg.topPOk}
            maxOk={cfg.maxOk}
            budgetOk={cfg.budgetOk}
            paramsOk={cfg.paramsOk}
            tempNum={cfg.tempNum}
            topPNum={cfg.topPNum}
            maxNum={cfg.maxNum}
            budgetNum={cfg.budgetNum}
            onResetParameters={cfg.resetParameters}
            onApplyPreset={cfg.applyPreset}
          />
        </Suspense>
      )}
    </div>
  )
}
