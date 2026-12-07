import { useQuery } from '@tanstack/react-query'
import { ScanSearch } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { proxyOptions } from '@/features/proxies/options'
import { usePermission } from '@/hooks/use-auth'
import { DetailSection, InfoGrid, InfoItem } from './detail-ui'
import { duration } from './types'
import type { ExcludedCandidate, LogDiagnostics } from './types'

export function LogRequestDetails({ row }: { row: {
  diagnostics?: LogDiagnostics | null; requested_model?: string | null; model: string
  upstream_model?: string | null; request_type?: string
} }) {
  const { t, i18n } = useTranslation(), locale = i18n.language
  const d = row.diagnostics
  const can = usePermission()
  // 出口代理名只在管理端能查（门户的诊断白名单里没有 attempts，也就不会触发这次请求）
  const proxies = useQuery({
    ...proxyOptions(),
    enabled: Boolean(d?.attempts?.some((a) => a.egress_proxy_id !== undefined)) && can('channel.read'),
  })
  const proxyName = (id: number) => proxies.data?.find((p) => p.id === id)?.name ?? `#${id}`
  const models = [row.requested_model, row.model, row.upstream_model, d?.response_model]
    .filter((value): value is string => Boolean(value)).filter((value, index, values) => index === 0 || value !== values[index - 1])
  const fields = [
    [t('logs:responseModel'), d?.response_model],
    [t('logs:reasoningEffort'), d?.reasoning_effort],
    [t('logs:droppedTools'), d?.dropped_tools?.length ? d.dropped_tools.join(', ') : undefined],
    [t('logs:droppedFields'), d?.dropped_fields?.length ? d.dropped_fields.join(', ') : undefined],
    [t('logs:userAgent'), d?.user_agent],
    [t('logs:clientSession'), d?.session_id],
    [t('logs:imageSize'), d?.media?.image_size],
    [t('logs:imageQuality'), d?.media?.image_quality],
    [t('logs:requestedImages'), d?.media?.requested_images?.toLocaleString(locale)],
    [t('logs:videoSize'), d?.media?.video_size],
    [t('logs:requestedVideoSeconds'), d?.media?.requested_video_seconds == null ? undefined : `${d.media.requested_video_seconds.toLocaleString(locale)} s`],
    [t('logs:requestType'), row.request_type ? t(`logs:requestType_${row.request_type}`, { defaultValue: row.request_type }) : undefined],
    [t('logs:streamEndReason'), d?.stream_end_reason ? t(`logs:streamEnd_${d.stream_end_reason}`, { defaultValue: d.stream_end_reason }) : undefined],
  ].filter(([, value]) => value)
  if (!fields.length && models.length < 2 && !d?.attempts?.length && !d?.excluded?.length) return null
  const excludedReason = (e: ExcludedCandidate): string => {
    const resets = e.resets_at ? t('logs:excludedResetsAt', { time: new Date(e.resets_at * 1000).toLocaleString(locale) }) : ''
    switch (e.rule) {
      case 'exhausted': return t('logs:excludedExhausted')
      case 'threshold': return t('logs:excludedThreshold', { headroom: e.headroom_percent, threshold: e.threshold_percent })
      case 'window_limit': return t('logs:excludedWindowLimit', { window: e.window ?? '—', used: e.used_percent, limit: e.limit_percent }) + resets
      // 按周期的本地上限（成本 / Token）带着周期结束的时刻
      default: return t(`logs:excluded_${e.reason}`, { defaultValue: e.reason }) + resets
    }
  }
  const chain = models.join(' → ')
  return <DetailSection icon={ScanSearch} title={t('logs:requestDiagnostics')}>
    <InfoGrid cols={2}>
      {models.length > 1 && <InfoItem wide label={t('logs:modelChain')} copy={chain}>{chain}</InfoItem>}
      {fields.map(([label, content]) => <InfoItem key={label} label={label} copy={content!}>{content}</InfoItem>)}
    </InfoGrid>
    {d?.attempts?.length ? <details className="rounded-lg border border-border/70 bg-card p-3" open={d.attempts.length > 1 || d.attempts.some(a => a.outcome === 'failure')}>
      <summary className="cursor-pointer text-[13px] leading-5 font-medium">{t('logs:attempts')} · {d.attempts.length}</summary>
      <ol className="mt-3 space-y-3">
        {d.attempts.map((attempt, index) => <li key={index} className={`min-w-0 space-y-2 rounded-lg p-3 text-[13px] leading-5 ${attempt.outcome === 'failure' ? 'bg-destructive-subtle ring-1 ring-inset ring-destructive-soft-border' : attempt.outcome === 'success' ? 'bg-success-subtle ring-1 ring-inset ring-success-soft-border' : 'bg-muted/35'}`}>
          <div className="flex flex-wrap items-center gap-2"><span className="font-medium">#{index + 1} · {attempt.provider || '—'} · {t('analytics:dimChannel')} #{attempt.channel_id}</span>
            <Badge variant={attempt.outcome === 'failure' ? 'destructive' : 'muted'}>{attempt.status || (attempt.outcome === 'failure' ? t('logs:failed') : attempt.outcome === 'success' ? t('common:success') : '—')}</Badge>
            <span className="ml-auto tabular-nums" title={t('logs:attemptDuration')}>{duration(attempt.duration_ms, locale)}</span>
          </div>
          <p className="break-words [overflow-wrap:anywhere]">{attempt.upstream_model} · {attempt.upstream_endpoint}</p>
          <p className="text-xs text-muted-foreground">
            {t('logs:channelKey')} #{attempt.channel_key_id}
            {attempt.egress_proxy_id !== undefined && ` · ${t('logs:egressProxy')} ${proxyName(attempt.egress_proxy_id)}`}
          </p>
          {attempt.error_code && <p className="break-all text-destructive-ink">{attempt.error_code}</p>}
          {attempt.error_message && <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{attempt.error_message}</p>}
        </li>)}
      </ol>
      {d.attempts_truncated && <p className="mt-3 text-xs text-muted-foreground">{t('logs:attemptsTruncated')}</p>}
    </details> : null}
    {d?.excluded?.length ? <details className="rounded-lg border border-border/70 bg-card p-3">
      <summary className="cursor-pointer text-[13px] leading-5 font-medium">{t('logs:excludedCandidates')} · {d.excluded.length}</summary>
      <ul className="mt-3 space-y-2">
        {d.excluded.map((e, index) => <li key={index} className="min-w-0 rounded-lg bg-muted/30 p-3 text-[13px] leading-5">
          <span className="font-medium">{t('analytics:dimChannel')} #{e.channel_id} · {t('logs:channelKey')} #{e.channel_key_id}</span>
          <p className="break-words text-muted-foreground [overflow-wrap:anywhere]">{excludedReason(e)}</p>
        </li>)}
      </ul>
    </details> : null}
  </DetailSection>
}
