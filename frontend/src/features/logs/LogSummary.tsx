import { useTranslation } from 'react-i18next'
import { useState } from 'react'
import { ArrowUpRight, ChevronDown, CircleHelp } from 'lucide-react'
import { Stat } from '@/components/ui/stat'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { formatCount } from '@/lib/money'
import { duration, logMoney } from './types'
import type { LogStats } from './types'

const CACHE_SUBSET_FIELDS = new Set([
  'cacheWrite5m', 'cacheWrite1h', 'cacheReadAudio', 'cacheReadImage', 'cacheWriteAudio', 'cacheWriteImage',
])

export function LogSummary({ data, loading, error, onRetry, layout = 'page', onOpenDetails }: {
  data?: LogStats
  loading: boolean
  error: boolean
  onRetry: () => void
  layout?: 'page' | 'panel' | 'strip'
  onOpenDetails?: () => void
}) {
  const { t, i18n } = useTranslation(), locale = i18n.language
  const [expanded, setExpanded] = useState(false)
  const count = (n: number | undefined) => n === undefined ? '—' : formatCount(n, locale)
  const valid = data && typeof data.records === 'number' ? data : undefined
  const statusHint = valid ? t(valid.errors == null ? 'logs:statusCounts' : 'logs:requestAndBillingCounts', {
    errors: valid.errors, settled: valid.settled, failed: valid.failed, refunded: valid.refunded,
  }) : '—'
  if (layout === 'strip') {
    const recordsHint = valid ? (
      <div className="w-[216px] max-w-full space-y-2 text-left">
        <div className="flex items-center justify-between gap-3 border-b border-border/60 pb-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">{t('logs:records')}</span>
          <span className="text-xs font-semibold tabular-nums text-foreground">{count(valid.records)}</span>
        </div>
        <div className="space-y-1 text-xs">
          <div className="flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
              {t('logs:settled')}
            </span>
            <span className="font-medium tabular-nums text-foreground">{count(valid.settled)}</span>
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${valid.failed > 0 ? 'bg-destructive' : 'bg-muted-foreground/35'}`} />
              {t('logs:failed')}
            </span>
            <span className={`font-medium tabular-nums ${valid.failed > 0 ? 'text-destructive-ink' : 'text-muted-foreground'}`}>{count(valid.failed)}</span>
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${valid.refunded > 0 ? 'bg-warning' : 'bg-muted-foreground/35'}`} />
              {t('logs:refunded')}
            </span>
            <span className={`font-medium tabular-nums ${valid.refunded > 0 ? 'text-warning-ink' : 'text-muted-foreground'}`}>{count(valid.refunded)}</span>
          </div>
          {valid.errors != null && (
            <div className="flex items-center justify-between gap-4 border-t border-border/50 pt-1">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${valid.errors > 0 ? 'bg-destructive' : 'bg-muted-foreground/35'}`} />
                {t('profile:errors')}
              </span>
              <span className={`font-medium tabular-nums ${valid.errors > 0 ? 'text-destructive-ink' : 'text-muted-foreground'}`}>{count(valid.errors)}</span>
            </div>
          )}
        </div>
      </div>
    ) : statusHint
    const metrics = [
      { label: t('logs:netSpend'), value: valid ? logMoney(valid.amount_micro, locale) : '—', hint: valid?.refunded ? t('logs:refundExcluded', { amount: logMoney(valid.refunded_amount_micro, locale) }) : t('logs:netSpendHint') },
      { label: t('logs:records'), value: count(valid?.records), hint: recordsHint },
      { label: t('logs:input'), value: count(valid?.prompt_tokens), hint: t('logs:inputHint') },
      { label: t('logs:output'), value: count(valid?.completion_tokens), hint: t('logs:outputHint') },
      { label: t('logs:cacheRead'), value: valid && valid.cache_read_samples > 0 ? count(valid.cached_tokens) : '—', hint: valid ? t('logs:cacheCoverage', { n: valid.cache_read_samples, total: valid.records }) : t('logs:unreported') },
      { label: t('logs:avgTtft'), value: duration(valid?.avg_ttft_ms, locale), hint: valid && valid.ttft_samples > 0 ? t('logs:timingSamples', { n: valid.ttft_samples, latency: duration(valid.avg_latency_ms, locale) }) : t('logs:noTtftSamples') },
    ]
    return <section aria-label={t('logs:summary')} aria-busy={loading} className="shrink-0 overflow-hidden rounded-xl border border-border bg-card shadow-card">
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 border-b border-border/60 bg-muted/20 px-3 py-1 text-[11px] text-muted-foreground">
        <Tooltip openOnClick content={t('logs:summaryHint')}><button type="button" className="inline-flex cursor-pointer items-center gap-1.5 rounded outline-none transition-[color,background-color,border-color] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">{t('logs:summary')}<CircleHelp aria-hidden className="h-3 w-3" /></button></Tooltip>
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="ml-auto inline-flex min-h-9 cursor-pointer items-center gap-1 rounded text-xs text-primary-ink outline-none transition-colors hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 md:min-h-5">
          {t('logs:moreMetrics')}
          <ChevronDown aria-hidden className={`h-3 w-3 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        </button>
        {error && <span role="status">{t('logs:summaryError')} <Button size="sm" variant="ghost" className="h-6 px-1" onClick={onRetry}>{t('common:retry')}</Button></span>}
      </div>
      <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6">
        {metrics.map((metric, index) => <div key={metric.label} className={cn('min-w-0 border-border/60 px-3 py-2 even:border-l sm:[&:nth-child(3n+2)]:border-l sm:[&:nth-child(3n)]:border-l md:py-1.5 lg:[&:not(:first-child)]:border-l', !expanded && index > 1 && 'max-sm:hidden')}>
          <dt className="text-xs text-muted-foreground"><Tooltip openOnClick content={metric.hint}>
            <button type="button" className="min-h-6 max-w-full cursor-help truncate rounded text-left underline decoration-dotted decoration-muted-foreground/60 underline-offset-4 hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{metric.label}</button>
          </Tooltip></dt>
          <dd className="truncate text-lg leading-6 font-semibold tabular-nums" title={metric.value}>{loading ? <span className="my-1 block h-4 w-16 animate-pulse rounded bg-muted" /> : metric.value}</dd>
        </div>)}
      </dl>
      <ExtraMetrics data={valid} expanded={expanded} />
    </section>
  }
  const interaction = onOpenDetails ? {
    onClick: onOpenDetails,
    layout: 'stacked' as const,
    className: 'min-w-0 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
    aside: <ArrowUpRight aria-hidden className="absolute top-3 right-3 h-3.5 w-3.5 text-muted-foreground" />,
  } : {}
  return <section aria-label={t('logs:summary')} aria-busy={loading} className="shrink-0 space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
      <p>{t('logs:summaryHint')}</p>
      {error && <span role="status">{t('logs:summaryError')} <Button size="sm" variant="ghost" onClick={onRetry}>{t('common:retry')}</Button></span>}
    </div>
    <div className={layout === 'panel' ? 'grid grid-cols-1 gap-2 min-[360px]:grid-cols-2' : 'grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6'}>
      <Stat {...interaction} compact label={t('logs:netSpend')} value={valid ? logMoney(valid.amount_micro, locale) : '—'} loading={loading} sub={valid?.refunded ? t('logs:refundExcluded', { amount: logMoney(valid.refunded_amount_micro, locale) }) : t('logs:netSpendHint')} />
      <Stat {...interaction} compact label={t('logs:records')} value={count(valid?.records)} loading={loading} sub={statusHint} />
      <Stat {...interaction} compact label={t('logs:input')} value={count(valid?.prompt_tokens)} loading={loading} sub={t('logs:inputHint')} />
      <Stat {...interaction} compact label={t('logs:output')} value={count(valid?.completion_tokens)} loading={loading} sub={t('logs:outputHint')} />
      <Stat {...interaction} compact label={t('logs:cacheRead')} value={valid && valid.cache_read_samples > 0 ? count(valid.cached_tokens) : '—'} loading={loading} sub={valid ? t('logs:cacheCoverage', { n: valid.cache_read_samples, total: valid.records }) : t('logs:unreported')} />
      <Stat {...interaction} compact label={t('logs:avgTtft')} value={duration(valid?.avg_ttft_ms, locale)} loading={loading} sub={valid && valid.ttft_samples > 0 ? t('logs:timingSamples', { n: valid.ttft_samples, latency: duration(valid.avg_latency_ms, locale) }) : t('logs:noTtftSamples')} />
    </div>
    <ExtraMetrics data={valid} />
  </section>
}

export function ExtraMetrics({ data, expanded }: { data?: Partial<LogStats>; expanded?: boolean }) {
  const { t, i18n } = useTranslation(), locale = i18n.language
  if (expanded === false) return null
  const value = (n: number | null | undefined) => n == null ? '—' : n.toLocaleString(locale)
  const metrics: [string, number | null | undefined, number | undefined][] = [
    ['cacheWrite', data?.cache_write_tokens, data?.cache_write_samples],
    ['cacheWrite5m', data?.cache_write_5m_tokens, data?.cache_write_ttl_samples],
    ['cacheWrite1h', data?.cache_write_1h_tokens, data?.cache_write_ttl_samples],
    ['reasoning', data?.reasoning_tokens, undefined],
    ['audioInput', data?.audio_prompt_tokens, data?.audio_prompt_samples],
    ['imageInput', data?.image_prompt_tokens, data?.image_prompt_samples],
    ['audioOutput', data?.audio_completion_tokens, data?.audio_completion_samples],
    ['imageOutput', data?.image_completion_tokens, data?.image_completion_samples],
    ['cacheReadAudio', data?.cache_read_audio_tokens, data?.cache_read_modal_samples],
    ['cacheReadImage', data?.cache_read_image_tokens, data?.cache_read_modal_samples],
    ['cacheWriteAudio', data?.cache_write_audio_tokens, data?.cache_write_modal_samples],
    ['cacheWriteImage', data?.cache_write_image_tokens, data?.cache_write_modal_samples],
  ]
  const visibleMetrics = metrics.filter(([key, n, samples]) => !CACHE_SUBSET_FIELDS.has(key)
    || (n != null && (samples === undefined || samples > 0)))
  const records = data?.records
  // 覆盖率只在不完整时露出，且只写分数；"缺失不作零"的口径进说明提示，不在每格重复
  const coverage = (samples: number | undefined) => samples === undefined || records == null || samples >= records ? null
    : <span className="text-[11px] font-normal text-muted-foreground" title={t('logs:cacheCoverage', { n: samples, total: records })}>{samples.toLocaleString(locale)}/{records.toLocaleString(locale)}</span>
  // 缓存写入的 5 分钟 / 1 小时拆分并进总量那一格
  const ttl = visibleMetrics.filter(([key]) => key === 'cacheWrite5m' || key === 'cacheWrite1h')
  const rest = visibleMetrics.filter(([key]) => key !== 'cacheWrite5m' && key !== 'cacheWrite1h')
  // 实报为 0 的项收成一行（悬停看名单）；未上报的不出现，与真实零仍区分开
  const zeros = rest.filter(([key, n]) => n === 0 && key !== 'cacheWrite')
  const shown = rest.filter((metric) => !zeros.includes(metric))
  const helpItems = [
    t('logs:tokenHint'),
    ttl.length > 0 || visibleMetrics.some(([key]) => CACHE_SUBSET_FIELDS.has(key)) ? t('logs:cacheSubsetsHint') : '',
    t('logs:coverageHint'),
  ].filter(Boolean)
  const zerosCard = (
    <div className="flex max-w-[260px] flex-wrap gap-1.5 text-left">
      {zeros.map(([key], i) => (
        <span key={key} className="inline-flex items-center">
          {i > 0 && <span className="sr-only">、</span>}
          <span className="rounded-md border border-border/60 bg-muted/50 px-1.5 py-0.5 text-[11px] text-foreground">
            {t(`logs:${key}`)}
          </span>
        </span>
      ))}
    </div>
  )
  const helpCard = (
    <div className="w-[276px] max-w-full space-y-2 text-left text-[11.5px] leading-relaxed text-muted-foreground">
      {helpItems.map((item, i) => (
        <p key={i} className={i > 0 ? 'border-t border-border/60 pt-2' : 'text-foreground/90'}>
          {item}
        </p>
      ))}
    </div>
  )
  const content = <div className="@container space-y-3 py-3">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 @2xl:grid-cols-4">
        {shown.map(([key, n, samples]) => <div key={key} className="min-w-0">
          <dt className="truncate text-muted-foreground">{t(`logs:${key}`)}</dt>
          <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5"><span className="text-sm font-medium tabular-nums">{value(n)}</span>{coverage(samples)}</dd>
          {key === 'cacheWrite' && ttl.length > 0 && <dd>
            <dl className="mt-1 space-y-0.5 border-l-2 border-border pl-2 text-[11px] text-muted-foreground">
              {ttl.map(([sub, m]) => <div key={sub} className="flex gap-2"><dt>{t(`logs:${sub === 'cacheWrite5m' ? 'ttl5m' : 'ttl1h'}`)}</dt><dd className="tabular-nums text-foreground/80">{value(m)}</dd></div>)}
            </dl>
          </dd>}
        </div>)}
      </dl>
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        {zeros.length > 0 && <Tooltip openOnClick content={zerosCard}>
          <button type="button" className="rounded underline decoration-dotted underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">{t('logs:zeroMetrics', { count: zeros.length })}</button>
        </Tooltip>}
        <Tooltip openOnClick className="ml-auto" content={helpCard}>
          <button type="button" className="inline-flex min-h-8 cursor-help items-center gap-1 rounded px-1 hover:bg-primary-subtle hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"><CircleHelp aria-hidden className="size-3.5" />{t('logs:metricsHelp')}</button>
        </Tooltip>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-md bg-muted/30 px-2 py-1.5">
        <span className="text-muted-foreground">{t('logs:measuredCacheRate')}</span>
        <span className="font-medium tabular-nums">{data?.measured_cache_hit_bp == null ? '—' : `${(data.measured_cache_hit_bp / 100).toLocaleString(locale, { maximumFractionDigits: 2 })}%`}</span>
        {coverage(data?.measured_cache_hit_requests ?? 0)}
      </div>
      {data?.token_provenance && <div className="grid gap-3 @xl:grid-cols-2">
        {(['prompt', 'completion'] as const).map((axis) => {
          // 0 条的来源不占行；全是 0 时留一行"上游实报"免得空框
          const rows = (['upstream', 'estimated', 'local_override', 'unknown'] as const)
            .filter((source) => source === 'upstream' || (data.token_provenance?.[axis]?.[source]?.requests ?? 0) > 0)
          return <div key={axis} className="space-y-1.5 rounded-md border border-border px-2.5 py-2">
            <p className="font-medium">{t('logs:usageSource')} · {t(axis === 'prompt' ? 'logs:input' : 'logs:output')}</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">{rows.map((source) => {
              const counts = data.token_provenance?.[axis]?.[source]
              return <div key={source} className="contents"><dt className="text-muted-foreground">{t(`logs:source_${source}`)}</dt><dd className="text-right whitespace-nowrap tabular-nums">{t('logs:sourceCounts', { n: counts?.requests ?? '—', tokens: value(counts?.tokens) })}</dd></div>
            })}</dl>
          </div>
        })}
      </div>}
    </div>
  return expanded === undefined ? <details className="border-t border-border/60 px-3 text-xs">
    <summary className="cursor-pointer py-1.5 text-muted-foreground outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">{t('logs:moreMetrics')}</summary>
    {content}
  </details> : <div className="border-t border-border/60 px-3 text-xs">{content}</div>
}
