import { ModelInput } from '@/features/models/model-input'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Route as RouteIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { apiFetch } from '@/lib/api'
import { loadAll } from '@/lib/load-all'
import { formatRatio } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { poolOptions } from '@/features/pools/pool-options'
import { STRATEGY_LABEL, strategyOf } from '@/features/pools/types'
import { formatClientLabel } from '@/features/channels/AllowedClientsEditor'
import { ProviderChip, ProviderMark } from '@/features/channels/ProviderChip'
import { KNOWN_CLIENT_TYPES } from '@/features/channels/types'
import { maskEmails } from '@/lib/mask'

interface DiagKeyReport {
  key_id: number
  status: number
  cooldown_until: string | null
  weight: number
  ok: boolean
  reason: string | null
}

interface DiagChannelReport {
  channel_id: number
  name: string
  provider: string
  status: number
  priority: number
  pools: string[]
  allowed_clients?: string[]
  /// 不在本模型的主池、靠池链里后面的池兜底才可见（正常时不接流量）。
  via_fallback: boolean
  excluded: string | null
  keys: DiagKeyReport[]
}

interface DiagReport {
  endpoint: string
  available_endpoints: string[]
  model: {
    requested: string
    canonical: string | null
    active: boolean
    priced: boolean
    via_alias: boolean
    fallback_models: string[]
  }
  scope: {
    group_code: string | null
    group_ratio: string | null
    /// 配置的有序池列表：令牌钉的池 / 分组的池列表 / ["default"]。
    pools: string[]
    /// 本模型的主池：列表里第一个登记了该模型的池。
    pool_code: string
    pool_source: string
    /// 本模型实际走的池链：主池在前，列表里排在它之后的池依次兜底。
    pool_chain: string[]
    /// 主池的选路策略。
    routing_strategy: string | null
  }
  channels: DiagChannelReport[]
  candidates: number
  verdict: string
  fallbacks: { model: string; viable: boolean; candidates: number; reason: string | null }[]
}

/// 结论 → 文案键的显式映射（禁动态拼 t() 键，同 AXIS_LABEL 的理由）。
const VERDICT_LABEL: Record<string, string> = {
  ok: 'admin:diagVerdictOk',
  model_not_found: 'admin:diagVerdictModelNotFound',
  model_disabled: 'admin:diagVerdictModelDisabled',
  model_unpriced: 'admin:diagVerdictModelUnpriced',
  no_channel_serves_model: 'admin:diagVerdictNoChannelServes',
  no_available_channel: 'admin:diagVerdictNoAvailable',
  unsupported_endpoint: 'admin:diagUnsupportedEndpoint',
  client_not_allowed: 'admin:diagClientNotAllowed',
}

const REASON_LABEL: Record<string, string> = {
  channel_disabled: 'admin:diagReasonChannelDisabled',
  not_in_pool: 'admin:diagReasonNotInPool',
  orphan_channel: 'admin:diagReasonOrphan',
  key_cooling: 'admin:diagReasonKeyCooling',
  key_rate_limited: 'admin:diagReasonKeyRateLimited',
  key_quota_exhausted: 'admin:diagReasonKeyQuotaExhausted',
  key_banned: 'admin:diagReasonKeyBanned',
  key_invalid: 'admin:diagReasonKeyInvalid',
  model_subset_mismatch: 'admin:diagReasonSubset',
  egress_cooling: 'admin:diagReasonEgressCooling',
  egress_unassigned: 'admin:diagReasonEgressUnassigned',
  egress_unavailable: 'admin:diagReasonEgressUnavailable',
  unpriced: 'admin:diagReasonUnpriced',
  no_available_channel: 'admin:diagVerdictNoAvailable',
  missing_or_disabled: 'admin:diagReasonMissingOrDisabled',
  unsupported_endpoint: 'admin:diagUnsupportedEndpoint',
  client_not_allowed: 'admin:diagClientNotAllowed',
}

