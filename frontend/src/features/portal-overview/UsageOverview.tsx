import { Fragment, memo, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from '@tanstack/react-router'
import type { PortalLogSearch } from '@/features/logs/search'
import { Activity } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/state'
import { useGuide } from '@/features/portal-guide/guide-state'
import { Card } from '@/components/ui/card'
import { CHART_PALETTE, OTHER_COLOR } from '@/lib/chart'
import { formatBp, formatCount, formatAverageMoney } from '@/lib/money'
import { cn } from '@/lib/utils'
import { SpendTrendView } from './SpendTrendView'
import type { BreakdownResp } from './types'
import { sumByModel } from './types'
import { cacheHit } from './cache-metrics'
import { formatUsd } from './format'
import { chartLeaders, modelColors } from './usage-chart-data'
import type { UsageMetric } from './usage-chart-data'

/// 排行里先列出的前几名；展开后列出全部模型。
const TOP = 5
/// 「其余模型」那一段的键（不会与模型名冲突）。
const OTHER = '\u0000other'

const MemoSpendTrendView = memo(SpendTrendView)

/// 趋势 + 模型消费排行：回答「钱花在哪、怎么变的」。两张卡等宽并排，窄了上下叠放。
/// 排行与悬停态隔离在独立 `ModelRankCard` 中，鼠标划过模型排行时绝不重渲染左侧 Recharts 趋势图。
export function UsageOverview({ data, logSearch, metric, onMetricChange, className }: {
  data: BreakdownResp; logSearch: PortalLogSearch | undefined; metric: UsageMetric
  onMetricChange: (metric: UsageMetric) => void
  className?: string
}) {
  const { t } = useTranslation()
  const guide = useGuide()
  const models = useMemo(
    () => [...sumByModel(data.data).values()].sort((a, b) => b.amount_micro - a.amount_micro || b.requests - a.requests || a.model.localeCompare(b.model)),
    [data.data],
  )
  const windowKey = [data.scope, data.days, data.window?.start_date, data.window?.end_date, data.window?.timezone].join(':')
  const allocate = (previous?: ReadonlyMap<string, string>) => ({
    windowKey, rows: data.data, metric,
    colors: modelColors(models, previous, models.length > CHART_PALETTE.length ? chartLeaders(data.data, metric) : []),
  })
  const [palette, setPalette] = useState(() => allocate())
  if (palette.rows !== data.data || palette.windowKey !== windowKey || palette.metric !== metric) {
    setPalette(allocate(palette.windowKey === windowKey ? palette.colors : undefined))
  }
  const { colors } = palette

  // 整个时段没有调用：给一个带下一步的空态，而不是左右两张卡重复同一句话
  if (data.data.length === 0) {
    return <EmptyState className={className} icon={Activity} title={t('portal:emptyUsageTitle')} hint={t('portal:emptyUsageHint')}
      action={<div className="flex flex-wrap justify-center gap-2">
        <Link to="/portal/playground" className={buttonVariants({ variant: 'outline', size: 'sm' })}>{t('portal:guideTryPlayground')}</Link>
        <Button size="sm" variant="ghost" onClick={() => guide.open()}>{t('portal:guideOpen')}</Button>
      </div>} />
  }

  return (
    <div data-slot="usage-overview" className={cn('grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,26.25rem),1fr))] items-stretch gap-4', className)}>
      <MemoSpendTrendView key={windowKey} colors={colors} rows={data.data} total={data.total} days={data.days} window={data.window} metric={metric} onMetricChange={onMetricChange} />
      <ModelRankCard models={models} colors={colors} sum={data.total.amount_micro} logSearch={logSearch} />
    </div>
  )
}

function ModelRankCard({
  models,
  colors,
  sum,
  logSearch,
}: {
  models: ReturnType<typeof sumByModel> extends Map<string, infer V> ? V[] : never
  colors: ReadonlyMap<string, string>
  sum: number
  logSearch: PortalLogSearch | undefined
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const [expanded, setExpanded] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  const top = models.slice(0, TOP)
  const rest = models.slice(TOP).reduce((acc, m) => acc + m.amount_micro, 0)
  const listed = expanded ? models : top
  const share = (micro: number) => sum > 0 ? formatBp(Math.round(Math.min(1, micro / sum) * 10_000), locale) : '—'
  // 分段条：前 5 个模型各一段（颜色与趋势图一致），其余合并成灰色一段；宽度按占比，再小也留 3px
  const slices = sum > 0 ? [...top.map((m) => ({ key: m.model, micro: m.amount_micro, color: colors.get(m.model) ?? OTHER_COLOR })), { key: OTHER, micro: rest, color: OTHER_COLOR }]
    .filter((slice) => slice.micro > 0) : []
  const hover = (key: string) => ({ onMouseEnter: () => setActive(key), onMouseLeave: () => setActive(null), onFocus: () => setActive(key), onBlur: () => setActive(null) })
  const activeSlice = active == null ? null
    : slices.some((slice) => slice.key === active) ? active
      : models.some((m) => m.model === active && m.amount_micro > 0) && slices.some((slice) => slice.key === OTHER) ? OTHER : null

  const remaining = models.length - top.length
  const toggle = remaining > 0 && (
    <li role={expanded ? 'presentation' : undefined} className={cn('min-w-0 border-t border-border/60 transition-opacity', !expanded && active != null && active !== OTHER && 'opacity-60')}>
      <button type="button" aria-expanded={expanded} className="disclosure-trigger flex w-full flex-wrap justify-between"
        onClick={() => { setActive(null); setExpanded(v => !v) }} {...(!expanded && rest > 0 ? hover(OTHER) : {})}>
        {expanded ? t('portal:showTopModels', { count: TOP }) : <>
          <span className="flex min-w-0 items-center gap-2">
            {rest > 0 && <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: OTHER_COLOR }} />}
            {t('portal:otherModels', { count: remaining })}
            <span className="sr-only">{t('portal:allModels', { count: models.length })}</span>
          </span>
          {rest > 0 && <span className="flex items-baseline gap-2.5 font-normal text-muted-foreground tabular-nums">
            <span>{formatUsd(rest, locale)}</span>
            <span className="w-12 text-right text-xs">{share(rest)}</span>
          </span>}
        </>}
      </button>
    </li>
  )

  return (
    <Card id="portal-models" tabIndex={-1} role="region" aria-label={t('portal:modelSnapshot')}
      className="flex min-w-0 scroll-mt-28 flex-col rounded-xl border-border p-4 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:p-5">
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 className="text-[15px] font-semibold">{t('portal:modelSnapshot')}</h2>
          {models.length > 0 && <span className="text-xs text-muted-foreground tabular-nums">{t('portal:modelCount', { count: models.length })} · {t('portal:modelsTotal', { amount: formatUsd(sum, locale) })}</span>}
        </div>
        {models.length === 0 ? <p className="py-2 text-xs text-muted-foreground">{t('portal:emptyUsageHint')}</p> : <>
          <div role="img" aria-label={t('portal:modelShareChart')} data-slot="model-share" className="flex h-2.5 shrink-0 gap-0.5 overflow-hidden rounded-full bg-muted">
            {slices.map((slice) => <span key={slice.key} data-slot="model-share-segment" data-key={slice.key === OTHER ? 'other' : slice.key} className="block min-w-[3px] transition-opacity duration-200"
              style={{ flex: slice.micro / sum, background: slice.color, opacity: activeSlice != null && activeSlice !== slice.key ? 0.35 : 1 }} />)}
          </div>
          <ol className="@container/rank flex min-w-0 flex-col">
            {listed.map((model, index) => {
              const hit = cacheHit(model)
              const color = colors.get(model.model) ?? OTHER_COLOR
              const details = [
                t('portal:modelRequests', { n: formatCount(model.requests, locale) }),
                t('portal:modelTokens', { n: formatCount(model.prompt_tokens + model.completion_tokens, locale) }),
                model.requests > 0 ? t('portal:modelAvg', { v: formatAverageMoney(model.amount_micro, model.requests, locale) }) : null,
                // 只采到部分请求时写明样本数，不把样本命中率当成全量
                hit.bp == null ? null : hit.partial
                  ? t('portal:modelCacheHitMeasured', { v: formatBp(hit.bp, locale), n: hit.samples, total: model.requests })
                  : t('portal:modelCacheHit', { v: formatBp(hit.bp, locale) }),
              ].filter((part) => part !== null)
              const dimmed = active != null && active !== model.model
              const row = <li key={model.model} className="min-w-0 border-t border-border/60 first:border-t-0">
                <Link to="/portal/logs" disabled={!logSearch} search={{ ...logSearch, model: model.model }} aria-label={t('portal:modelLogs', { model: model.model })} {...hover(model.model)}
                  className={cn('group grid min-w-0 grid-cols-[1.25rem_minmax(0,1fr)_auto] gap-x-3 gap-y-1 rounded-md px-1 py-3.5 outline-none transition-[background-color,opacity] hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 aria-disabled:pointer-events-none aria-disabled:opacity-60', dimmed && 'opacity-60')}>
                  <span aria-hidden className="pt-0.5 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                  <span className="flex min-w-0 items-center gap-2 @max-[20rem]/rank:col-span-2">
                    <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: color }} />
                    <span className="min-w-0 truncate text-sm font-medium" title={model.model}>{model.model}</span>
                  </span>
                  <span className="flex items-baseline gap-2.5 tabular-nums @max-[20rem]/rank:col-span-2 @max-[20rem]/rank:col-start-2 @max-[20rem]/rank:justify-between">
                    <span className="text-sm font-semibold">{formatUsd(model.amount_micro, locale)}</span>
                    <span className="w-12 text-right text-xs text-muted-foreground">{share(model.amount_micro)}</span>
                  </span>
                  <span aria-hidden />
                  <span className="col-span-2 flex min-w-0 flex-wrap gap-x-2 text-xs leading-5 tabular-nums text-muted-foreground [overflow-wrap:anywhere]" title={details.join(' · ')}>
                    {details.map((part) => <span key={part}>{part}</span>)}
                  </span>
                </Link>
              </li>
              return index === TOP - 1 ? <Fragment key={model.model}>{row}{toggle}</Fragment> : row
            })}
          </ol>
        </>}
      </div>
    </Card>
  )
}
