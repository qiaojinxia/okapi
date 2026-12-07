import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { formatCount, formatMoney } from '@/lib/money'

export interface LeaderboardRow {
  user_id: number | string
  username: string
  requests: number | string
  tokens: number | string
  amount_micro: number | string
}


/// 用户消耗排行（#1790-11）：CH mv_user_day 聚合。
export function LeaderboardCard({ days }: { days: number }) {
  const { t, i18n } = useTranslation()
  const board = useQuery({
    queryKey: qk.adminLeaderboard(days),
    queryFn: () =>
      apiFetch<{ data: LeaderboardRow[] }>(`/admin/leaderboard?days=${days}&limit=20`),
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('admin:leaderboard')}</CardTitle>
      </CardHeader>
      <CardContent>
        {board.isError ? (
          <ErrorState message={describeError(board.error)} onRetry={() => void board.refetch()} />
        ) : board.isPending ? (
          <TableSkeleton rows={5} cols={6} />
        ) : (board.data?.data ?? []).length === 0 ? (
          <EmptyState hint={t('admin:leaderboardEmptyHint')} />
        ) : (
          <Table>
            <THead>
              <Tr>
                <Th>#</Th>
                <Th>{t('admin:userId')}</Th>
                <Th>{t('common:username')}</Th>
                <Th numeric>{t('admin:requests')}</Th>
                <Th numeric>{t('admin:tokens')}</Th>
                <Th numeric>{t('admin:spend')}</Th>
              </Tr>
            </THead>
            <TBody>
              {(board.data?.data ?? []).map((row, i) => (
                <Tr key={String(row.user_id)}>
                  <Td className="tabular-nums text-muted-foreground">{i + 1}</Td>
                  <Td className="font-mono">
                    {/* 榜首用户消费异常时，下一步永远是"看他都调了什么"——直达明细 */}
                    <Link
                      to="/admin/logs"
                      search={{ user_id: Number(row.user_id), hours: days * 24 }}
                      className="rounded-sm underline decoration-dotted underline-offset-4 outline-none hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                    >
                      {String(row.user_id)}
                    </Link>
                  </Td>
                  <Td className="font-medium">{row.username || '—'}</Td>
                  <Td numeric>{formatCount(Number(row.requests), i18n.language)}</Td>
                  <Td numeric>{formatCount(Number(row.tokens), i18n.language)}</Td>
                  <Td numeric className="font-medium">{formatMoney(Number(row.amount_micro), i18n.language)}</Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}
