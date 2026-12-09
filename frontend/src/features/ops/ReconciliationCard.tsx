import { useMutation, useQuery } from '@tanstack/react-query'
import { Scale } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useConfirm } from '@/components/ui/confirm'
import { Badge } from '@/components/ui/badge'
import { toast } from '@/components/ui/toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ErrorState, LoadingState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatMoneyAggregate } from '@/lib/money'
import { qk } from '@/lib/query-keys'

// 对账看的是 micro 级差额：不足最小显示单位的非零差额保留有效位，否则几十 micro 的不一致会显示成 $0.00。
const microMoney = (micro: number, locale: string) => formatMoneyAggregate(micro, locale, true)

export interface DriftRow {
  user_id: number
  username: string | null
  events_sum_micro: number
  redis_effective_micro: number
  pg_snapshot_micro: number
}

export interface ReconResp {
  drift_count: number
  drifts: DriftRow[]
}

/// 三方对账（事件重放 / Redis 热账本 / PG 快照）。
///
/// 展示用管理员语言而非架构黑话：三列钱各自"是什么、谁说了算"要一句话讲清，
/// 差额直接算好标红——此前只给三列原始数字，管理员对着 events_sum 不知道
/// 该信哪列、差多少、下一步干什么。
///
/// 「按账本校准」是唯一能消掉漂移的动作。对账任务只报不修（此前这里的提示文案却写着
/// "会按账本自动校准"，站长照着等会一直等下去），而热余额丢了不是显示问题——
/// `reserve.lua` 对缺键按 0 处理且不回源 PG，那些用户的 key 是真的调不通。
export function ReconciliationCard() {
  const { t, i18n } = useTranslation()

  const recon = useQuery({
    queryKey: qk.reconciliation,
    queryFn: () => apiFetch<ReconResp>('/admin/reconciliation'),
  })
  const flush = useMutation({
    mutationFn: () => apiFetch('/admin/cache/flush', { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success(t('admin:reconFlushed'))
      void recon.refetch()
    },
    onError: (err) => toast.error(describeError(err)),
  })

  const { confirm, dialog } = useConfirm()
  const repair = useMutation({
    mutationFn: (body: { user_id: number } | { all: true; limit: number }) =>
      apiFetch<{ repaired: number }>('/admin/reconciliation/repair', { method: 'POST', body }),
    onSuccess: (r) => {
      toast.success(t('admin:reconRepaired', { n: r.repaired }))
      void recon.refetch()
    },
    onError: (err) => toast.error(describeError(err)),
  })

  const drifts = recon.data?.drifts ?? []

  return (
    <Card>
      <CardHeader className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b border-border/60 pb-4">
        <CardTitle className="flex items-center gap-2">
          <Scale className="h-4 w-4 text-primary" />
          {t('admin:reconciliation')}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" loading={flush.isPending} onClick={() => flush.mutate()}>
            {t('admin:cacheFlush')}
          </Button>
          <Button size="sm" variant="outline" loading={recon.isFetching && !recon.isPending} onClick={() => void recon.refetch()}>
            {t('common:refresh')}
          </Button>
          {drifts.length > 0 && (
            <Button
              size="sm"
              disabled={repair.isPending}
              onClick={() =>
                confirm({
                  title: t('admin:reconRepairAllTitle'),
                  description: t('admin:reconRepairAllDesc', { n: drifts.length }),
                  confirmLabel: t('admin:reconRepair'),
                  tone: 'default',
                  onConfirm: () => repair.mutate({ all: true, limit: 100000 }),
                })
              }
            >
              {t('admin:reconRepairAll')}
            </Button>
          )}
        </div>
        {/* 三列钱各自是什么、以谁为准：不解释清楚，出漂移时管理员不知道该信哪列 */}
        <CardDescription className="col-span-2">{t('admin:reconLegend')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 pt-4">
        {recon.isPending ? (
          <LoadingState className="py-6" />
        ) : recon.isError ? (
          <ErrorState message={describeError(recon.error)} onRetry={() => void recon.refetch()} />
        ) : drifts.length === 0 ? (
          <p className="rounded-lg border border-success-subtle-border bg-success-subtle px-3.5 py-2.5 text-sm text-success-ink">{t('admin:reconOk')}</p>
        ) : (
          <>
            <p className="text-xs text-warning-ink">{t('admin:reconDriftHint')}</p>
            <Table>
              <THead>
                <Tr>
                  <Th>{t('common:username')}</Th>
                  <Th numeric>{t('admin:reconLedger')}</Th>
                  <Th numeric>{t('admin:reconLive')}</Th>
                  <Th numeric>{t('admin:reconDelta')}</Th>
                  <Th numeric>{t('admin:reconSnapshot')}</Th>
                  <Th />
                </Tr>
              </THead>
              <TBody>
                {drifts.map((d) => {
                  const delta = d.redis_effective_micro - d.events_sum_micro
                  return (
                    <Tr key={d.user_id}>
                      <Td>
                        {d.username ?? '?'}{' '}
                        <span className="text-xs text-muted-foreground">#{d.user_id}</span>
                      </Td>
                      <Td numeric>{microMoney(d.events_sum_micro, i18n.language)}</Td>
                      <Td numeric>{microMoney(d.redis_effective_micro, i18n.language)}</Td>
                      <Td numeric>
                        <Badge variant={delta === 0 ? 'muted' : 'destructive'}>
                          {delta > 0 ? '+' : ''}
                          {microMoney(delta, i18n.language)}
                        </Badge>
                      </Td>
                      <Td numeric className="text-muted-foreground">
                        {microMoney(d.pg_snapshot_micro, i18n.language)}
                      </Td>
                      <Td>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={repair.isPending}
                          onClick={() => repair.mutate({ user_id: d.user_id })}
                        >
                          {t('admin:reconRepair')}
                        </Button>
                      </Td>
                    </Tr>
                  )
                })}
              </TBody>
            </Table>
          </>
        )}
      </CardContent>
      {dialog}
    </Card>
  )
}
