import {
  AlertTriangle,
  Binary,
  CheckCircle2,
  Cpu,
  Fingerprint,
  Info,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import type {
  ChallengeSampleSummary,
  CheckStatus,
  ClaimStatus,
  FingerprintReport,
  OverallVerdict,
  ProtocolCheckResult,
  TokenizerPosterior,
  TokenizerReport,
  TokenizerVerdict,
  VerifyReport,
} from '@/features/channels/channel-verify-api'
import { cn } from '@/lib/utils'

function pct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return `${(v * 100).toFixed(1)}%`
}

function statusVariant(status: CheckStatus): 'success' | 'warning' | 'destructive' | 'muted' {
  switch (status) {
    case 'pass':
      return 'success'
    case 'warn':
      return 'warning'
    case 'fail':
    case 'error':
      return 'destructive'
    case 'skipped':
      return 'muted'
  }
}

function claimVariant(status: ClaimStatus): 'success' | 'warning' | 'destructive' {
  switch (status) {
    case 'consistent':
      return 'success'
    case 'uncertain':
      return 'warning'
    case 'inconsistent':
      return 'destructive'
  }
}

function verdictStyle(verdict: OverallVerdict): {
  box: string
  badge: 'success' | 'warning' | 'destructive'
  Icon: typeof ShieldCheck
} {
  switch (verdict) {
    case 'verified':
      return {
        box: 'border-success-subtle-border bg-success-subtle text-foreground',
        badge: 'success',
        Icon: ShieldCheck,
      }
    case 'warning':
      return {
        box: 'border-warning-subtle-border bg-warning-subtle text-foreground',
        badge: 'warning',
        Icon: ShieldAlert,
      }
    case 'mismatch':
    case 'error':
      return {
        box: 'border-destructive-subtle-border bg-destructive-subtle text-foreground',
        badge: 'destructive',
        Icon: ShieldX,
      }
  }
}

