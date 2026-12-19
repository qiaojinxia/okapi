import { useMutation } from '@tanstack/react-query'
import { Play } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { costMilliToRatio } from '@/features/channels/types'
import { Switch } from '@/components/ui/switch'
import {
  AFFINITY_LABEL,
  ROLE_LABEL,
  STRATEGY_LABEL,
  normalizePolicyForSubmit,
  roleOf,
  strategyOf,
} from '@/features/pools/types'
import type {
  AffinityMode,
  DecisionTrace,
  PoolPolicy,
  SimulatePoolResponse,
} from '@/features/pools/types'
import { apiFetch } from '@/lib/api'
import { maskEmails } from '@/lib/mask'

function TraceView({ title, trace }: { title: string; trace: DecisionTrace }) {
  const { t, i18n } = useTranslation()
  const eff = trace.effective_policy
  const affinityKey =
    eff.affinity_mode === 'strict' || eff.affinity_mode === 'off'
      ? AFFINITY_LABEL[eff.affinity_mode as AffinityMode]
      : AFFINITY_LABEL.prefer_warm

  return (
    <section className="flex min-w-0 flex-col gap-3 border-t border-border/70 pt-4 text-[13px] leading-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{t('admin:poolPolicyVersion', { v: trace.policy_version })}</span>
          <span className={trace.canary_selected ? 'text-info-ink' : undefined}>
            {trace.canary_selected ? t('admin:poolSimCanaryHit') : t('admin:poolSimCanaryMiss')}
          </span>
        </div>
      </div>

      <dl className="grid grid-cols-[fit-content(42%)_minmax(0,1fr)] gap-x-3 gap-y-1.5 [&_dt]:text-muted-foreground">
        <dt>{t('admin:poolSimPoolChain')}</dt>
        <dd className="font-mono">{eff.pool_chain.join(' → ')}</dd>
        <dt>{t('admin:poolStrategy')}</dt>
        <dd>{t(STRATEGY_LABEL[strategyOf(eff.strategy)])}</dd>
        <dt>{t('admin:poolAffinityMode')}</dt>
        <dd>{t(affinityKey)}</dd>
        <dt>{t('admin:poolSimMatchedRules')}</dt>
        <dd className={eff.matched_rules.length === 0 ? 'text-muted-foreground' : 'font-mono'}>
          {eff.matched_rules.length === 0 ? t('admin:poolSimNoRules') : eff.matched_rules.join(', ')}
        </dd>
      </dl>

      <div className="flex flex-col gap-2">
        <h4 className="font-semibold text-foreground">
          {t('admin:poolSimOrdered', { n: trace.ordered_candidates.length })}
        </h4>
        {trace.ordered_candidates.length === 0 ? (
          <p className="text-destructive-ink">{t('admin:poolSimNoOrdered')}</p>
        ) : (
          <ol className="divide-y divide-border/60">
            {trace.ordered_candidates.map((c, idx) => (
              <li
                key={`${c.channel_key_id}-${idx}`}
                className="flex min-w-0 flex-col gap-1.5 py-3 first:pt-0 last:pb-0"
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="inline-flex min-w-0 items-baseline gap-2">
                    <span className="shrink-0 text-muted-foreground tabular-nums">#{idx + 1}</span>
                    <span className="min-w-0 text-sm font-medium text-foreground">{maskEmails(c.channel_name)}</span>
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">{c.provider}</span>
                  <Badge variant={c.pool_role === 'canary' ? 'info' : 'muted'}>
                    {t(ROLE_LABEL[roleOf(c.pool_role)])}
                  </Badge>
                  {c.pool_rank > 0 && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {t('admin:poolCandidateRank', { n: c.pool_rank })}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs leading-5 text-muted-foreground tabular-nums">
                  <span>{t('admin:priority')} {c.priority}</span>
                  <span>{t('admin:keyWeight')} {c.weight}</span>
                  <span>{t('admin:channelCostMilli')} ×{costMilliToRatio(c.cost_milli)}</span>
                  {c.urgency_score !== undefined && (
                    <span className="text-info-ink">
                      {t('admin:poolSimUrgencyBadge', {
                        score: c.urgency_score,
                        window: c.dominant_window ?? '—',
                      })}
                    </span>
                  )}
                  {c.quality_status && <span className={c.quality_status === 'healthy' ? undefined : 'text-warning-ink'}>
                    {t(`admin:poolSimQuality_${c.quality_status}`)}
                  </span>}
                  {c.error_rate_milli !== undefined && c.error_rate_milli > 0 && <span className="text-destructive-ink">
                    {t('admin:errorRate')} {(c.error_rate_milli / 10).toFixed(1)}%
                  </span>}
                  {c.latency_ms !== undefined && <span>{c.latency_ms.toLocaleString(i18n.language)} ms</span>}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>

      {trace.rejected_candidates.length > 0 && (
        <div className="flex flex-col gap-2">
          <h4 className="font-semibold text-foreground">
            {t('admin:poolSimRejected', { n: trace.rejected_candidates.length })}
          </h4>
          <ul className="divide-y divide-border/60">
            {trace.rejected_candidates.map((r, idx) => (
              <li
                key={`${r.channel_key_id}-${idx}`}
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-3 first:pt-0 last:pb-0"
              >
                <span>
                  {maskEmails(r.channel_name)} <span className="font-mono text-xs text-muted-foreground">{r.provider}</span>
                </span>
                <span className="text-xs leading-5 text-warning-ink">
                  {t(`admin:poolSimReason_${r.reason}`, { defaultValue: r.reason })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

/// 策略模拟（Dry-Run）面板：调用 `POST /admin/pools/{code}/simulate`，支持对比已保存策略与当前草稿。
export function PoolSimulatePanel({
  poolCode,
  draftPolicy,
  suggestedModels,
}: {
  poolCode: string
  draftPolicy: PoolPolicy
  suggestedModels: string[]
}) {
  const { t } = useTranslation()
  const [modelDraft, setModel] = useState<string>()
  const model = modelDraft ?? suggestedModels[0] ?? ''
  const [promptTokens, setPromptTokens] = useState('1000')
  const [hasTools, setHasTools] = useState(false)
  const [sessionKey, setSessionKey] = useState('')
  const [compareDraft, setCompareDraft] = useState(true)

  const request = {
    model: model.trim(),
    prompt_tokens: Math.max(0, Number.parseInt(promptTokens, 10) || 0),
    has_tools: hasTools,
    session_key: sessionKey.trim() === '' ? null : sessionKey.trim(),
    draft_policy: compareDraft ? normalizePolicyForSubmit(draftPolicy) : null,
  }
  const run = useMutation({
    mutationFn: (body: typeof request) =>
      apiFetch<SimulatePoolResponse>(`/admin/pools/${encodeURIComponent(poolCode)}/simulate`, {
        method: 'POST', body,
      }),
  })
  const current = JSON.stringify(run.variables) === JSON.stringify(request)
  const results = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const target = results.current
    if (!run.isSuccess || !target?.getClientRects().length) return
    const side = target.closest('aside')
    if (side && side.scrollHeight > side.clientHeight) {
      side.scrollTop += target.getBoundingClientRect().top - side.getBoundingClientRect().top
    } else {
      target.scrollIntoView({ block: 'start' })
    }
  }, [run.isSuccess])

  return (
    <div className="form-sections">
      <FieldGroup title={t('admin:poolSimTitle')} hint={t('admin:poolSimHint')} className="gap-3">
        <div className="grid min-w-0 grid-cols-1 items-end gap-3 @min-[23rem]/simulation:grid-cols-[8rem_minmax(0,1fr)]
          [&_label]:text-[13px] [&_label]:leading-5 [&_label]:text-foreground max-md:[&_input]:min-h-11 pointer-coarse:[&_input]:min-h-11">
          <div className="col-span-full flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="sim-model">{t('admin:poolSimModel')}</Label>
            <Input
              id="sim-model"
              className="font-mono text-base md:text-sm"
              list={`sim-models-${poolCode}`}
              placeholder={t('admin:poolSimModelPlaceholder')}
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
            {suggestedModels.length > 0 && (
              <datalist id={`sim-models-${poolCode}`}>
                {suggestedModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="sim-tokens">{t('admin:poolSimPromptTokens')}</Label>
            <Input
              id="sim-tokens"
              type="number"
              min={0}
              value={promptTokens}
              onChange={(e) => setPromptTokens(e.target.value)}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="sim-session">{t('admin:poolSimSessionKey')}</Label>
            <Input
              id="sim-session"
              className="font-mono text-base md:text-sm"
              placeholder={t('admin:poolSimSessionPlaceholder')}
              value={sessionKey}
              onChange={(e) => setSessionKey(e.target.value)}
            />
          </div>
        </div>

        <Switch
          checked={hasTools}
          onChange={setHasTools}
          label={t('admin:poolSimHasTools')}
          className="items-center max-md:min-h-11 pointer-coarse:min-h-11"
        />
        <Switch
          checked={compareDraft}
          onChange={setCompareDraft}
          label={t('admin:poolSimCompareDraft')}
          className="items-center max-md:min-h-11 pointer-coarse:min-h-11"
        />

        <Button
          variant="outline"
          className="self-start max-md:min-h-11 pointer-coarse:min-h-11"
          loading={run.isPending}
          onClick={() => {
            if (model.trim() === '') {
              document.getElementById('sim-model')?.focus()
              return
            }
            run.mutate(request)
          }}
        >
          <Play aria-hidden className="size-4" />
          {t('admin:poolSimRun')}
        </Button>
      </FieldGroup>

      {run.data && !current && <p role="status" className="text-sm text-warning-ink">{t('admin:workspaceRerun')}</p>}
      {run.data && current && (
        <div ref={results} className="flex scroll-mt-2 flex-col gap-3 [overflow-wrap:anywhere]">
          <TraceView title={t('admin:poolSimSaved')} trace={run.data.saved} />
          {run.data.draft && (
            <TraceView title={t('admin:poolSimDraft')} trace={run.data.draft} />
          )}
        </div>
      )}
    </div>
  )
}
