import { useQuery } from '@tanstack/react-query'
import { ArrowDown, Bot, ChevronRight, Download, Eraser, FileDown, RotateCcw, Save, Send, SlidersHorizontal, Square, Trash2, Wrench } from 'lucide-react'
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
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
import { readSettings, writeSettings } from './settings'
import { ToolCallList } from './ToolCalls'
import { EXAMPLE_TOOLS, parseTools } from './tools'
import type { SendOptions, Turn } from './use-chat-stream'
import { useChatStream } from './use-chat-stream'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { CopyButton } from '@/components/ui/copy-button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import { Tooltip } from '@/components/ui/tooltip'
import { nonnegative } from '@/features/public-pricing/catalog-data'
import { loadCatalog } from '@/features/public-pricing/catalog-loader'
import { useMe } from '@/hooks/use-auth'
import { ApiError, getKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatCount, formatMoney, formatMoneyAggregate } from '@/lib/money'
import { qk } from '@/lib/query-keys'

/// 试用台（IMPLEMENTATION §11.39）：轻量级单栏对话 Agent 形态。
///
/// 默认界面仅保留顶栏模型选择与居中对话流，其余高级项（指定密钥、系统提示词、工具定义、
/// 采样参数与预设）按需从右上角抽屉展开。请求经同源中继打到数据面同一处理器，
/// 助手回复按 markdown 渲染并标注首字耗时、输出速度与估算费用。
export function PlaygroundPage() {
  const me = useMe()
  // 用户身份到达后整体重建：对话与参数都按用户从存储里恢复，不在 effect 里补读
  return <Workspace key={me.data?.user_id ?? 'pending'} userId={me.data?.user_id} group={me.data?.group ?? ''} />
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}