/// 路由诊断抽屉："为什么这个请求没有候选"。
///
/// 输入 模型 ×（分组 | 池），后端逐环返回 模型→分组→池→渠道→key 的解析结果
/// 与淘汰原因——竞品的通病是这三处要分三个页面自查（new-api FAQ"无可用渠道"
/// 三连查），这里一次给全。
export function RouteDiagnosisDrawer({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const [model, setModel] = useState('')
  const [group, setGroup] = useState('')
  const [pool, setPool] = useState('')
  const [ingress, setIngress] = useState('chat_completions')
  const [client, setClient] = useState('')
  const [report, setReport] = useState<DiagReport | null>(null)
  const result = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!report) return
    result.current?.focus({ preventScroll: true })
    result.current?.scrollIntoView({ block: 'start', behavior: 'instant' })
  }, [report])

  const groups = useQuery({
    queryKey: qk.adminGroups,
    queryFn: async () => ({ data: await loadAll<{ group_code: string }>('/admin/groups', (g) => g.group_code) }),
  })
  const pools = useQuery(poolOptions())

  const run = useMutation({
    onMutate: () => setReport(null),
    mutationFn: () => {
      const params = new URLSearchParams({ model: model.trim(), ingress })
      if (group !== '') params.set('group', group)
      if (pool !== '') params.set('pool', pool)
      if (client !== '') params.set('client', client)
      return apiFetch<DiagReport>(`/admin/diagnose/route?${params.toString()}`)
    },
    onSuccess: (r) => {
      setReport(r)
    },
  })

  const reasonText = (reason: string | null) => {
    if (reason === null) return null
    const key = REASON_LABEL[reason]
    return key === undefined ? reason : t(key)
  }

  return (
    <Drawer
      presentation="wide"
      onClose={onClose}
      title={t('admin:diagTitle')}
      description={t('admin:diagDesc')}
      footer={requestClose =>
        <>
          <Button variant="ghost" onClick={requestClose}>
            {t('common:close')}
          </Button>
          <Button loading={run.isPending} disabled={model.trim() === '' || run.isPending} onClick={() => run.mutate()}>
            {t('admin:diagRun')}
          </Button>
        </>
      }
    >
      <div className="grid min-w-0 items-start gap-4 min-[960px]:grid-cols-[minmax(0,21rem)_minmax(0,1fr)]">
      <div className="form-sections min-w-0 min-[960px]:sticky min-[960px]:top-0 max-md:[&_select]:min-h-11">
      <FieldGroup title={t('admin:diagInputs')} hint={t('admin:diagInputsHint')}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="diag-ingress">{t('admin:diagIngress')}</Label>
          <Select id="diag-ingress" disabled={run.isPending} value={ingress} onChange={(value) => { setIngress(value); setReport(null) }} options={[
            { value: 'chat_completions', label: '/v1/chat/completions' },
            { value: 'responses', label: '/v1/responses' },
            { value: 'messages', label: '/v1/messages' },
            { value: 'responses_compact', label: '/v1/responses/compact' },
            { value: 'gemini', label: '/v1beta/models/{model}:generateContent' },
          ]} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="diag-model">{t('admin:modelName')}</Label>
          <ModelInput
            id="diag-model"
            disabled={run.isPending}
            inputClassName="font-mono text-base md:text-sm"
            value={model}
            placeholder="gpt-4o"
            onChange={(value) => { setModel(value); setReport(null) }}
          />
        </div>
        <div className="grid gap-3 sm:max-[960px]:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="diag-group">{t('admin:diagGroup')}</Label>
            <Select
              id="diag-group"
              disabled={run.isPending}
              value={group}
              onChange={(value) => { setGroup(value); setReport(null) }}
              placeholder={t('admin:diagGroupNone')}
              options={(groups.data?.data ?? []).map((g) => ({
                value: g.group_code,
                label: g.group_code,
              }))}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="diag-pool">{t('admin:diagPool')}</Label>
            <Select
              id="diag-pool"
              disabled={run.isPending}
              value={pool}
              onChange={(value) => { setPool(value); setReport(null) }}
              placeholder={t('admin:diagPoolFollow')}
              options={(pools.data?.data ?? []).map((p) => ({
                value: p.pool_code,
                label: p.pool_code,
              }))}
            />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="diag-client">{t('admin:diagClient')}</Label>
          <Select
            id="diag-client"
            disabled={run.isPending}
            value={client}
            onChange={(value) => { setClient(value); setReport(null) }}
            placeholder={t('admin:diagClientAny')}
            options={[
              { value: 'unknown', label: t('admin:diagClientUnknown') },
              ...KNOWN_CLIENT_TYPES.map((id) => ({
                value: id,
                label: `${formatClientLabel(id)} (${id})`,
              })),
            ]}
          />
        </div>
      </FieldGroup>
      </div>
      <div ref={result} data-slot="diagnosis-result" tabIndex={-1} role="region" aria-label={t('admin:diagVerdict')}
        className="form-sections min-w-0 scroll-mt-5 self-stretch gap-3! rounded-xl outline-none [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&>section]:gap-2 [&>section]:py-3! [&_span]:whitespace-normal [&_code]:break-all" aria-busy={run.isPending}>
      {report === null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-muted/25 p-5 text-center">
          <RouteIcon aria-hidden className="size-6 text-primary-ink" />
          <p role="status" className="text-sm font-medium">{run.isPending ? t('common:loading') : t('admin:diagAwaiting')}</p>
          <p className="max-w-sm text-xs leading-5 text-muted-foreground">{t('admin:diagStaticHint')}</p>
        </div>
      ) : (
        <>
          <FieldGroup title={t('admin:diagVerdict')}>
            <div className={report.verdict === 'ok'
              ? 'flex flex-col gap-2 rounded-lg border border-success-subtle-border bg-success-subtle p-3'
              : 'flex flex-col gap-2 rounded-lg border border-destructive-subtle-border bg-destructive-subtle p-3'}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={report.verdict === 'ok' ? 'success' : 'destructive'} dot>
                    {t(VERDICT_LABEL[report.verdict] ?? 'admin:diagVerdictNoAvailable')}
                  </Badge>
                  <span className="min-w-0 text-sm font-medium text-foreground tabular-nums">
                    {report.verdict === 'no_available_channel' ? report.model.requested : t('admin:diagCandidates', { n: report.candidates })}
                  </span>
                </div>
                <code className="font-mono text-xs text-muted-foreground">{report.endpoint}</code>
              </div>
              <p className="text-xs text-muted-foreground">{t('admin:diagStaticHint')}</p>
              {report.verdict === 'unsupported_endpoint' && <p className="text-xs font-medium text-destructive-ink" role="alert">
                {t('admin:diagAvailableEndpoints', { endpoints: report.available_endpoints.join(', ') })}
              </p>}
            </div>
          </FieldGroup>

          <FieldGroup title={t('admin:diagModelHop')}>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-mono">{report.model.canonical ?? report.model.requested}</span>
              {report.model.via_alias && (
                <Badge variant="muted">
                  {t('admin:diagViaAlias', { name: report.model.requested })}
                </Badge>
              )}
              <Badge variant={report.model.active ? 'success' : 'destructive'}>
                {report.model.active ? t('common:enabled') : t('common:disabled')}
              </Badge>
              <Badge variant={report.model.priced ? 'success' : 'destructive'}>
                {report.model.priced ? t('admin:diagPriced') : t('admin:diagUnpriced')}
              </Badge>
            </div>
          </FieldGroup>

          <FieldGroup title={t('admin:diagScopeHop')}>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge variant="muted">
                {report.scope.group_code === null
                  ? t('admin:diagGroupNone')
                  : `${report.scope.group_code} ×${formatRatio(report.scope.group_ratio ?? '1')}`}
              </Badge>
              {/* 配置的池列表与本模型实际走的池链不同（前面的池没登记该模型）时两者都摆出来 */}
              {report.scope.pools.join() !== report.scope.pool_chain.join() && (
                <Badge variant="muted" className="font-mono">
                  {t('admin:diagPoolList', { pools: report.scope.pools.join(' → ') })}
                </Badge>
              )}
              <Badge variant="muted" className="font-mono">
                {t('admin:diagPoolChain', { chain: report.scope.pool_chain.join(' → ') })}
              </Badge>
              <Badge variant="muted">
                {t('admin:diagPrimaryStrategy', {
                  pool: report.scope.pool_code,
                  strategy: t(STRATEGY_LABEL[strategyOf(report.scope.routing_strategy)]),
                })}
              </Badge>
            </div>
          </FieldGroup>

          <FieldGroup title={t('admin:diagChannelsHop')} hint={t('admin:diagChannelsHint')}>
            {report.verdict === 'no_available_channel' && <p className="text-xs font-medium tabular-nums">{t('admin:diagCandidates', { n: report.candidates })}</p>}
            {report.channels.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('admin:diagNoChannels')}</p>
            ) : (
              <div className="flex flex-col gap-2">
                {report.channels.map((ch) => (
                  <div
                    key={ch.channel_id}
                    className={
                      ch.excluded !== null
                        ? 'rounded-lg border border-destructive-subtle-border bg-card p-3 shadow-xs'
                        : ch.via_fallback
                          ? 'rounded-lg border border-warning-subtle-border bg-card p-3 shadow-xs'
                          : 'rounded-lg border border-border/85 bg-card p-3 shadow-xs'
                    }
                  >
                    <div className="flex items-start gap-2.5">
                      <ProviderMark provider={ch.provider} size="sm" className="h-7 w-7 rounded-lg" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-sm">
                          <span className="font-semibold">{maskEmails(ch.name)}</span>
                          <ProviderChip provider={ch.provider} compact />
                          <Badge variant="muted" className="font-mono text-[11px]">P{ch.priority}</Badge>
                          {ch.pools.map((p) => (
                            <Badge key={p} variant="muted" className="font-mono text-[11px]">
                              {p}
                            </Badge>
                          ))}
                          {(ch.allowed_clients?.length ?? 0) > 0 && (
                            <Badge variant="muted" className="text-[11px]">
                              {t('admin:diagChannelClients', {
                                list: ch.allowed_clients!.map(formatClientLabel).join(', '),
                              })}
                            </Badge>
                          )}
                          {ch.excluded !== null && (
                            <Badge variant="destructive" dot>{reasonText(ch.excluded)}</Badge>
                          )}
                          {ch.via_fallback && (
                            <Badge variant="warning" dot>{t('admin:diagViaFallback')}</Badge>
                          )}
                        </div>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {ch.keys.map((k) => (
                            <Badge
                              key={k.key_id}
                              variant={k.ok ? 'success' : k.reason === null ? 'muted' : 'warning'}
                              dot
                              className="font-mono text-[11px]"
                            >
                              #{k.key_id}
                              {k.ok
                                ? ` ${t('admin:diagKeyOk')}`
                                : k.reason !== null
                                  ? ` ${reasonText(k.reason)}`
                                  : ''}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </FieldGroup>

          {report.fallbacks.length > 0 && (
            <FieldGroup title={t('admin:diagFallbacksHop')} hint={t('admin:diagFallbacksHint')}>
              <div className="flex flex-col gap-1.5">
                {report.fallbacks.map((f) => (
                  <div key={f.model} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-mono">{f.model}</span>
                    {f.viable ? (
                      <Badge variant="success">
                        {t('admin:diagViable', { n: f.candidates })}
                      </Badge>
                    ) : (
                      <Badge variant="destructive">{reasonText(f.reason)}</Badge>
                    )}
                  </div>
                ))}
              </div>
            </FieldGroup>
          )}
        </>
      )}
      </div>
      </div>
    </Drawer>
  )
}
