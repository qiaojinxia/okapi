import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { Activity, Pencil, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { ListState } from '@/components/ui/list-state'
import { Pagination } from '@/components/ui/pagination'
import { EmptyState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { toast } from '@/components/ui/toast'
import { pagedPath, usePagedQuery } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { invalidateEgress } from '@/lib/invalidate'
import { qk } from '@/lib/query-keys'
import { usePermission } from '@/hooks/use-auth'
import { ProxyDrawer } from './ProxyDrawer'
import { proxyTrafficOptions } from './options'
import { formatBytes } from '@/features/monitor/format'
import { useReportToast } from './report'
import type { ProbeResult, ProxyRow } from './types'
import { exitIpRecentlyChanged } from './types'
import { ListToolbar, proxyTableLayout } from './ListToolbar'

const testKey = [...qk.adminProxies, 'test'] as const

/// 最近一次失败的原因：网关记的连接失败码、核实 / 测试用的探测码翻成人话，其余（测试失败的原文）照原样。
function failureText(t: (key: string, options?: Record<string, unknown>) => string, raw: string | null) {
  if (raw === null) return undefined
  return t(`admin:proxyFailure_${raw}`, { defaultValue: t(`admin:proxyProbe_${raw}`, { defaultValue: raw }) })
}

function ProxyStatus({ proxy }: { proxy: ProxyRow }) {
  const { t } = useTranslation()
  if (proxy.status !== 1) return <Badge variant="muted" dot>{t('common:disabled')}</Badge>
  if (proxy.cooling) {
    return (
      <Badge variant="warning" dot title={failureText(t, proxy.last_error)}>
        {t('admin:proxyCooling')}
      </Badge>
    )
  }
  return <Badge variant="success" dot>{t('common:enabled')}</Badge>
}

/// 列表里的近 24 小时流量：合计加上下行。
function TrafficCell({ row }: { row: { up_bytes: number; down_bytes: number } | undefined }) {
  const { t, i18n } = useTranslation()
  if (!row) return <span className="text-muted-foreground">—</span>
  return (
    <span className="flex flex-col items-end tabular-nums">
      <span className="font-medium text-foreground">{formatBytes(row.up_bytes + row.down_bytes, i18n.language)}</span>
      <span className="text-[11px] text-muted-foreground">
        {t('admin:proxyTrafficSplit', {
          down: formatBytes(row.down_bytes, i18n.language),
          up: formatBytes(row.up_bytes, i18n.language),
        })}
      </span>
    </span>
  )
}

export function ProxyList() {
  const { t, i18n } = useTranslation()
  const writable = usePermission()('channel.write')
  const queryClient = useQueryClient()
  const { confirm, dialog } = useConfirm()
  const [drawer, setDrawer] = useState<{ proxy?: ProxyRow } | null>(null)
  const testing = useMutationState({
    filters: { mutationKey: testKey, status: 'pending' },
    select: mutation => (mutation.state.variables as ProxyRow).id,
  })
  const report = useReportToast()
  const { query: list, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminProxiesPage(page),
    queryFn: (page) => apiFetch<Paged<ProxyRow>>(pagedPath('/admin/proxies', page)),
  })
  // 近 24 小时流量是附加列：没有 ClickHouse（501）或查不到时只显示「—」，不挡列表
  const traffic = useQuery({ ...proxyTrafficOptions('24h'), retry: false })
  const trafficOf = (id: number) => traffic.data?.proxies.find((r) => r.proxy_id === id)
  const invalidate = () => void invalidateEgress(queryClient)
  const test = useMutation({
    mutationKey: testKey,
    mutationFn: (proxy: ProxyRow) => apiFetch<ProbeResult>(`/admin/proxies/${proxy.id}/test`, { method: 'POST' }),
    onSuccess: (r, proxy) => {
      const action = `proxy:${proxy.id}:test`
      if (r.ok && r.exit_ip_changed) {
        toast(proxy.name, { action, tone: 'warning', description: t('admin:proxyExitChangedToast', r.exit_ip_changed) })
      } else if (r.ok) {
        const ip = r.exit_ip ?? t('admin:proxyExitUnknown')
        const description = r.latency_ms == null ? `${t('admin:proxyProbeOk')} · ${ip}`
          : t('admin:proxyProbeOkToast', { ip, ms: r.latency_ms })
        toast(proxy.name, { action, tone: 'success', description })
      } else {
        const reason = t(`admin:proxyProbe_${r.error_code ?? 'probe_failed'}`, { defaultValue: r.error_code ?? t('admin:proxyProbeFailed') })
        toast(proxy.name, { action, tone: 'error', description: [reason, r.error].filter(Boolean).join(' · ') })
      }
      invalidate()
    },
    onError: (error, proxy) => toast(proxy.name, { action: `proxy:${proxy.id}:test`, tone: 'error', description: describeError(error) }),
  })
  const remove = useMutation({
    mutationFn: (id: number) => apiFetch(`/admin/proxies/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success(t('common:deleted'))
      invalidate()
    },
  })
  const create = writable && (
    <Button onClick={() => setDrawer({})}>
      <Plus className="h-4 w-4" />
      {t('admin:proxyCreate')}
    </Button>
  )

  return (
    <>
      {dialog}
      <ListToolbar total={list.data?.total}>{create}</ListToolbar>
      <ListState query={list} skeleton={{ rows: 6, cols: writable ? 6 : 5 }}
        empty={<EmptyState title={t('admin:proxiesEmptyTitle')} hint={writable ? t('admin:proxiesEmptyHint') : undefined} />}>
        <Table stickyHeader scrollResetKey={`${pager.offset}:${pager.limit}`} className={proxyTableLayout}>
          <THead>
            <Tr>
              <Th>{t('admin:proxyName')}</Th>
              <Th>{t('common:status')}</Th>
              <Th>{t('admin:proxyExit')}</Th>
              <Th>{t('admin:proxyUsage')}</Th>
              <Th numeric>{t('admin:proxyTraffic24h')}</Th>
              {writable && <Th className="text-right">{t('common:actions')}</Th>}
            </Tr>
          </THead>
          <TBody>
            {rows.map((p) => {
              const used = p.channel_count > 0 || p.is_default
              return (
                <Tr key={p.id}>
                  <Td className="@max-[58rem]/egress:col-span-full @max-[58rem]/egress:row-start-1 @max-[58rem]/egress:grid @max-[58rem]/egress:grid-cols-subgrid @max-[58rem]/egress:gap-y-0.5">
                    <span className="flex min-w-0 max-w-64 flex-col gap-0.5 @max-[58rem]/egress:contents">
                      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {writable ? <button
                          type="button"
                          disabled={list.isPlaceholderData}
                          onClick={() => setDrawer({ proxy: p })}
                          className="min-w-0 cursor-pointer truncate rounded-sm text-left font-medium underline decoration-dotted decoration-muted-foreground/60 underline-offset-4 outline-none transition-colors hover:text-primary-ink hover:decoration-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:text-sm"
                          title={p.name}
                        >
                          {p.name}
                        </button> : <span className="truncate font-medium" title={p.name}>{p.name}</span>}
                        {p.is_default && <Badge variant="info">{t('admin:egressDefaultBadge')}</Badge>}
                      </span>
                      <span className="col-span-full font-mono text-xs text-muted-foreground [overflow-wrap:anywhere] @min-[58rem]/egress:truncate" title={p.url_masked}>
                        {p.url_masked}
                      </span>
                      {p.note && <span className="col-span-full truncate text-xs text-muted-foreground" title={p.note}>{p.note}</span>}
                    </span>
                  </Td>
                  <Td className="@max-[58rem]/egress:col-start-2 @max-[58rem]/egress:row-start-1 @max-[58rem]/egress:justify-self-end @max-[58rem]/egress:self-start">
                    <ProxyStatus proxy={p} />
                  </Td>
                  <Td>
                    <div className="flex min-w-0 flex-col items-start gap-1 text-xs leading-4 text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
                      {(p.exit_ip || p.checked_at) && (
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="font-mono font-medium text-foreground">{p.exit_ip ?? '—'}</span>
                          {p.exit_country && <Badge variant="outline">{p.exit_country}</Badge>}
                          {exitIpRecentlyChanged(p) && (
                            <Badge
                              variant="warning"
                              title={t('admin:proxyExitChangedTip', {
                                previous: p.previous_exit_ip ?? '—',
                                current: p.exit_ip ?? '—',
                                at: p.exit_ip_changed_at ? new Date(p.exit_ip_changed_at).toLocaleString(i18n.language) : '',
                              })}
                            >
                              {t('admin:proxyExitChanged')}
                            </Badge>
                          )}
                        </span>
                      )}
                      {p.checked_at ? (
                        <time dateTime={p.checked_at} title={new Date(p.checked_at).toLocaleString(i18n.language)}>
                          {p.latency_ms !== null ? `${p.latency_ms} ms · ` : ''}
                          {dayjs(p.checked_at).format('MM-DD HH:mm')}
                        </time>
                      ) : !p.exit_ip && !p.last_error && !p.cooling && p.failed_count === 0 && <span>{t('admin:proxyNeverTested')}</span>}
                      {p.last_error && !p.cooling && <span className="text-destructive-ink" title={failureText(t, p.last_error)}>
                        {t('admin:proxyLastProbeFailed')}
                      </span>}
                      {p.failed_count > 0 && <span>{t('admin:proxyRecentFailures', { n: p.failed_count })}</span>}
                      {p.cooling && p.cooldown_until && <time dateTime={p.cooldown_until} className="text-warning-ink">
                        {t('admin:proxyRecoveryAt', { time: dayjs(p.cooldown_until).format('MM-DD HH:mm') })}
                      </time>}
                    </div>
                  </Td>
                  <Td className="@max-[58rem]/egress:col-span-full">
                    <span className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs leading-5 text-muted-foreground tabular-nums @min-[58rem]/egress:min-w-32 @min-[58rem]/egress:max-w-48 @min-[58rem]/egress:flex-col @min-[58rem]/egress:gap-y-0">
                      <span>{t('admin:proxyUsageChannels', { n: p.channel_count })}</span>
                      <span>{p.max_keys === null ? t('admin:proxyUsageKeys', { n: p.assigned_keys })
                        : t('admin:proxyKeyCapacity', { n: p.assigned_keys, max: p.max_keys })}</span>
                      {p.max_concurrency !== null && <span>{t('admin:proxyUsageConcurrency', { n: p.max_concurrency })}</span>}
                      {p.groups.length > 0 && (
                        <span className="max-w-full truncate @min-[58rem]/egress:w-0 @min-[58rem]/egress:min-w-full" title={p.groups.join(', ')}>
                          {t('admin:proxyUsageGroups', { groups: p.groups.join(', ') })}
                        </span>
                      )}
                    </span>
                  </Td>
                  <Td numeric className="@max-[58rem]/egress:col-start-2 @max-[58rem]/egress:row-start-2 @max-[58rem]/egress:self-start">
                    <span className="text-xs text-muted-foreground @min-[58rem]/egress:hidden">{t('admin:proxyTraffic24h')} </span>
                    <TrafficCell row={trafficOf(p.id)} />
                  </Td>
                  {writable && <Td className="@max-[58rem]/egress:col-span-full">
                    <div className="flex items-center justify-end">
                      <ActionGroup label={t('common:actions')} className="@max-[27rem]/egress:w-full @max-[27rem]/egress:justify-around">
                        <IconButton
                          icon={Activity}
                          label={t('admin:proxyTest')}
                          mobileLabel={t('admin:proxyTest')}
                          loading={testing.includes(p.id)}
                          disabled={list.isPlaceholderData}
                          onClick={() => {
                            if (!queryClient.isMutating({ mutationKey: testKey, predicate: m => (m.state.variables as ProxyRow).id === p.id })) test.mutate(p)
                          }}
                        />
                        <IconButton icon={Pencil} label={t('common:edit')} mobileLabel={t('common:edit')} disabled={list.isPlaceholderData} onClick={() => setDrawer({ proxy: p })} />
                        <IconButton
                          icon={Trash2}
                          label={t('common:delete')}
                          mobileLabel={t('common:delete')}
                          tooltip={
                            p.is_default
                              ? t('admin:proxyCannotDeleteDefault')
                              : used
                                ? t('admin:proxyCannotDeleteInUse')
                                : undefined
                          }
                          variant="destructive"
                          disabled={used || list.isPlaceholderData || remove.isPending}
                          onClick={() =>
                            confirm({
                              title: t('common:confirmDeleteTitle', { name: p.name }),
                              description: t(
                                p.assigned_keys > 0 ? 'admin:proxyDeleteReassignConfirm' : 'admin:proxyDeleteConfirm',
                                { n: p.assigned_keys },
                              ),
                              onConfirm: () => remove.mutate(p.id),
                            })
                          }
                        />
                      </ActionGroup>
                    </div>
                  </Td>}
                </Tr>
              )
            })}
          </TBody>
        </Table>
      </ListState>
      <Pagination {...pager} total={list.data?.total} />
      {writable && drawer !== null && (
        <ProxyDrawer
          proxy={drawer.proxy}
          onClose={() => setDrawer(null)}
          onDone={(r) => {
            report(r)
            invalidate()
          }}
        />
      )}
    </>
  )
}
