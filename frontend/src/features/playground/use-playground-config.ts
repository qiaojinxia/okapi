import { useQuery } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { pickImageModels } from './agent-images'
import { discoverMcpTools } from './agent-mcp'
import type { PlaygroundMode } from './agent-sessions'
import { ALL_AGENT_TOOL_GROUPS, type AgentToolGroupId } from './agent-tools'
import { modelsForKey, usePlaygroundKeys } from './keys'
import { DEFAULT_PARAMETERS, loadParameters, samplingAllowed } from './parameters'
import { DEFAULT_TEMPERATURE, DEFAULT_TOP_P, type Preset } from './presets'
import { readSettings, writeSettings, type AgentExecutionPolicy } from './settings'
import { parseTools } from './tools'
import { nonnegative } from '@/features/public-pricing/catalog-data'
import { loadCatalog } from '@/features/public-pricing/catalog-loader'
import { chatEndpointsFor } from '@/features/public-pricing/request-examples'
import { getKey } from '@/lib/api'
import { qk } from '@/lib/query-keys'

const routeApi = getRouteApi('/portal/playground')

interface UsePlaygroundConfigArgs {
  userId: number | undefined
  group: string
  requestedKey?: number
  requestedModel?: string
  onContinue: (keyId: number) => void
  onContinueModel: (model: string) => void
}

/// 试用台配置、模型目录、参数能力探测、MCP 发现与持久化（从 `PlaygroundPage` 拆出以遵守 SRP）。
export function usePlaygroundConfig({
  userId,
  group,
  requestedKey,
  requestedModel,
  onContinue,
  onContinueModel,
}: UsePlaygroundConfigArgs) {
  const [catalogTrial] = useState(requestedModel !== undefined)
  const storeId = catalogTrial ? undefined : userId
  const navigate = routeApi.useNavigate()

  const [saved] = useState(() => (requestedKey === undefined ? readSettings(storeId) : null))
  const [mode, setMode] = useState<PlaygroundMode>(saved?.mode ?? 'chat')
  const [agentPolicy, setAgentPolicy] = useState<AgentExecutionPolicy>(saved?.agentPolicy ?? 'auto')
  const [agentMaxSteps, setAgentMaxSteps] = useState<number>(saved?.agentMaxSteps ?? 8)
  const [enabledToolGroups, setEnabledToolGroups] = useState<AgentToolGroupId[]>(
    saved?.enabledToolGroups ?? [...ALL_AGENT_TOOL_GROUPS],
  )
  const [mcpEnabled, setMcpEnabled] = useState<boolean>(saved?.mcpEnabled ?? true)
  const [defaultImageModel, setDefaultImageModel] = useState<string>(saved?.defaultImageModel ?? '')
  const [confirmImageCalls, setConfirmImageCalls] = useState<boolean>(saved?.confirmImageCalls ?? true)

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
  const [savedKeyId, setSavedKeyId] = useState(() => (catalogTrial ? readSettings(userId) : saved)?.keyId ?? '')
  const keyId = requestedKey === undefined ? savedKeyId : String(requestedKey)

  // 模型候选：本分组可用（模型广场与接入指南同口径），允许手输——目录缓存可能落后于站长刚加的模型
  const pricing = useQuery({
    queryKey: qk.playgroundCatalog(userId),
    queryFn: () => loadCatalog(getKey() ?? ''),
    enabled: userId !== undefined,
    staleTime: 60_000,
  })
  const catalog = useMemo(() => pricing.data?.models ?? [], [pricing.data])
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

  const toggleToolGroup = (g: AgentToolGroupId) => {
    setEnabledToolGroups((prev) =>
      prev.includes(g) ? prev.filter((item) => item !== g) : [...prev, g],
    )
  }

  return {
    catalogTrial,
    storeId,
    savedMode: saved?.mode ?? 'chat',
    mode,
    setMode,
    agentPolicy,
    setAgentPolicy,
    agentMaxSteps,
    setAgentMaxSteps,
    enabledToolGroups,
    toggleToolGroup,
    mcpEnabled,
    setMcpEnabled,
    defaultImageModel,
    setDefaultImageModel,
    confirmImageCalls,
    setConfirmImageCalls,
    system,
    setSystem,
    temperature,
    setTemperature,
    topP,
    setTopP,
    maxTokens,
    setMaxTokens,
    reasoningEffort,
    setReasoningEffort,
    thinkingBudget,
    setThinkingBudget,
    tools,
    setTools,
    toolsParsed,
    keyId,
    pricing,
    catalog,
    catalogByModel,
    keys,
    selectedKey,
    keyPending,
    keyGone,
    keyBlocked,
    keyReady,
    effectiveGroup,
    available,
    imageModels,
    modelValue,
    factorOf,
    factor,
    modelEntry,
    modelDenied,
    parameters,
    profile,
    effortValue,
    tempEnabled,
    topPEnabled,
    mcpQuery,
    activeMcpTools,
    mcpToolMap,
    tempNum,
    topPNum,
    maxNum,
    budgetNum,
    budgetOk,
    tempOk,
    topPOk,
    maxOk,
    paramsOk,
    trialFailure,
    noModel,
    paramsInvalid,
    hasCustomSettings,
    resetParameters,
    changeModel,
    applyPreset,
    changeKey,
  }
}
