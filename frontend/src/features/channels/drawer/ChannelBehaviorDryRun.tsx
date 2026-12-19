import { useMutation } from '@tanstack/react-query'
import { ArrowRight, Check, FlaskConical, Play, RotateCcw, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input, Label } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { channelSettingsForSave, type ChannelSettings } from '@/features/channels/types'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'

type IngressOption = 'chat_completions' | 'messages' | 'responses' | 'gemini' | 'responses_compact'

interface ConverterSummary {
  name: string
  from: string
  to: string
  quality: string
  is_native: boolean
}

interface RouteTrace {
  index: number
  incoming_path: string
  upstream_path: string
  matched: boolean
  miss_reason?: string
  converter?: string
}

interface ConditionTrace {
  field: string
  matcher: string
  matched: boolean
}

interface OverrideRejection {
  status: number
  reason: string
}

interface RuleTrace {
  index: number
  name?: string
  op: string
  enabled: boolean
  matched: boolean
  applied: boolean
  skip_reason?: string
  conditions: ConditionTrace[]
  rejected?: OverrideRejection
}

interface BodyDiffItem {
  path: string
  kind: 'added' | 'changed' | 'removed'
  before: unknown
  after: unknown
}

interface HeaderEntry {
  name: string
  value: string
}

interface HeaderDiffItem {
  name: string
  kind: 'added' | 'updated' | 'deleted'
  before: string | null
  after: string | null
}

interface SimulateBehaviorResponse {
  provider: string
  ingress: string
  ingress_endpoint: string
  requested_model: string
  upstream_model: string
  model_mapped: boolean
  stream: boolean
  route: {
    mode: 'advanced_route' | 'builtin_adapter' | 'unsupported'
    matched_route_index: number | null
    upstream_endpoint: string | null
    upstream_url: string | null
    pass_through_body: boolean
    converter: ConverterSummary | null
    error: string | null
    traces: RouteTrace[]
  }
  shaping: {
    stripped_fields: string[]
    injected_fields: string[]
    body_changed: boolean
    rejected: OverrideRejection | null
    rule_traces: RuleTrace[]
    body_before: Record<string, unknown>
    body_after: Record<string, unknown>
    body_diff: BodyDiffItem[]
    headers_before: HeaderEntry[]
    headers_after: HeaderEntry[]
    header_changes: HeaderDiffItem[]
  }
}

const INGRESS_OPTIONS: readonly { value: IngressOption; label: string }[] = [
  { value: 'chat_completions', label: '/v1/chat/completions (OpenAI Chat)' },
  { value: 'messages', label: '/v1/messages (Anthropic Messages)' },
  { value: 'responses', label: '/v1/responses (OpenAI Responses)' },
  { value: 'gemini', label: '/v1beta/models/{model}:generateContent (Gemini)' },
  { value: 'responses_compact', label: '/v1/responses/compact (Responses Compact)' },
]

function buildSampleBody(ingress: IngressOption, model: string, stream: boolean): string {
  const m = model.trim() || 'gpt-5'
  switch (ingress) {
    case 'messages':
      return JSON.stringify(
        {
          model: m,
          stream,
          temperature: 1.0,
          max_tokens: 1024,
          messages: [{ role: 'user', content: 'Hello' }],
        },
        null,
        2,
      )
    case 'responses':
      return JSON.stringify(
        {
          model: m,
          stream,
          temperature: 1.0,
          input: 'Hello',
        },
        null,
        2,
      )
    case 'responses_compact':
      return JSON.stringify({ model: m, input: 'Hello' }, null, 2)
    case 'gemini':
      return JSON.stringify(
        {
          contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
          generationConfig: { temperature: 1.0, maxOutputTokens: 1024 },
        },
        null,
        2,
      )
    case 'chat_completions':
    default:
      return JSON.stringify(
        {
          model: m,
          stream,
          temperature: 1.2,
          top_p: 0.95,
          max_tokens: 2048,
          messages: [{ role: 'user', content: 'Hello' }],
        },
        null,
        2,
      )
  }
}

function parseSampleBody(text: string): Record<string, unknown> | null {
  try {
    const body: unknown = JSON.parse(text)
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null
  } catch {
    return null
  }
}

function parseClientHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const sep = trimmed.indexOf(':')
    if (sep <= 0) continue
    const key = trimmed.slice(0, sep).trim()
    const val = trimmed.slice(sep + 1).trim()
    if (key) out[key] = val
  }
  return out
}

