import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type { ChannelRow } from '@/features/stats/types'
import { BAD_BP, WARN_BP } from '@/lib/health'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Pagination } from '@/components/ui/pagination'
import { Tooltip } from '@/components/ui/tooltip'
import { EmptyState, LoadingState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatBp, formatCount, formatMoney, formatTokensPerSec } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { usePagination } from '@/hooks/use-pagination'
import { maskEmails } from '@/lib/mask'

export function healthVariant(bp: number): 'success' | 'muted' | 'destructive' {
  if (bp >= BAD_BP) return 'destructive'
  if (bp >= WARN_BP) return 'muted'
  return 'success'
}


export function ChannelHealthCard({ days }: { days: number }) {
  const { t, i18n } = useTranslation()
  const pager = usePagination()
  const q = useQuery({
    queryKey: qk.statsChannels(days, pager.limit, pager.offset),
    queryFn: () => apiFetch<{ total_items: number; data: ChannelRow[] }>(`/admin/stats/channels?days=${days}&limit=${pager.limit}&offset=${pager.offset}`),
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('admin:statChannels')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">{t('admin:statChannelsHint')}</p>
        {q.isError ? (
          <p className="text-sm text-destructive-ink">{describeError(q.error)}</p>
        ) : q.isPending ? <LoadingState /> : q.data.data.length === 0 ? <EmptyState hint={t('admin:trendEmptyHint')} /> : (
          <Table>
            <THead>
              <Tr>
                <Th>{t('admin:channelName')}</Th>
                <Th>{t('admin:provider')}</Th>
                <Th>{t('common:requests')}</Th>
                <Th>{t('admin:statErrorRate')}</Th>
                <Th>TTFT p50 / p95 / p99</Th>
                <Th>{t('admin:statTps')}</Th>
                <Th>{t('admin:statStickyRate')}</Th>
                <Th>{t('admin:statFailovers')}</Th>
                <Th>{t('common:amount')}</Th>
              </Tr>
            </THead>
            <TBody>
              {(q.data?.data ?? []).map((c) => (
                <Tr key={c.channel_id}>
                  <Td className="max-w-48 truncate" title={c.channel_id === 0 ? t('admin:dashboardUnassignedChannel') : maskEmails(c.name || `#${c.channel_id}`)}>
                    {c.channel_id === 0 ? (
                      // id=0 不是渠道：请求在选到渠道之前就失败了（没有可用渠道、客户端提前断开…）。
                      // 日志页的渠道筛选只收正整数，链过去会变成"全部渠道"，所以这里只给说明不给链接
                      <Tooltip content={t('admin:statUnassignedHint')}>
                        <span tabIndex={0} className="cursor-help rounded underline decoration-dotted outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
                          {t('admin:dashboardUnassignedChannel')}
                        </span>
                      </Tooltip>
                    ) : (
                      /* 红灯渠道 → 一键到该渠道的失败明细，不必记 id 再去日志页手敲 */
                      <Link
                        to="/admin/logs"
                        search={{
                          channel_id: c.channel_id,
                          hours: days * 24,
                          errors_only: c.error_rate_bp >= WARN_BP ? true : undefined,
                        }}
                        className="underline decoration-dotted hover:text-foreground"
                      >
                        {maskEmails(c.name || `#${c.channel_id}`)}
                      </Link>
                    )}
                  </Td>
                  <Td>
                    {c.provider ? <Badge variant="muted">{c.provider}</Badge> : <span className="text-muted-foreground">—</span>}
                  </Td>
                  <Td>{formatCount(c.requests, i18n.language)}</Td>
                  <Td>
                    <Badge variant={healthVariant(c.error_rate_bp)}>
                      {formatBp(c.error_rate_bp, i18n.language)}
                    </Badge>
                  </Td>
                  <Td className="font-mono text-xs">
                    {/* 没有一次成功出字的渠道（含 id=0）没有首字分位，后端给 null */}
                    {c.ttft_p50_ms == null ? <span className="text-muted-foreground">—</span> : `${c.ttft_p50_ms} / ${c.ttft_p95_ms ?? '—'} / ${c.ttft_p99_ms ?? '—'} ms`}
                  </Td>
                  <Td>{formatTokensPerSec(c.tokens_per_1k_sec, i18n.language)}</Td>
                  <Td>{formatBp(c.sticky_rate_bp, i18n.language)}</Td>
                  <Td>{formatCount(c.failovers, i18n.language)}</Td>
                  <Td>{formatMoney(c.amount_micro, i18n.language)}</Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        )}
        <Pagination {...pager} total={q.isError ? undefined : q.data?.total_items} disabled={q.isFetching} className="rounded-lg shadow-none" />
      </CardContent>
    </Card>
  )
}