export function VerdictBanner({ report }: { report: VerifyReport }) {
  const { t, i18n } = useTranslation()
  const style = verdictStyle(report.verdict)
  const Icon = style.Icon
  return (
    <section
      data-slot="verify-verdict"
      data-verdict={report.verdict}
      className={cn('flex flex-col gap-2.5 rounded-xl border p-4', style.box)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <Icon className="h-5 w-5 shrink-0" />
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">
              {t(`admin:channelVerifyVerdict_${report.verdict}`)}
            </h3>
            <Badge variant={style.badge} dot={report.verdict !== 'verified'}>
              {t(`admin:channelVerifyVerdictTag_${report.verdict}`)}
            </Badge>
          </div>
        </div>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {t('admin:channelTryTotal', { ms: report.elapsed_ms.toLocaleString(i18n.language) })}
        </span>
      </div>
      {report.warnings.length > 0 && (
        <ul className="flex flex-col gap-1.5 border-t border-border/50 pt-2.5 text-xs">
          {report.warnings.map((w, idx) => (
            <li key={`${w.code}-${idx}`} className="flex items-start gap-2">
              {w.severity === 'error' ? (
                <ShieldX className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive-ink" />
              ) : w.severity === 'warn' ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning-ink" />
              ) : (
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-info-ink" />
              )}
              <span className="min-w-0 leading-5 text-foreground/90 break-words [overflow-wrap:anywhere]">
                {t(`admin:channelVerifyWarn_${w.code}`, { defaultValue: w.message })}
                {w.code !== 'mimic_profile_active' && w.code !== 'declared_model_not_in_bank' && (
                  <span className="ml-1.5 text-muted-foreground">({w.message})</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function ProtocolCard({ protocol }: { protocol: ProtocolCheckResult }) {
  const { t, i18n } = useTranslation()
  return (
    <section
      data-slot="verify-protocol-card"
      className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-4 shadow-xs"
    >
      <div className="flex items-center gap-2">
        <Cpu className="h-4 w-4 text-primary" />
        <h3 className="text-[13.5px] font-semibold">{t('admin:channelVerifyCheckProtocol')}</h3>
      </div>

      <div className="grid gap-2.5 sm:grid-cols-3">
        {/* 返回模型名 */}
        <div
          data-slot="verify-protocol-model"
          className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-muted/35 p-3"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
              {t('admin:channelVerifyModelName')}
            </span>
            <Badge variant={statusVariant(protocol.model_name.status)} dot={protocol.model_name.status !== 'pass'} className="shrink-0">
              {t(`admin:channelVerifyStatus_${protocol.model_name.status}`)}
            </Badge>
          </div>
          <div className="font-mono text-xs font-medium break-words text-foreground [overflow-wrap:anywhere]">
            {protocol.model_name.response_model ?? '—'}
          </div>
          <div className="text-[11px] leading-relaxed text-muted-foreground break-words [overflow-wrap:anywhere]">
            {protocol.model_name.declared_family && protocol.model_name.response_family
              ? `${protocol.model_name.declared_family} ↔ ${protocol.model_name.response_family}`
              : protocol.model_name.detail ?? protocol.model_name.upstream_model}
          </div>
        </div>

        {/* Tool Calling Nonce */}
        <div
          data-slot="verify-protocol-tool-call"
          className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-muted/35 p-3"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
              {t('admin:channelVerifyToolCall')}
            </span>
            <Badge variant={statusVariant(protocol.tool_call.status)} dot={protocol.tool_call.status !== 'pass'} className="shrink-0">
              {t(`admin:channelVerifyStatus_${protocol.tool_call.status}`)}
            </Badge>
          </div>
          <div className="font-mono text-xs text-foreground tabular-nums break-words [overflow-wrap:anywhere]">
            {protocol.tool_call.nonce}
          </div>
          <div className="text-[11px] leading-relaxed text-muted-foreground tabular-nums break-words [overflow-wrap:anywhere]">
            {protocol.tool_call.detail
              ? protocol.tool_call.detail
              : t('admin:channelVerifyToolCallOk', { ms: protocol.tool_call.latency_ms.toLocaleString(i18n.language) })}
          </div>
        </div>

        {/* Anthropic Thinking Signature */}
        <div
          data-slot="verify-protocol-signature"
          className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-muted/35 p-3"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
              {t('admin:channelVerifySignature')}
            </span>
            <Badge variant={statusVariant(protocol.signature.status)} dot={protocol.signature.status !== 'pass'} className="shrink-0">
              {t(`admin:channelVerifyStatus_${protocol.signature.status}`)}
            </Badge>
          </div>
          <div className="font-mono text-xs text-foreground tabular-nums break-words [overflow-wrap:anywhere]">
            {protocol.signature.has_signature
              ? t('admin:channelVerifySignatureBytes', {
                  bytes: protocol.signature.signature_len ?? 0,
                  mode: protocol.signature.thinking_mode ?? 'thinking',
                })
              : protocol.signature.applicable
                ? t('admin:channelVerifySignatureAbsent')
                : t('admin:channelVerifyNotApplicable')}
          </div>
          <div className="text-[11px] leading-relaxed text-muted-foreground tabular-nums break-words [overflow-wrap:anywhere]">
            {protocol.signature.detail
              ? protocol.signature.detail
              : protocol.signature.latency_ms > 0
                ? `${protocol.signature.latency_ms.toLocaleString(i18n.language)} ms`
                : '—'}
          </div>
        </div>
      </div>
    </section>
  )
}

const ESTIMATED_USAGE_CLASSES = new Set(['o200k', 'cl100k'])

export function TokenizerCard({
  posterior,
  report,
  liveProgress,
  liveVerdict,
  isZh,
}: {
  posterior: TokenizerPosterior
  report: TokenizerReport | null
  liveProgress: { run: number; max: number } | null
  liveVerdict: TokenizerVerdict | null
  isZh: boolean
}) {
  const { t } = useTranslation()
  const topClasses = posterior.classes.slice(0, 4)
  const activeVerdict = report?.verdict ?? liveVerdict
  const activeClaim = activeVerdict?.claim ?? null
  const expectsUnpublished = activeClaim !== null && activeClaim.expected.length === 0
  const isEstimatedRelayHint =
    report !== null &&
    report.verdict.claim?.status === 'inconsistent' &&
    report.verdict.kind === 'exact' &&
    ESTIMATED_USAGE_CLASSES.has(report.verdict.top.id)
  const observations = report?.observations ?? []

  return (
    <section
      data-slot="verify-tokenizer-card"
      className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Binary className="h-4 w-4 shrink-0 text-primary" />
          <h3 className="text-[13.5px] font-semibold">{t('admin:channelVerifyCheckTokenizer')}</h3>
          {liveProgress !== null && (
            <Badge variant="info" dot>
              {liveProgress.run}/{liveProgress.max}
            </Badge>
          )}
          {report?.verdict.claim && (
            <Badge variant={claimVariant(report.verdict.claim.status)} dot>
              {t(`admin:channelVerifyClaim_${report.verdict.claim.status}`)}
            </Badge>
          )}
        </div>
        {report !== null && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            <Badge variant="muted">
              {t('admin:channelVerifyTokenizerProbes', { n: report.probes_run })}
            </Badge>
            <Badge variant="muted">
              {t('admin:channelVerifyBaseline', { tokens: report.baseline_tokens })}
              {report.baseline_drift !== null && report.baseline_drift !== undefined && report.baseline_drift > 0
                ? ` (±${report.baseline_drift})`
                : ''}
            </Badge>
          </div>
        )}
      </div>

      {activeVerdict !== null && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/35 px-3 py-2 text-xs">
          <span className="font-semibold text-foreground">
            {activeVerdict.kind === 'unknown'
              ? t('admin:channelVerifyTokenizerProprietary')
              : `${activeVerdict.top.lab_name} · ${isZh ? activeVerdict.top.series_zh : activeVerdict.top.series}`}
          </span>
          <Badge variant="outline" className="font-mono">
            {t(`admin:channelVerifyTokenizerKind_${activeVerdict.kind}`)} · {pct(activeVerdict.confidence)}
          </Badge>
          {activeClaim !== null && (
            <span className="text-muted-foreground">
              {report === null
                ? t('admin:channelVerifyClaimProvisional', { vendor: activeClaim.vendor })
                : expectsUnpublished && activeClaim.status === 'consistent'
                  ? t('admin:channelVerifyClaimUnpublishedConsistent', {
                      vendor: activeClaim.vendor,
                      prob: pct(activeClaim.probability),
                    })
                  : t('admin:channelVerifyClaimVendor', {
                      vendor: activeClaim.vendor,
                      prob: pct(activeClaim.probability),
                    })}
            </span>
          )}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {topClasses.map((cls) => {
          // 对齐原项目 Ikaleio/lm-detector：候选条仅展示 exact 后验概率，避免将 related 与下方 Unknown 重复计入
          const share = Math.min(1, Math.max(0, cls.exact))
          return (
            <div key={cls.id} className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
                <span className="min-w-0 truncate font-medium text-foreground">
                  {cls.lab_name} · {isZh ? cls.series_zh : cls.series}
                </span>
                <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                  {pct(share)} ({cls.matched}/{cls.compared})
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-300"
                  style={{ transform: `scaleX(${Math.max(share, share > 0.005 ? 0.02 : 0)})` }}
                />
              </div>
            </div>
          )
        })}

        <div className="flex min-w-0 flex-col gap-1 pt-0.5">
          <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
            <span className="min-w-0 truncate font-medium text-muted-foreground">
              {t('admin:channelVerifyTokenizerUnknownBar')}
            </span>
            <span className="shrink-0 font-mono text-muted-foreground tabular-nums">{pct(posterior.unknown)}</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full w-full origin-left rounded-full bg-info/80 transition-transform duration-300"
              style={{ transform: `scaleX(${Math.max(posterior.unknown, posterior.unknown > 0.005 ? 0.02 : 0)})` }}
            />
          </div>
          {expectsUnpublished && (
            <p className="pt-0.5 text-[11px] leading-relaxed text-muted-foreground">
              {t('admin:channelVerifyTokenizerUnpublishedNote', { vendor: activeClaim.vendor })}
            </p>
          )}
        </div>
      </div>

      {isEstimatedRelayHint && (
        <div className="flex items-start gap-2 rounded-lg border border-warning-subtle-border bg-warning-subtle px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning-ink" />
          <span className="min-w-0">{t('admin:channelVerifyTokenizerEstimatedUsage')}</span>
        </div>
      )}

      {report !== null && observations.length > 0 && (
        <details className="rounded-lg border border-border/70 bg-muted/15 px-3 py-2 text-xs">
          <summary className="cursor-pointer rounded-sm font-medium text-muted-foreground outline-none select-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
            {t('admin:channelVerifyTokenizerObservationsSummary', {
              baseline: report.baseline_tokens,
              n: observations.length,
            })}
          </summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
              <thead>
                <tr className="border-b border-border/60 text-muted-foreground">
                  <th className="py-1 pr-3 font-medium">{t('admin:channelVerifyTokenizerObsColProbe')}</th>
                  <th className="py-1 px-2 text-right font-medium">{t('admin:channelVerifyTokenizerObsColTokens')}</th>
                  <th className="py-1 pl-2 text-right font-medium">{t('admin:channelVerifyTokenizerObsColDelta')}</th>
                </tr>
              </thead>
              <tbody>
                {observations.map((obs, idx) => {
                  const isBaseline = obs.probe === null
                  const delta = obs.tokens - report.baseline_tokens
                  const deltaText = isBaseline
                    ? idx === 0
                      ? '—'
                      : delta === 0
                        ? '±0'
                        : delta > 0
                          ? `+${delta}`
                          : String(delta)
                    : delta > 0
                      ? `+${delta}`
                      : String(delta)
                  return (
                    <tr key={`${obs.probe ?? 'baseline'}-${idx}`} className="border-b border-border/40 last:border-b-0">
                      <td className="py-1 pr-3 text-foreground">
                        {isBaseline
                          ? idx === 0
                            ? t('admin:channelVerifyTokenizerObsBaseline')
                            : t('admin:channelVerifyTokenizerObsClosingBaseline')
                          : obs.probe}
                      </td>
                      <td className="py-1 px-2 text-right text-foreground">{obs.tokens}</td>
                      <td
                        className={cn(
                          'py-1 pl-2 text-right',
                          !isBaseline && delta <= 0 ? 'text-warning-ink' : 'text-muted-foreground',
                        )}
                      >
                        {deltaText}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  )
}

export function FingerprintCard({
  samples,
  report,
}: {
  samples: ChallengeSampleSummary[]
  report: FingerprintReport | null
}) {
  const { t } = useTranslation()

  const decisionBadgeVariant = (d: FingerprintReport['decision']) => {
    switch (d) {
      case 'scored':
        return report?.family_matches === false ? 'destructive' : 'success'
      case 'partial':
      case 'unscorable':
        return 'warning'
      case 'not_model':
        return 'destructive'
    }
  }

  return (
    <section
      data-slot="verify-fingerprint-card"
      className="flex flex-col gap-3.5 rounded-xl border border-border/80 bg-card p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Fingerprint className="h-4 w-4 text-primary" />
          <h3 className="text-[13.5px] font-semibold">{t('admin:channelVerifyCheckFingerprint')}</h3>
          {report !== null && (
            <Badge variant={decisionBadgeVariant(report.decision)} dot>
              {t(`admin:channelVerifyDecision_${report.decision}`)}
            </Badge>
          )}
        </div>
        {report !== null && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            <Badge variant="muted">
              {t('admin:channelVerifyBankModels', { n: report.bank_model_count })}
            </Badge>
            <Badge variant="muted">{report.bank_built_at.slice(0, 10)}</Badge>
          </div>
        )}
      </div>

      {/* 3 轮挑战采样状态条 */}
      <div className="grid gap-2 sm:grid-cols-3">
        {[0, 1, 2].map((idx) => {
          const sample = samples.find((s) => s.index === idx)
          return (
            <div
              key={idx}
              className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-muted/35 px-3 py-2 text-xs tabular-nums"
            >
              <span className="font-medium text-muted-foreground">
                {t('admin:channelVerifyChallenge', { n: idx + 1 })}
              </span>
              {sample === undefined ? (
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {t('admin:channelVerifySampling')}
                </span>
              ) : sample.accepted ? (
                <span className="inline-flex items-center gap-1 font-mono text-success-ink">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {sample.parsed_numbers}/{sample.expected_count} · {(sample.latency_ms / 1000).toFixed(1)}s
                </span>
              ) : (
                <span className="truncate font-mono text-destructive-ink" title={sample.error ?? undefined}>
                  {sample.error ? t('admin:channelTryFailed') : `${sample.parsed_numbers}/${sample.expected_count}`}
                </span>
              )}
            </div>
          )
        })}
      </div>

      {report !== null && (
        <>
          {/* 顶部归因摘要 */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/35 px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-muted-foreground">{t('admin:channelVerifyPredictedModel')}:</span>
              <span className="font-semibold text-foreground">{report.prediction_name}</span>
              <Badge variant={report.family_matches === false ? 'destructive' : 'info'}>
                {report.family_prediction_name}
                {report.top_family_probability !== null ? ` · ${pct(report.top_family_probability)}` : ''}
              </Badge>
              {report.model_like === false && (
                <Badge variant="destructive">{t('admin:channelVerifyNotModelBadge')}</Badge>
              )}
            </div>
            <span className="text-muted-foreground">
              {t(`admin:channelVerifyEvidence_${report.evidence_label.toLowerCase()}`, {
                defaultValue: report.evidence_label,
              })}
            </span>
          </div>

          {/* 候选模型 Top-5 + 家族概率 */}
          <div className="grid gap-4 md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-2">
              <div className="text-xs font-semibold text-muted-foreground">
                {t('admin:channelVerifyTopModels')}
              </div>
              {report.top_matches.map((cand, idx) => {
                const bar = cand.probability ?? Math.max(0, Math.min(1, cand.score))
                return (
                  <div key={cand.model} className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-medium text-foreground">
                        {idx + 1}. {cand.display_name}
                      </span>
                      <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                        {cand.probability !== null ? pct(cand.probability) : cand.score.toFixed(3)}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={cn(
                          'h-full w-full origin-left rounded-full transition-transform duration-300',
                          idx === 0 ? 'bg-primary' : 'bg-primary/50',
                        )}
                        style={{ transform: `scaleX(${Math.max(bar, bar > 0.005 ? 0.02 : 0)})` }}
                      />
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="flex min-w-0 flex-col gap-2">
              <div className="text-xs font-semibold text-muted-foreground">
                {t('admin:channelVerifyTopFamilies')}
              </div>
              {report.family_probabilities.length === 0 ? (
                <p className="text-xs text-muted-foreground">{report.evidence_reason}</p>
              ) : (
                report.family_probabilities.map((fam) => {
                  const isDeclared = report.declared_family === fam.family
                  return (
                    <div key={fam.family} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          {fam.family_name}
                          {isDeclared && (
                            <Badge variant="outline" className="min-h-4 px-1.5 py-0 text-[10px]">
                              {t('admin:channelVerifyDeclaredTag')}
                            </Badge>
                          )}
                        </span>
                        <span className="font-mono text-muted-foreground tabular-nums">
                          {pct(fam.probability)}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={cn(
                            'h-full w-full origin-left rounded-full transition-transform duration-300',
                            isDeclared ? 'bg-success' : 'bg-info/75',
                          )}
                          style={{
                            transform: `scaleX(${Math.max(fam.probability, fam.probability > 0.005 ? 0.02 : 0)})`,
                          }}
                        />
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </>
      )}
    </section>
  )
}
