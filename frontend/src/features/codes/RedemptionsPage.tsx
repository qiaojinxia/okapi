import { Ban, Plus } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ListState } from '@/components/ui/list-state'
import { EmptyState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { GenerateDrawer } from '@/features/codes/GenerateDrawer'
import { CODE_STATUS, CODE_STATUS_FILTERS } from '@/features/codes/types'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { PageHeader, Toolbar } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { Select } from '@/components/ui/select'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { usePermission } from '@/hooks/use-auth'
import { pagedPath, usePagedQuery, withFilters } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { oneOf } from '@/lib/search-params'
import { ConfirmDialog } from '@/components/ui/confirm'

const routeApi = getRouteApi('/admin/codes')

interface CodeRow {
  id: number
  batch_id: string
  amount_micro: number
  status: number
  plan_code: string | null
  bind_user_id: number | null
  redeemed_by: number | null
  redeemed_at: string | null
  created_at: string
}

/// 兑换码页。
///
/// 列表不含码明文（后端只存 SHA-256，生成时一次性返回），故"生成"是一次性动作，
/// 放在抽屉里并把结果留在抽屉内让用户复制，而不是塞在列表页顶部。
export function RedemptionsPage() {
  const { t, i18n } = useTranslation()
  // 生成（POST /admin/redemptions）与停用批次（DELETE /admin/redemptions/:batch）均要求 user.balance_adjust，
  // 与后端统一（发码与止损停用同权）；仅 pricing.read 时只读列表、不显示可点按钮
  const can = usePermission()
  const canCreate = can('user.balance_adjust')
  const queryClient = useQueryClient()
  // 状态筛选与页码都在地址里。此前写死 limit=100：一批码就能生成几百上千张，
  // 超出的那部分在页面上根本看不到
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const status = search.status ?? ''
  const setStatus = (value: string) =>
    void navigate({ search: withFilters({ status: oneOf(value, CODE_STATUS_FILTERS) }) })
  const [drawer, setDrawer] = useState(false)
  const canDisable = can('user.balance_adjust')
  const [batch, setBatch] = useState<CodeRow | null>(null)
  const batchId = batch?.batch_id ?? ''
  const unused = useQuery({
    queryKey: qk.unusedBatch(batchId),
    enabled: canDisable && !!batchId,
    staleTime: 0,
    retry: false,
    queryFn: ({ signal }) => apiFetch<Paged<CodeRow>>(pagedPath('/admin/redemptions', { limit: 1, offset: 0 }, {
      batch: batchId, status: String(CODE_STATUS.unused),
    }), { signal }),
  })
  const { query: codes, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminRedemptionsPage(status, page),
    queryFn: (page) => apiFetch<Paged<CodeRow>>(pagedPath('/admin/redemptions', page, { status })),
  })
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: qk.adminRedemptionsAll })

  const disableBatch = useMutation({
    mutationFn: (batch: string) =>
      apiFetch<{ affected: number }>(`/admin/redemptions/${batch}`, { method: 'DELETE' }),
    onSuccess: (r) => {
      toast.success(t('admin:batchDisabled', { n: r.affected }))
      invalidate()
    },
  })

  const statusLabel = (s: number) => {
    if (s === CODE_STATUS.used) return t('admin:codeUsed')
    if (s === CODE_STATUS.disabled) return t('common:disabled')
    return t('admin:codeUnused')
  }


  return (
    <div className="list-page">
      <PageHeader
        className="shrink-0"
        title={t('admin:codeListTitle')}
        description={t('admin:codesDesc')}
        meta={codes.data && t('common:totalCount', { n: codes.data.total })}
        action={
          canCreate && (
            <Button onClick={() => setDrawer(true)}>
              <Plus className="h-4 w-4" />
              {t('admin:redeemGenerate')}
            </Button>
          )
        }
      />

      <Toolbar
        className="shrink-0"
        filters={
          <>
            <Select
              id="cstatus"
              className="w-40"
              aria-label={t('common:status')}
              value={status}
              onChange={setStatus}
              placeholder={t('admin:codeAllStatus')}
              options={[
                { value: '1', label: t('admin:codeUnused') },
                { value: '2', label: t('admin:codeUsed') },
                { value: '3', label: t('common:disabled') },
              ]}
            />
            {status !== '' && (
              <Button size="sm" variant="ghost" onClick={() => setStatus('')}>
                {t('common:clearFilters')}
              </Button>
            )}
          </>
        }
      />
      <ConfirmDialog onClose={() => setBatch(null)} req={batch && canDisable ? {
        title: t('admin:disableBatch'),
        confirmLabel: t('admin:disableBatch'),
        disabled: unused.fetchStatus !== 'idle' || !unused.isSuccess || !(unused.data.total > 0) || disableBatch.isPending,
        onConfirm: () => disableBatch.mutate(batch.batch_id),
        description: <div className="space-y-2">
          <p>{t('admin:codeBatch')} <span className="font-mono text-foreground">{batch.batch_id}</span></p>
          <p>{t('admin:codeFaceValue')} <strong className="text-foreground">{formatMoney(batch.amount_micro, i18n.language)}</strong>
            {batch.plan_code && <> · {t('admin:codePlan')} {batch.plan_code}</>}</p>
          <div role="status" className="font-medium text-foreground">
            {unused.isFetching || unused.isPending ? t('admin:codeBatchLoading') : unused.isError ? <>
              {t('admin:codeBatchFailed')} <Button variant="outline" size="sm" onClick={() => void unused.refetch()}>{t('common:retry')}</Button>
            </> : unused.data.total > 0 ? t('admin:codeBatchEstimate', { n: unused.data.total }) : t('admin:codeBatchEmpty')}
          </div>
          <p>{t('admin:disableBatchHint')}</p>
        </div>,
      } : null} />

      <ListState
        query={codes}
        skeleton={{ rows: 6, cols: 8 }}
        empty={
          status !== '' ? (
            <EmptyState
              title={t('common:noResults')}
              hint={t('common:noResultsHint')}
              action={
                <Button variant="outline" onClick={() => setStatus('')}>
                  {t('common:clearFilters')}
                </Button>
              }
            />
          ) : (
            <EmptyState
              hint={t('admin:codesEmptyHint')}
              action={
                canCreate && (
                  <Button variant="outline" onClick={() => setDrawer(true)}>
                    <Plus className="h-4 w-4" />
                    {t('admin:redeemGenerate')}
                  </Button>
                )
              }
            />
          )
        }
      >
        <Table
          stickyHeader
          className="table-fixed md:min-w-[68rem] max-md:[&_td]:h-auto max-md:[&_td]:min-w-0 max-md:[&_td]:p-0"
          scrollResetKey={`${status}:${pager.offset}:${pager.limit}`}
          aria-busy={codes.isFetching}
        >
          <colgroup className="max-md:hidden">
            <col className="w-14" />
            <col className="w-72" />
            <col className="w-24" />
            <col className="w-24" />
            <col />
            <col className="w-28" />
            <col className="w-28" />
            <col className="w-28" />
            <col className="w-20" />
          </colgroup>
          <THead className="max-md:sr-only max-md:!absolute">
            <Tr>
              <Th>ID</Th>
              <Th>{t('admin:codeBatch')}</Th>
              <Th numeric>{t('admin:codeFaceValue')}</Th>
              <Th>{t('common:status')}</Th>
              <Th>{t('admin:codePlan')}</Th>
              <Th>{t('admin:codeCreated')}</Th>
              <Th>{t('admin:codeRedeemedBy')}</Th>
              <Th>{t('admin:codeRedeemedAt')}</Th>
              <Th className="text-right">{t('common:actions')}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((c) => (
              <Tr key={c.id} className="max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto_auto] max-md:items-center max-md:gap-x-2 max-md:gap-y-1 max-md:px-3 max-md:py-2">
                <Td className="font-mono text-muted-foreground tabular-nums max-md:col-start-1 max-md:row-start-1">{c.id}</Td>
                <Td className="max-md:col-span-full max-md:row-start-2">
                  <span className="block font-mono text-xs text-muted-foreground max-md:break-all md:truncate" title={c.batch_id}>
                    {c.batch_id}
                  </span>
                </Td>
                <Td numeric className="font-medium max-md:col-start-2 max-md:row-start-1">{formatMoney(c.amount_micro, i18n.language)}</Td>
                <Td className="max-md:col-start-3 max-md:row-start-1">
                  <Badge dot variant={c.status === CODE_STATUS.unused ? 'success' : 'muted'}>
                    {statusLabel(c.status)}
                  </Badge>
                </Td>
                <Td className="max-md:col-span-2 max-md:row-start-3 max-md:text-xs md:truncate" title={c.plan_code ?? undefined}>{c.plan_code ?? '—'}</Td>
                <Td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums max-md:col-span-2 max-md:row-start-4">{dayjs(c.created_at).format('MM-DD HH:mm')}</Td>
                <Td className="tabular-nums max-md:text-xs">{c.redeemed_by ?? <span className="max-md:hidden">—</span>}</Td>
                <Td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                  {c.redeemed_at ? dayjs(c.redeemed_at).format('MM-DD HH:mm') : <span className="max-md:hidden">—</span>}
                </Td>
                <Td className="max-md:col-start-3 max-md:row-span-2 max-md:row-start-3">
                  <div className="flex items-center justify-end">
                    <ActionGroup label={t('common:actions')}>
                      <IconButton
                        icon={Ban}
                        label={t('admin:disableBatch')}
                        variant="destructive"
                        disabled={!canDisable || codes.isPlaceholderData || disableBatch.isPending || c.status !== CODE_STATUS.unused}
                        onClick={() => setBatch(c)}
                      />
                    </ActionGroup>
                  </div>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </ListState>

      <Pagination {...pager} total={codes.data?.total} className="shrink-0" />

      {drawer && <GenerateDrawer onClose={() => setDrawer(false)} onDone={invalidate} />}
    </div>
  )
}
