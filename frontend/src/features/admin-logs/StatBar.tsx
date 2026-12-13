import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { Tooltip } from '@/components/ui/tooltip'
import { InlineStat } from '@/components/ui/stat'
import { DEFAULT_PAGE_SIZE } from '@/hooks/use-pagination'
import { apiFetch, PREFER_CACHED } from '@/lib/api'
import { formatBp, formatCount, formatMoneyAggregate } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { ExtraMetrics } from '@/features/logs/LogSummary'
import type { StatResp } from './types'
import { toParams } from './search'
import type { Draft } from './search'

/// 页头「刷新」：下一次统计请求带 no-cache 回源；平时 15 秒的轮询走服务端短缓存（`X-Okapi-Prefer-Cached`）。
let freshNext = false
export function refreshStatNext() {
  freshNext = true
}

/// 统计条：消耗 / 请求 / 错误率 / 缓存命中 / RPM / TPM 一行速览
/// （new-api 日志页 Stat 语义；RPM/TPM 数据源由后端按"是否带过滤"切换）。
export function StatBar({ applied }: { applied: Draft }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const [expanded, setExpanded] = useState(false)
  // 统计不分页：使用固定参数，不随明细表换页宽而重新请求。
  const params = toParams(applied, 0, DEFAULT_PAGE_SIZE)
  const q = useQuery({
    queryKey: qk.adminLogStat(params),
    queryFn: () => {
      const fresh = freshNext
      freshNext = false
      return apiFetch<StatResp>(`/admin/logs/stat?${params}`, fresh ? { fresh } : { headers: PREFER_CACHED })
    },
    refetchInterval: 15_000,
    retry: false,
    placeholderData: keepPreviousData,
  })

  if (q.isError) {
    // CH 未启用时统计条静默收起，不挡明细排障（明细也会 501，但让表格报即可）
    return null
  }
  const s = q.data
  const cell = (label: string, value: string, tone?: 'warn' | 'bad') => (
    <InlineStat label={label} value={value} tone={tone ?? 'default'} className="px-3 py-2" />
  )
  const errBp = Number.isFinite(s?.error_rate_bp) ? s!.error_rate_bp : 0
  const countOrDash = (n: number | undefined | null) =>
    typeof n === 'number' && Number.isFinite(n) ? formatCount(n, locale) : '—'
  return (
    <Card role="region" aria-label={t('logs:summary')} data-slot="admin-log-summary" className="@container/stats shrink-0 overflow-hidden rounded-xl">
      <div className="flex min-w-0 flex-wrap items-center">
        <div data-expanded={expanded} className="grid min-w-0 flex-1 basis-[40rem] grid-cols-2 gap-px bg-border/60 [overflow-wrap:anywhere] @min-[31rem]/stats:grid-cols-4 @min-[65rem]/stats:grid-cols-8 [&>div]:bg-card @max-[31rem]/stats:data-[expanded=false]:[&>div:nth-child(n+5)]:hidden">
          {cell(t('admin:logsStatSpend'), typeof s?.amount_micro === 'number' && Number.isFinite(s.amount_micro) ? formatMoneyAggregate(s.amount_micro, locale) : '—')}
          {cell(t('common:requests'), countOrDash(s?.requests))}
          {cell(
            t('admin:statErrorRate'),
            typeof s?.error_rate_bp === 'number' && Number.isFinite(s.error_rate_bp) ? formatBp(errBp, locale) : '—',
            errBp >= 500 ? 'bad' : errBp >= 100 ? 'warn' : undefined,
          )}
          {cell(t('admin:kpiTokens'), countOrDash(s?.tokens))}
          {cell(t('admin:logsStatCacheHit'), typeof s?.cache_hit_bp === 'number' && Number.isFinite(s.cache_hit_bp) ? formatBp(s.cache_hit_bp, locale) : '—')}
          {cell(t('admin:logsStatUsers'), countOrDash(s?.users))}
          {cell('RPM', countOrDash(s?.rpm))}
          {cell('TPM', countOrDash(s?.tpm))}
        </div>
        <div className="flex w-full shrink-0 items-center justify-end gap-3 border-t border-border/60 px-3 py-1.5 @min-[49rem]/stats:w-auto @min-[49rem]/stats:flex-col @min-[49rem]/stats:items-end @min-[49rem]/stats:gap-1 @min-[49rem]/stats:border-t-0 @min-[49rem]/stats:border-l @min-[49rem]/stats:py-2">
          {s && (
            <Tooltip openOnClick content={t('admin:logsRateSourceHint')}>
              <button type="button" className="cursor-help rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <Badge variant="muted" className="underline decoration-dotted decoration-muted-foreground/60 underline-offset-2">
                  {s.rate_source === 'redis' ? t('admin:logsRateLive') : t('admin:logsRateWindow')}
                </Badge>
              </button>
            </Tooltip>
          )}
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="flex cursor-pointer items-center gap-1 rounded text-xs text-primary-ink outline-none transition-[color,background-color,border-color] hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
            {t('logs:moreMetrics')}<ChevronDown aria-hidden className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </button>
        </div>
      </div>
      <ExtraMetrics data={s} expanded={expanded} />
    </Card>
  )
}