function Workspace({ userId, group }: { userId: number | undefined; group: string }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const ids = { key: useId(), model: useId(), list: useId(), system: useId(), temp: useId(), topP: useId(), max: useId(), effort: useId(), budget: useId(), tools: useId(), preset: useId(), input: useId() }
  const chat = useChatStream(userId)
  const { confirm, dialog } = useConfirm()

  const [saved] = useState(() => readSettings(userId))
  const [model, setModel] = useState(saved?.model ?? '')
  const [system, setSystem] = useState(saved?.system ?? '')
  const [temperature, setTemperature] = useState(saved?.temperature ?? (DEFAULT_TEMPERATURE === null ? '' : String(DEFAULT_TEMPERATURE)))
  const [topP, setTopP] = useState(saved?.topP ?? (DEFAULT_TOP_P === null ? '' : String(DEFAULT_TOP_P)))
  const [maxTokens, setMaxTokens] = useState(saved?.maxTokens ?? '')
  const [reasoningEffort, setReasoningEffort] = useState(saved?.reasoningEffort ?? '')
  const [thinkingBudget, setThinkingBudget] = useState(saved?.thinkingBudget ?? '')
  // 工具定义（JSON 文本）：空 = 不带工具；折叠区有内容时默认展开，免得用户忘了自己开着工具
  const [tools, setTools] = useState(saved?.tools ?? '')
  const [toolsOpen, setToolsOpen] = useState((saved?.tools ?? '').trim() !== '')
  const toolsParsed = useMemo(() => parseTools(tools), [tools])
  // 选用的密钥（'' = 登录会话本身）；存的是用户的选择，能不能用由下面按当前密钥列表推导
  const [keyId, setKeyId] = useState(saved?.keyId ?? '')
  const [presetName, setPresetName] = useState('')
  const [draft, setDraft] = useState('')
  // 高级设置抽屉默认收起：主界面保持极简，仅选模型即可对话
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
  // 选用的密钥必须此刻可用；列表还没回来 / 已被删或停用时按"登录会话"处理（后两种会提示，见 keyGone）
  const selectedKey = keys.choices.find((k) => String(k.id) === keyId && k.blocked === null) ?? null
  const keyPending = keyId !== '' && keys.isPending
  const keyGone = keyId !== '' && keys.isFetched && selectedKey === null
  // 生效分组：密钥自己钉的分组优先，否则跟账号。模型候选 = 该分组可见 ∩ 该密钥的模型白名单，与网关判定一致
  const effectiveGroup = selectedKey?.group ?? group
  const available = modelsForKey(catalog, effectiveGroup, selectedKey?.allowlist ?? null)
    .map((m) => m.model)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const modelValue = model !== '' ? model : (available[0] ?? '')
  const factorOf = (code: string) => (code ? nonnegative(pricing.data?.groups.find((g) => g.code === code)?.ratio) : 1)
  const factor = factorOf(effectiveGroup)
  const modelEntry = catalog.find((m) => m.model === modelValue.trim())
  const modelDenied = modelEntry !== undefined && !available.includes(modelEntry.model)

  const parameters = useQuery({
    queryKey: qk.playgroundParameters(userId, selectedKey?.id ?? null, modelValue.trim()),
    queryFn: ({ signal }) => loadParameters(modelValue.trim(), selectedKey?.id ?? null, signal),
    enabled: userId !== undefined && !keyPending && modelValue.trim() !== '',
    staleTime: 30_000, retry: false,
  })
  const profile = parameters.data ?? DEFAULT_PARAMETERS
  const effortValue = profile.efforts.includes(reasoningEffort) ? reasoningEffort : ''
  const sampling = samplingAllowed(profile, effortValue) && (!profile.sampling_requires_no_budget || thinkingBudget.trim() === '')
  const tempEnabled = sampling && profile.temperature_max !== null
  const topPEnabled = sampling && profile.top_p

  const sitePresets = useSitePresets()
  const userPresets = useUserPresets(userId)

  const tempNum = !tempEnabled || temperature.trim() === '' ? null : Number(temperature)
  const topPNum = !topPEnabled || topP.trim() === '' ? null : Number(topP)
  const maxNum = maxTokens.trim() === '' ? null : Number(maxTokens)
  const budgetNum = profile.budget_min === null || thinkingBudget.trim() === '' ? null : Number(thinkingBudget)
  const budgetOk = budgetNum === null || (Number.isInteger(budgetNum) && budgetNum >= profile.budget_min! && budgetNum <= profile.budget_max! && (maxNum === null || maxNum > budgetNum))
  const tempOk = tempNum === null || (Number.isFinite(tempNum) && tempNum >= 0 && tempNum <= profile.temperature_max!)
  const topPOk = topPNum === null || (Number.isFinite(topPNum) && topPNum >= 0 && topPNum <= 1)
  const maxOk = maxNum === null || (Number.isInteger(maxNum) && maxNum > 0)
  const paramsOk = tempOk && topPOk && maxOk && budgetOk && toolsParsed.error === null && modelValue.trim() !== '' && !keyPending && !parameters.isFetching
  // 发送按钮被禁用时总要说出原因：参数在抽屉里看不见，没选模型也不是一眼能发现
  const noModel = modelValue.trim() === '' && !keyPending
  const paramsInvalid = !(tempOk && topPOk && maxOk && budgetOk)

  const hasCustomSettings = Boolean(
    selectedKey ||
      system.trim() !== '' ||
      tools.trim() !== '' ||
      tempNum !== null ||
      topPNum !== null ||
      maxNum !== null ||
      effortValue !== '' ||
      budgetNum !== null,
  )

  // 记住当前这套参数：只存用户改过的值（model 为空 = 仍跟随目录首项，不把自动选中的值固化下来）
  useEffect(() => {
    if (userId !== undefined) writeSettings(userId, { model, system, temperature, topP, maxTokens, keyId, reasoningEffort, thinkingBudget, tools })
  }, [userId, model, system, temperature, topP, maxTokens, keyId, reasoningEffort, thinkingBudget, tools])

  // Rules can change after a channel edit or preset import. Drop incompatible
  // remembered values so they cannot reappear on a later model switch.
  useEffect(() => {
    if (!parameters.data) return
    if (!tempEnabled) setTemperature('')
    if (!topPEnabled) setTopP('')
    if (!profile.efforts.includes(reasoningEffort)) setReasoningEffort('')
    if (profile.budget_min === null) setThinkingBudget('')
  }, [parameters.data, tempEnabled, topPEnabled, profile.efforts, profile.budget_min, reasoningEffort])

  const resetParameters = () => { setTemperature(''); setTopP(''); setMaxTokens(''); setReasoningEffort(''); setThinkingBudget('') }

  const changeModel = (next: string) => {
    resetParameters()
    setModel(next)
  }

  const applyPreset = (p: Preset) => {
    setModel(p.model)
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
      ? { name: presetName.trim(), model: modelValue.trim(), system, temperature: tempNum, top_p: topPNum, max_tokens: maxNum, reasoning_effort: effortValue || null, thinking_budget: budgetNum }
      : null

  const options = (): SendOptions => ({
    model: modelValue, system, temperature: tempNum, top_p: topPNum, max_tokens: maxNum,
    reasoning_effort: effortValue || null, thinking_budget: budgetNum, preserve_reasoning: profile.preserve_reasoning, tools: toolsParsed.tools,
    keyId: selectedKey?.id ?? null, keyName: selectedKey ? keyLabel(selectedKey) : null, group: effectiveGroup,
  })

  // 换密钥：当前选的目录模型若新密钥用不了，就回到"跟随新密钥的第一个可用模型"；手输的目录外模型原样保留
  const changeKey = (value: string) => {
    resetParameters()
    const next = keys.choices.find((k) => String(k.id) === value && k.blocked === null) ?? null
    const nextAvailable = modelsForKey(catalog, next?.group ?? group, next?.allowlist ?? null).map((m) => m.model)
    if (model !== '' && catalog.some((m) => m.model === model) && !nextAvailable.includes(model)) setModel('')
    setKeyId(value)
  }

  // 滚动：只在用户本来就贴着底部时跟随新内容；往上翻着读旧消息时不抢滚动条，改给"回到最新"按钮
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

  const submit = () => {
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

  const exportChat = () => {
    const usageLine = (turn: Turn) =>
      [turn.model, turn.usage && t('portal:playgroundUsage', { prompt: turn.usage.prompt_tokens, completion: turn.usage.completion_tokens })].filter(Boolean).join(' · ')
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
    downloadText(
      `playground-${stamp}.md`,
      conversationMarkdown(chat.turns, { title: t('portal:playgroundExportTitle'), user: t('portal:playgroundRoleUser'), assistant: t('portal:playgroundRoleAssistant'), toolCall: t('portal:playgroundExportToolCall'), toolResult: t('portal:playgroundExportToolResult'), usage: usageLine }),
    )
  }

  const blockedLabel: Record<KeyBlock, string> = {
    disabled: t('portal:playgroundKeyDisabled'),
    expired: t('portal:playgroundKeyExpired'),
    not_saved: t('portal:playgroundKeyNotSaved'),
    unavailable: t('portal:playgroundKeyUnavailable'),
  }
  const keyLabel = (k: KeyChoice) => k.name || t('flow:unnamed_api_key')
  const keyOptions = [
    { value: '', label: t('portal:playgroundKeyLogin') },
    ...keys.choices.map((k) => ({
      value: String(k.id),
      label: `${keyLabel(k)} · ${k.prefix}…${k.blocked ? ` — ${blockedLabel[k.blocked]}` : ''}`,
      disabled: k.blocked !== null,
    })),
  ]
  const starters = [t('portal:playgroundStarter1'), t('portal:playgroundStarter2'), t('portal:playgroundStarter3')]
  const lastAssistant = chat.turns.map((turn) => turn.role).lastIndexOf('assistant')

  return (
    <div className="flex h-full min-h-0 flex-col">
      {dialog}
      <h1 className="sr-only">{t('portal:playgroundTitle')}</h1>

      <section className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
        {/* 顶栏：仅留模型选择与极简动作图标 */}
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <ModelPicker
              value={modelValue}
              available={available}
              catalog={catalog}
              factor={factor}
              locale={locale}
              emptyHint={t('portal:playgroundNoModels')}
              onSelect={changeModel}
            />
            {selectedKey && (
              <button
                type="button"
                onClick={() => setConfigOpen(true)}
                className="hidden items-center rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground outline-none transition-[color,background-color,border-color] hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 sm:inline-flex"
              >
                {t('portal:playgroundVia', { name: keyLabel(selectedKey) })}
              </button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <IconButton icon={FileDown} label={t('portal:playgroundExport')} disabled={chat.turns.length === 0} onClick={exportChat} />
            <IconButton icon={Eraser} label={t('portal:playgroundClear')} disabled={chat.turns.length === 0} onClick={() => confirm({ title: t('portal:playgroundClearTitle'), description: t('portal:playgroundClearDesc'), confirmLabel: t('portal:playgroundClear'), onConfirm: chat.clear })} />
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
              <div className="m-auto flex w-full max-w-lg flex-col items-center gap-5 text-center">
                <div className="flex flex-col items-center gap-2.5">
                  <span aria-hidden className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-muted/50 text-foreground/75">
                    <Bot className="h-5 w-5" />
                  </span>
                  <div className="space-y-1">
                    <p className="text-base font-medium tracking-[-0.01em] text-foreground">
                      {modelEntry?.display_name || modelValue || t('portal:playgroundTitle')}
                    </p>
                    <p className="text-xs text-muted-foreground">{t('portal:playgroundEmpty')}</p>
                  </div>
                </div>
                <ul className="grid w-full gap-2" aria-label={t('portal:playgroundStartersLabel')}>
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
                </ul>
              </div>
            ) : (
              chat.turns.map((turn, index) => (
                <TurnBubble
                  key={turn.id}
                  turn={turn}
                  locale={locale}
                  cost={turn.role === 'assistant' ? estimateCost(catalog.find((m) => m.model === turn.requested), factorOf(turn.group ?? group), turn.usage) : null}
                  onRegenerate={index === lastAssistant && !chat.busy && paramsOk ? regenerate : undefined}
                  onToolResults={index === lastAssistant && !chat.busy && paramsOk ? (results) => { chat.submitToolResults(turn.id, results, options()); toBottom() } : undefined}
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

        {/* 底部一体化圆角输入框 */}
        <div className="shrink-0 px-3 pt-2 pb-3 sm:px-6 sm:pb-4">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
            {(keyGone || modelDenied || toolsParsed.error !== null || noModel || paramsInvalid) && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-warning-ink" role="status">
                {keyGone && <span>{t('portal:playgroundKeyGone')}</span>}
                {modelDenied && <span>{t('portal:playgroundModelDenied')}</span>}
                {noModel && <span>{t('portal:playgroundNeedModel')}</span>}
                {paramsInvalid && (
                  <button type="button" className="rounded-sm underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70" onClick={() => setConfigOpen(true)}>
                    {t('portal:playgroundParamsInvalid')}
                  </button>
                )}
                {toolsParsed.error !== null && (
                  <button type="button" className="rounded-sm underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70" onClick={() => setConfigOpen(true)}>
                    {t(toolsParsed.error === 'syntax' ? 'portal:playgroundToolsSyntax' : 'portal:playgroundToolsShape')}
                  </button>
                )}
              </div>
            )}

            <form
              className="rounded-2xl border border-input bg-background/60 shadow-card transition-[border-color,background-color] focus-within:border-primary focus-within:bg-card focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-primary/45"
              onSubmit={(e) => {
                e.preventDefault()
                submit()
              }}
            >
              <textarea
                id={ids.input}
                rows={2}
                className="block max-h-48 min-h-14 w-full resize-none overflow-y-auto bg-transparent px-4 pt-3 pb-1.5 font-sans text-base leading-6 text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground md:text-sm"
                value={draft}
                placeholder={t('portal:playgroundInputPlaceholder')}
                aria-label={t('portal:playgroundInputPlaceholder')}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  // 回车发送、Shift+回车换行（与主流聊天客户端一致）
                  // Safari 确认候选词那一下回车时 compositionend 已先触发、isComposing 为 false，只能靠 keyCode 229 认出
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                    e.preventDefault()
                    submit()
                  }
                }}
              />
              <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-2.5">
                <div className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
                  {modelValue && <span className="truncate font-mono">{modelValue}</span>}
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
                  <Button type="submit" size="sm" className="h-8 rounded-xl px-3.5" disabled={!paramsOk || draft.trim() === ''}>
                    <Send className="h-3.5 w-3.5" />
                    {t('portal:playgroundSend')}
                  </Button>
                )}
              </div>
            </form>
          </div>
        </div>
      </section>

      {/* 高级设置抽屉：默认收起，保留完整的密钥、自定义模型 ID、系统提示词、工具定义、采样参数与预设能力 */}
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
              <Select id={ids.key} className="w-full" value={selectedKey ? String(selectedKey.id) : ''} options={keyOptions} onChange={changeKey} />
            </Field>
            {selectedKey && (
              <div className="-mt-1 flex flex-wrap gap-1" data-slot="playground-key-info">
                <Badge variant="muted">{t('portal:playgroundKeyGroup', { group: effectiveGroup || '—' })}</Badge>
                <Badge variant="muted">
                  {selectedKey.allowlist === null ? t('portal:playgroundKeyNoAllowlist') : t('portal:playgroundKeyAllowlist', { n: selectedKey.allowlist.length })}
                </Badge>
                {selectedKey.quotaLeftMicro !== null && <Badge variant="muted">{t('portal:playgroundKeyQuotaLeft', { amount: formatMoney(selectedKey.quotaLeftMicro, locale) })}</Badge>}
              </div>
            )}
            {keyGone && <p className="-mt-1 text-xs text-warning-ink">{t('portal:playgroundKeyGone')}</p>}
            {keys.choices.some((k) => k.blocked === 'not_saved') && <p className="-mt-1 text-xs text-muted-foreground">{t('portal:playgroundKeyNotSavedHint')}</p>}

            <Field label={t('portal:guideModel')} htmlFor={ids.model} hint={pricing.isSuccess && available.length === 0 ? t('portal:playgroundNoModels') : t('portal:playgroundModelHint')}>
              <Input
                id={ids.model}
                list={ids.list}
                value={modelValue}
                spellCheck={false}
                placeholder={t('portal:guideModelPlaceholder')}
                onChange={(e) => changeModel(e.target.value)}
              />
              <datalist id={ids.list}>
                {available.map((m) => <option key={m} value={m} />)}
              </datalist>
            </Field>
            {modelEntry
              ? <ModelInfo model={modelEntry} factor={factor} />
              : pricing.isSuccess && modelValue.trim() !== '' && <p className="-mt-1 text-xs text-warning-ink">{t('portal:playgroundModelUnlisted')}</p>}
            {modelDenied && <p className="-mt-1 text-xs text-warning-ink" role="status">{t('portal:playgroundModelDenied')}</p>}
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
            <details
              open={toolsOpen}
              data-slot="playground-tools"
              className="group rounded-lg border border-border bg-card"
            >
              <summary
                onClick={(event) => {
                  event.preventDefault()
                  setToolsOpen((open) => !open)
                }}
                className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 [&::-webkit-details-marker]:hidden"
              >
                <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
                <Wrench aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1">{t('portal:playgroundTools')}</span>
                {toolsParsed.tools !== null && <Badge variant="muted">{t('portal:playgroundToolsCount', { n: toolsParsed.tools.length })}</Badge>}
              </summary>
              <div className="flex flex-col gap-2 border-t border-border p-3">
                <Field
                  label={t('portal:playgroundToolsJson')}
                  htmlFor={ids.tools}
                  hint={t('portal:playgroundToolsHint')}
                  error={toolsParsed.error === null ? null : t(toolsParsed.error === 'syntax' ? 'portal:playgroundToolsSyntax' : 'portal:playgroundToolsShape')}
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
                  <Button type="button" variant="outline" size="sm" onClick={() => setTools(EXAMPLE_TOOLS)}>{t('portal:playgroundToolsExample')}</Button>
                  <Button type="button" variant="ghost" size="sm" disabled={tools === ''} onClick={() => setTools('')}>{t('portal:playgroundToolsClear')}</Button>
                </div>
              </div>
            </details>
          </FieldGroup>

          <FieldGroup title={t('portal:playgroundSectionParams')}>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-2.5 text-xs text-muted-foreground" role="status">
              <span>{parameters.isFetching ? t('portal:playgroundParametersLoading') : parameters.isError ? t('portal:playgroundParametersUnavailable') : profile.known ? t('portal:playgroundParametersAuto') : t('portal:playgroundParametersUnknown')}</span>
              {(temperature !== '' || topP !== '' || maxTokens !== '' || reasoningEffort !== '' || thinkingBudget !== '') && (
                <Button type="button" variant="ghost" size="xs" className="shrink-0" onClick={resetParameters}>
                  <RotateCcw className="h-3 w-3" />
                  {t('portal:playgroundResetParams')}
                </Button>
              )}
            </div>
            {profile.efforts.length > 0 && <Field label={t('portal:playgroundEffort')} htmlFor={ids.effort} hint={t('portal:playgroundEffortHint')}>
              <Select id={ids.effort} className="w-full" value={effortValue} onChange={setReasoningEffort} options={[
                { value: '', label: t('portal:playgroundFollowModel', { level: profile.default_effort ?? '—' }) },
                ...profile.efforts.map((e) => ({ value: e, label: t(`portal:playgroundEffort_${e}`, { defaultValue: e }) })),
              ]} />
            </Field>}
            {profile.budget_min !== null && <Field label={t('portal:playgroundThinkingBudget')} htmlFor={ids.budget}
              hint={t('portal:playgroundBudgetHint')} error={budgetOk ? null : t('portal:playgroundBudgetRange', { min: profile.budget_min, max: profile.budget_max })}>
              <Input id={ids.budget} inputMode="numeric" value={thinkingBudget} placeholder={t('portal:playgroundAuto')} aria-invalid={!budgetOk} onChange={(e) => setThinkingBudget(e.target.value)} />
            </Field>}
            <div className="grid grid-cols-2 gap-2">
              <Field label="temperature" htmlFor={ids.temp} error={tempOk ? null : t('portal:playgroundRange', { min: 0, max: profile.temperature_max })}>
                <Input id={ids.temp} inputMode="decimal" disabled={!tempEnabled} value={tempEnabled ? temperature : ''} placeholder={tempEnabled ? t('portal:playgroundAuto') : t('portal:playgroundParameterManaged')} aria-invalid={!tempOk} onChange={(e) => setTemperature(e.target.value)} />
              </Field>
              <Field label="top_p" htmlFor={ids.topP} error={topPOk ? null : t('portal:playgroundRange', { min: 0, max: 1 })}>
                <Input id={ids.topP} inputMode="decimal" disabled={!topPEnabled} value={topPEnabled ? topP : ''} placeholder={topPEnabled ? t('portal:playgroundAuto') : t('portal:playgroundParameterManaged')} aria-invalid={!topPOk} onChange={(e) => setTopP(e.target.value)} />
              </Field>
              <Field className="col-span-2" label={t('portal:playgroundOutputCap')} htmlFor={ids.max} error={maxOk ? null : t('portal:playgroundPositiveInt')}>
                <Input id={ids.max} inputMode="numeric" value={maxTokens} placeholder={t('portal:playgroundAuto')} aria-invalid={!maxOk} onChange={(e) => setMaxTokens(e.target.value)} />
              </Field>
            </div>
          </FieldGroup>

          <FieldGroup title={t('portal:playgroundPresets')}>
            <div className="flex items-end gap-2">
              <Field label={t('portal:playgroundPresetName')} htmlFor={ids.preset} className="flex-1">
                <Input id={ids.preset} value={presetName} placeholder={t('portal:playgroundPresetPlaceholder')} onChange={(e) => setPresetName(e.target.value)} />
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
                      {/* 一键导入 = 应用到表单 + 存为本地预设，之后可自行改参数 */}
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
const TurnBubble = memo(function TurnBubble({ turn, locale, cost, onRegenerate, onToolResults }: { turn: Turn; locale: string; cost: number | null; onRegenerate?: () => void; onToolResults?: (results: Record<string, string>) => void }) {
  const { t } = useTranslation()
  if (turn.role === 'user') {
    return (
      <div className="flex justify-end" data-role="user">
        <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-sm bg-muted px-4 py-2.5 text-sm leading-6 text-foreground [overflow-wrap:anywhere]">{turn.content}</div>
      </div>
    )
  }
  const done = !turn.streaming && turn.error === undefined
  const speed = turn.usage ? outputSpeed(turn.usage.completion_tokens, turn.ttftMs, turn.durationMs) : null
  return (
    <div className="flex items-start gap-3" data-role="assistant">
      <span aria-hidden className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted/40 text-foreground/75">
        <Bot className="h-3.5 w-3.5" />
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="min-w-0 text-sm leading-6 text-foreground">
          {turn.reasoning !== undefined && turn.reasoning !== '' && (
            <details className="group mb-2.5 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-sm font-medium outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 [&::-webkit-details-marker]:hidden">
                <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />
                {t('portal:playgroundReasoning')}
              </summary>
              <div className="mt-1.5 whitespace-pre-wrap leading-5">{turn.reasoning}</div>
            </details>
          )}
          {turn.content !== '' && <Markdown source={turn.content} />}
          {turn.toolCalls !== undefined && turn.toolCalls.length > 0 && (
            <ToolCallList calls={turn.toolCalls} streaming={turn.streaming === true} onSubmit={onToolResults} />
          )}
          {done && turn.content === '' && (!turn.toolCalls || turn.toolCalls.length === 0) && (
            <p className="text-xs italic text-muted-foreground">{t('portal:playgroundStopped')}</p>
          )}
          {turn.streaming && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-current align-text-bottom" aria-hidden />}
          {turn.error !== undefined && (
            <div className="mt-1.5 flex flex-wrap items-start justify-between gap-2 rounded-lg border border-destructive-subtle-border bg-destructive-subtle px-3 py-2 text-xs text-destructive-ink" role="alert">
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
            {turn.via && <Badge variant="outline">{t('portal:playgroundVia', { name: turn.via })}</Badge>}
            {done && turn.model && <span className="font-mono text-foreground/75">{turn.model}</span>}
            {done && turn.usage && (
              <span>
                {t('portal:playgroundUsage', {
                  prompt: formatCount(turn.usage.prompt_tokens, locale),
                  completion: formatCount(turn.usage.completion_tokens, locale),
                })}
                {turn.usage.cached_tokens > 0 && ` · ${t('portal:playgroundCached', { n: formatCount(turn.usage.cached_tokens, locale) })}`}
              </span>
            )}
            {done && turn.ttftMs !== undefined && <span title={t('portal:playgroundTtftHint')}>{t('portal:playgroundTtft', { time: formatDuration(turn.ttftMs) })}</span>}
            {done && speed !== null && <span>{t('portal:playgroundSpeed', { n: speed.toFixed(speed >= 100 ? 0 : 1) })}</span>}
            {done && cost !== null && <span title={t('portal:playgroundCostHint')}>{t('portal:playgroundCost', { cost: formatMoneyAggregate(cost, locale, true) })}</span>}
            <span className="ml-auto flex items-center gap-0.5">
              {done && turn.content !== '' && <CopyButton value={turn.content} label={t('portal:playgroundCopyReply')} size="xs" />}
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