function formatCompactJson(value: unknown): string {
  if (value === undefined) return '—'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function qualityBadgeVariant(quality: string): 'success' | 'info' | 'warning' | 'destructive' | 'muted' {
  switch (quality) {
    case 'native':
      return 'success'
    case 'good':
      return 'info'
    case 'fair':
      return 'warning'
    case 'discouraged':
      return 'destructive'
    default:
      return 'muted'
  }
}

/// 渠道声明式行为 Dry-Run 试跑预览面板：
/// 直接向 `POST /admin/channels/simulate-behavior` 提交当前未保存草稿，
/// 零副作用实时验证路由匹配、渲染 URL、协议转换、Header 补丁、请求体 Diff 与拒单短路。
export function ChannelBehaviorDryRun({
  provider,
  apiBase,
  models,
  modelMapping,
  settings,
  behaviorValid,
}: {
  provider: string
  apiBase: string
  models: string[]
  modelMapping: Record<string, string>
  settings: ChannelSettings
  behaviorValid: boolean
}) {
  const { t } = useTranslation()
  const initialModel = models[0] ?? 'gpt-5'
  const [ingress, setIngress] = useState<IngressOption>('chat_completions')
  const [model, setModel] = useState(initialModel)
  const [stream, setStream] = useState(false)
  const [userAgent, setUserAgent] = useState('')
  const [headersText, setHeadersText] = useState('')
  const [drafts, setDrafts] = useState<Partial<Record<IngressOption, { text: string; invalid?: boolean }>>>({})
  const [showRawJson, setShowRawJson] = useState(false)
  const draft = drafts[ingress]
  const bodyText = draft?.text ?? buildSampleBody(ingress, model, stream)
  const editBody = (text: string, invalid = false) => setDrafts({ ...drafts, [ingress]: { text, invalid } })

  const makeRequest = (body: Record<string, unknown>) => ({
    provider,
    api_base: apiBase.trim() || null,
    model_mapping: Object.keys(modelMapping).length > 0 ? modelMapping : null,
    settings: channelSettingsForSave(settings),
    ingress,
    model: model.trim(),
    stream,
    user_agent: userAgent.trim() || null,
    client_headers: parseClientHeaders(headersText),
    body,
  })
  const run = useMutation({
    meta: { inlineError: true },
    mutationFn: (body: ReturnType<typeof makeRequest>) =>
      apiFetch<SimulateBehaviorResponse>('/admin/channels/simulate-behavior', { method: 'POST', body }),
  })

  const snapshot = () => JSON.stringify([
    provider, apiBase, models, modelMapping, settings, ingress, model, stream, userAgent, headersText, bodyText,
  ])
  const [submitted, setSubmitted] = useState<string | null>(null)
  // 改回原值也不能让已经失效的慢响应重新出现。
  if (submitted !== null && (!behaviorValid || submitted !== snapshot())) setSubmitted(null)
  const stale = !run.isIdle && submitted === null
  const pending = run.isPending && !stale
  const canRun = behaviorValid && model.trim() !== '' && !pending
  const handleRun = () => {
    if (!canRun) return
    const body = parseSampleBody(bodyText)
    if (!body) {
      editBody(bodyText, true)
      document.getElementById('dry-run-body')?.focus()
      return
    }
    setSubmitted(snapshot())
    run.mutate(makeRequest(body))
  }

  const data = stale ? undefined : run.data
  const ruleCount = (settings.request_overrides?.length ?? 0) + (settings.advanced_routes?.length ?? 0)
  const summary =
    ruleCount > 0
      ? t('admin:behaviorDryRunSummaryCount', { n: ruleCount })
      : t('admin:behaviorDryRunSummaryDefault')

  const missReasonLabel = (reason?: string) => {
    if (!reason) return ''
    const key = `admin:behaviorDryRunRouteMiss_${reason}`
    const label = t(key)
    return label === key ? reason : label
  }

  const skipReasonLabel = (reason?: string) => {
    if (!reason) return ''
    const key = `admin:behaviorDryRunRuleSkip_${reason}`
    const label = t(key)
    return label === key ? reason : label
  }

  return (
    <OptionalSection
      id="channel-behavior-dry-run"
      title={t('admin:behaviorDryRunTitle')}
      summary={summary}
      hint={t('admin:behaviorDryRunHint')}
    >
      <div data-slot="channel-behavior-dry-run" className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor="dry-run-ingress" className="text-[11px] text-muted-foreground">
              {t('admin:behaviorDryRunIngress')}
            </Label>
            <Select
              id="dry-run-ingress"
              size="sm"
              value={ingress}
              onChange={(next) => setIngress(next as IngressOption)}
              options={[...INGRESS_OPTIONS]}
            />
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="dry-run-model" className="text-[11px] text-muted-foreground">
              {t('admin:behaviorDryRunModel')}
            </Label>
            <Input
              id="dry-run-model"
              className="h-8 font-mono text-base md:text-xs"
              list="dry-run-channel-models"
              value={model}
              placeholder="gpt-5"
              onChange={(e) => setModel(e.target.value)}
            />
            {models.length > 0 && (
              <datalist id="dry-run-channel-models">
                {models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="dry-run-ua" className="text-[11px] text-muted-foreground">
              {t('admin:behaviorDryRunUserAgent')}
            </Label>
            <Input
              id="dry-run-ua"
              className="h-8 font-mono text-base md:text-xs"
              value={userAgent}
              placeholder="ClaudeCode/2.1"
              onChange={(e) => setUserAgent(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="dry-run-headers" className="text-[11px] text-muted-foreground">
              {t('admin:behaviorDryRunClientHeaders')}
            </Label>
            <Input
              id="dry-run-headers"
              className="h-8 font-mono text-base md:text-xs"
              value={headersText}
              placeholder="X-Tenant-Id: acme"
              onChange={(e) => setHeadersText(e.target.value)}
            />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="dry-run-body" className="text-[11px] text-muted-foreground">
              {t('admin:behaviorDryRunSampleBody')}
            </Label>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px] text-muted-foreground"
              onClick={() => setDrafts({ ...drafts, [ingress]: undefined })}
            >
              <RotateCcw aria-hidden className="h-3 w-3" />
              {t('admin:behaviorDryRunResetSample')}
            </Button>
          </div>
          <Textarea
            id="dry-run-body"
            rows={5}
            value={bodyText}
            aria-invalid={draft?.invalid ?? false}
            aria-describedby={draft?.invalid ? 'dry-run-body-error' : undefined}
            onChange={(e) => {
              const text = e.target.value
              editBody(text, draft?.invalid && !parseSampleBody(text))
            }}
          />
          {draft?.invalid && (
            <p id="dry-run-body-error" role="alert" className="text-xs text-destructive-ink">
              {t('admin:behaviorDryRunInvalidJson')}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <Switch
            label={t('admin:behaviorDryRunStream')}
            checked={stream}
            onChange={setStream}
          />
          <Button
            type="button"
            size="sm"
            loading={pending}
            disabled={!canRun}
            onClick={handleRun}
          >
            <Play aria-hidden className="h-3.5 w-3.5" />
            {t('admin:behaviorDryRunRun')}
          </Button>
        </div>

        {stale ? (
          <p role="status" className="text-sm text-warning-ink">{t('admin:workspaceRerun')}</p>
        ) : run.isError && (
          <Alert tone="destructive">{describeError(run.error)}</Alert>
        )}

        {data && (
          <div data-slot="behavior-dry-run-result" className="flex flex-col gap-3 pt-1">
            {data.shaping.rejected && (
              <Alert tone="destructive" title={t('admin:behaviorDryRunRejectedTitle')}>
                <span className="font-mono">
                  HTTP {data.shaping.rejected.status} · {data.shaping.rejected.reason}
                </span>
              </Alert>
            )}

            {/* 1. 路由与协议解析 */}
            <div className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-card p-3 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <FlaskConical aria-hidden className="h-3.5 w-3.5 text-primary-ink" />
                  <span className="text-xs font-semibold text-foreground">
                    {t('admin:behaviorDryRunRouteCard')}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {data.route.mode === 'advanced_route' && (
                    <Badge variant="info">
                      {t('admin:behaviorDryRunModeAdvanced', {
                        n: (data.route.matched_route_index ?? 0) + 1,
                      })}
                    </Badge>
                  )}
                  {data.route.mode === 'builtin_adapter' && (
                    <Badge variant="muted">{t('admin:behaviorDryRunModeBuiltin')}</Badge>
                  )}
                  {data.route.mode === 'unsupported' && (
                    <Badge variant="destructive">{t('admin:behaviorDryRunModeUnsupported')}</Badge>
                  )}
                  {data.route.pass_through_body && (
                    <Badge variant="warning">{t('admin:behaviorDryRunPassThrough')}</Badge>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 rounded-lg bg-muted/35 p-2.5 text-xs sm:grid-cols-2">
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-muted-foreground">
                    {t('admin:behaviorDryRunResolvedModel')}
                  </span>
                  <span className="inline-flex flex-wrap items-center gap-1 font-mono text-foreground">
                    <span>{data.requested_model}</span>
                    {data.model_mapped && (
                      <>
                        <ArrowRight aria-hidden className="h-3 w-3 text-muted-foreground" />
                        <span className="font-semibold text-primary-ink">{data.upstream_model}</span>
                      </>
                    )}
                  </span>
                </div>

                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-muted-foreground">
                    {t('admin:behaviorDryRunConverter')}
                  </span>
                  {data.route.converter ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="font-mono text-foreground">{data.route.converter.name}</code>
                      <Badge
                        variant={qualityBadgeVariant(data.route.converter.quality)}
                        className="min-h-4 px-1.5 py-0 text-[10px]"
                      >
                        {data.route.converter.quality}
                      </Badge>
                    </div>
                  ) : (
                    <span className="text-destructive-ink">{data.route.error ?? '—'}</span>
                  )}
                </div>

                {data.route.upstream_url && (
                  <div className="flex flex-col gap-0.5 sm:col-span-2">
                    <span className="text-[11px] text-muted-foreground">
                      {t('admin:behaviorDryRunUpstreamUrl')}
                    </span>
                    <code
                      data-slot="dry-run-upstream-url"
                      className="break-all font-mono text-[11.5px] text-foreground"
                    >
                      {data.route.upstream_url}
                    </code>
                  </div>
                )}
              </div>

              {data.route.traces.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {t('admin:behaviorDryRunRouteTraces')}
                  </span>
                  <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70">
                    {data.route.traces.map((tr) => (
                      <div
                        key={tr.index}
                        className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px]">
                          <span className="text-muted-foreground tabular-nums">#{tr.index + 1}</span>
                          <span className="truncate text-foreground">
                            {tr.incoming_path} → {tr.upstream_path}
                          </span>
                        </div>
                        {tr.matched ? (
                          <Badge variant="success" className="min-h-5 px-1.5 py-0 text-[10.5px]">
                            {t('admin:behaviorDryRunMatched')}
                          </Badge>
                        ) : (
                          <Badge variant="muted" className="min-h-5 px-1.5 py-0 text-[10.5px]">
                            {missReasonLabel(tr.miss_reason)}
                          </Badge>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* 2. 规则命中轨迹 */}
            {(data.shaping.stripped_fields.length > 0 ||
              data.shaping.injected_fields.length > 0 ||
              data.shaping.rule_traces.length > 0) && (
              <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-card p-3 shadow-xs">
                <span className="text-xs font-semibold text-foreground">
                  {t('admin:behaviorDryRunRuleTraces')}
                </span>

                {(data.shaping.stripped_fields.length > 0 || data.shaping.injected_fields.length > 0) && (
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    {data.shaping.stripped_fields.map((field) => (
                      <Badge key={`strip-${field}`} variant="destructive" className="font-mono">
                        - {field}
                      </Badge>
                    ))}
                    {data.shaping.injected_fields.map((field) => (
                      <Badge key={`inject-${field}`} variant="success" className="font-mono">
                        + {field}
                      </Badge>
                    ))}
                  </div>
                )}

                {data.shaping.rule_traces.length > 0 && (
                  <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70">
                    {data.shaping.rule_traces.map((tr) => (
                      <div key={tr.index} data-slot="dry-run-rule-trace" className="flex flex-col gap-1.5 px-2.5 py-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                              #{tr.index + 1}
                            </span>
                            <span className="truncate font-medium text-foreground">
                              {tr.name || tr.op}
                            </span>
                            <Badge variant="muted" className="min-h-4 px-1.5 py-0 font-mono text-[10px]">
                              {tr.op}
                            </Badge>
                          </div>
                          {tr.rejected ? (
                            <Badge variant="destructive" className="min-h-5 px-1.5 py-0 text-[10.5px]">
                              HTTP {tr.rejected.status}
                            </Badge>
                          ) : tr.applied ? (
                            <Badge variant="success" className="min-h-5 px-1.5 py-0 text-[10.5px]">
                              {t('admin:behaviorDryRunApplied')}
                            </Badge>
                          ) : (
                            <Badge
                              variant={tr.skip_reason === 'short_circuited' ? 'warning' : 'muted'}
                              className="min-h-5 px-1.5 py-0 text-[10.5px]"
                            >
                              {skipReasonLabel(tr.skip_reason)}
                            </Badge>
                          )}
                        </div>

                        {tr.conditions.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {tr.conditions.map((cond, cIdx) => (
                              <span
                                key={`${tr.index}-${cIdx}`}
                                className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/30 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                              >
                                {cond.matched ? (
                                  <Check aria-hidden className="h-3 w-3 text-success-ink" />
                                ) : (
                                  <X aria-hidden className="h-3 w-3 text-destructive-ink" />
                                )}
                                <span>
                                  {cond.field} {cond.matcher}
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 3. 请求体 Diff 与出站 Headers */}
            <div className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-card p-3 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">
                  {t('admin:behaviorDryRunDiffCard')}
                </span>
                <button type="button" aria-expanded={showRawJson} className="disclosure-trigger disclosure-inline text-muted-foreground"
                  onClick={() => setShowRawJson(v => !v)}>
                  {showRawJson ? t('admin:behaviorDryRunHideRaw') : t('admin:behaviorDryRunShowRaw')}
                </button>
              </div>

              {data.shaping.body_diff.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('admin:behaviorDryRunNoBodyDiff')}</p>
              ) : (
                <div
                  data-slot="dry-run-body-diff"
                  className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70"
                >
                  {data.shaping.body_diff.map((item) => (
                    <div
                      key={item.path}
                      className="flex flex-wrap items-baseline justify-between gap-2 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex items-center gap-1.5">
                        <Badge
                          variant={
                            item.kind === 'added'
                              ? 'success'
                              : item.kind === 'removed'
                                ? 'destructive'
                                : 'warning'
                          }
                          className="min-h-4 px-1.5 py-0 font-mono text-[10px]"
                        >
                          {item.kind === 'added' ? '+' : item.kind === 'removed' ? '-' : '~'}
                        </Badge>
                        <code className="font-mono font-medium text-foreground">{item.path}</code>
                      </div>
                      <code className="break-all font-mono text-[11px] text-muted-foreground">
                        {item.kind === 'added'
                          ? formatCompactJson(item.after)
                          : item.kind === 'removed'
                            ? formatCompactJson(item.before)
                            : `${formatCompactJson(item.before)} → ${formatCompactJson(item.after)}`}
                      </code>
                    </div>
                  ))}
                </div>
              )}

              {(data.shaping.headers_after.length > 0 || data.shaping.header_changes.length > 0) && (
                <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {t('admin:behaviorDryRunHeaders')}
                  </span>
                  <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70">
                    {data.shaping.headers_after.map((h) => {
                      const diff = data.shaping.header_changes.find(
                        (c) => c.name.toLowerCase() === h.name.toLowerCase(),
                      )
                      return (
                        <div
                          key={h.name}
                          className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                        >
                          <div className="flex items-center gap-1.5">
                            <code className="font-mono font-medium text-foreground">{h.name}</code>
                            {diff?.kind === 'added' && (
                              <Badge variant="success" className="min-h-4 px-1.5 py-0 text-[10px]">
                                +
                              </Badge>
                            )}
                            {diff?.kind === 'updated' && (
                              <Badge variant="warning" className="min-h-4 px-1.5 py-0 text-[10px]">
                                ~
                              </Badge>
                            )}
                          </div>
                          <code className="break-all font-mono text-[11px] text-muted-foreground">
                            {h.value}
                          </code>
                        </div>
                      )
                    })}
                    {data.shaping.header_changes
                      .filter((c) => c.kind === 'deleted')
                      .map((c) => (
                        <div
                          key={`del-${c.name}`}
                          className="flex flex-wrap items-center justify-between gap-2 bg-muted/25 px-2.5 py-1.5 text-xs"
                        >
                          <div className="flex items-center gap-1.5">
                            <code className="font-mono text-muted-foreground line-through">
                              {c.name}
                            </code>
                            <Badge variant="destructive" className="min-h-4 px-1.5 py-0 text-[10px]">
                              -
                            </Badge>
                          </div>
                          <code className="font-mono text-[11px] text-muted-foreground line-through">
                            {c.before ?? ''}
                          </code>
                        </div>
                      ))}
                  </div>
                </div>
              )}

              {showRawJson && (
                <div className="grid grid-cols-1 gap-2 border-t border-border/60 pt-2.5 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t('admin:behaviorDryRunRawBefore')}
                    </span>
                    <pre className="max-h-52 overflow-auto rounded-lg border border-border/70 bg-muted/30 p-2 font-mono text-[11px] leading-4 text-foreground">
                      {JSON.stringify(data.shaping.body_before, null, 2)}
                    </pre>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t('admin:behaviorDryRunRawAfter')}
                    </span>
                    <pre className="max-h-52 overflow-auto rounded-lg border border-border/70 bg-muted/30 p-2 font-mono text-[11px] leading-4 text-foreground">
                      {JSON.stringify(data.shaping.body_after, null, 2)}
                    </pre>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </OptionalSection>
  )
}
