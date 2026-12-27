import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { Activity, ArrowDown, ArrowUp, Gauge, KeyRound, Layers, Link2, Pencil, Plus, Timer, Trash2, TriangleAlert } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { ListState } from '@/components/ui/list-state'
import { Pagination } from '@/components/ui/pagination'
import { Sparkline } from '@/components/ui/sparkline'
import { EmptyState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { toast } from '@/components/ui/toast'
import { Tooltip } from '@/components/ui/tooltip'
import { formatBytes, formatCount } from '@/features/monitor/format'
import { usePermissionScope, useStatsAvailable } from '@/hooks/use-auth'
import { pagedPath, usePagedQuery } from '@/hooks/use-paged-query'
import type { Paged } from '@/hooks/use-paged-query'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { invalidateEgress } from '@/lib/invalidate'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { proxyTrafficOptions } from './options'
import { useReportToast } from './report'
import type { ProbeResult, ProxyRow, ProxyTraffic } from './types'
import { exitIpRecentlyChanged } from './types'
import { ListToolbar, proxyTableLayout } from './ListToolbar'

const ProxyDrawer = lazy(() =>
  import('./ProxyDrawer').then((mod) => ({ default: mod.ProxyDrawer })),
)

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

const detailTrigger = 'min-w-0 max-w-full cursor-help rounded text-left outline-none transition-colors hover:bg-accent/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none'

function ProxyEndpoint({ proxy }: { proxy: ProxyRow }) {
  const { t } = useTranslation()
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[') ? `[${proxy.host}]` : proxy.host
  return (
    <Tooltip openOnClick className="min-w-0 max-w-full" content={
      <span className="flex min-w-0 flex-col gap-1 text-left [overflow-wrap:anywhere]">
        <span className="text-muted-foreground">{t('admin:proxyUrlLabel')}</span>
        <span className="font-mono">{proxy.url_masked}</span>
      </span>
    }>
      <button type="button" data-slot="proxy-endpoint" className={cn(detailTrigger, 'inline-flex items-center gap-1.5 text-xs leading-4 text-muted-foreground tabular-nums max-md:min-h-6')}>
        <span className="sr-only">{t('admin:proxyUrlLabel')} </span>
        <span className="font-mono uppercase">{proxy.scheme}</span>
        {proxy.name !== `${proxy.host}:${proxy.port}` && <>
          <span aria-hidden>·</span>
          {proxy.host === proxy.exit_ip ? <span>{t('admin:proxyPort', { port: proxy.port })}</span> : (
            <span className="inline-flex min-w-0 font-mono"><span className="truncate">{host}</span><span>:{proxy.port}</span></span>
          )}
        </>}
      </button>
    </Tooltip>
  )
}

function ProbeCell({ proxy }: { proxy: ProxyRow }) {
  const { t, i18n } = useTranslation()
  const checked = proxy.checked_at && dayjs(proxy.checked_at)
  const error = failureText(t, proxy.last_error)
  const latency = proxy.latency_ms?.toLocaleString(i18n.language)
  if (!checked && !error) {
    return !proxy.exit_ip && !proxy.cooling && proxy.failed_count === 0 ? <span>{t('admin:proxyNeverTested')}</span> : null
  }
  const details = [
    error && t('admin:proxyLastErrorHint', { reason: error }),
    checked && t('admin:probeAt', { at: checked.format('YYYY-MM-DD HH:mm') }),
    error && proxy.exit_ip && t('admin:proxyLastExit', { ip: proxy.exit_ip }),
    error && latency && t('admin:proxyLastLatency', { ms: latency }),
  ].filter(Boolean).join('\n')
  return (
    <Tooltip openOnClick content={details}>
      <button type="button" data-slot="proxy-probe" className={cn(detailTrigger, 'inline-flex items-center gap-1 tabular-nums max-md:min-h-6',
        error && (proxy.cooling ? 'text-warning-ink' : 'text-destructive-ink'))}>
        {error ? (
          <><TriangleAlert aria-hidden className="size-3.5" />{t('admin:proxyLastError')}</>
        ) : (
          <><Timer aria-hidden className="size-3.5" />{latency ? `${latency} ms` : t('admin:proxyProbeOk')}</>
        )}
      </button>
    </Tooltip>
  )
}

function UsageCell({ proxy }: { proxy: ProxyRow }) {
  const { t, i18n } = useTranslation()
  const count = (n: number) => n.toLocaleString(i18n.language)
  const keys = proxy.max_keys === null ? count(proxy.assigned_keys) : `${count(proxy.assigned_keys)} / ${count(proxy.max_keys)}`
  const details = [
    t('admin:proxyUsageChannels', { n: count(proxy.channel_count) }),
    proxy.max_keys === null ? t('admin:proxyUsageKeys', { n: count(proxy.assigned_keys) })
      : t('admin:proxyKeyCapacity', { n: count(proxy.assigned_keys), max: count(proxy.max_keys) }),
    proxy.max_concurrency !== null && t('admin:proxyUsageConcurrency', { n: count(proxy.max_concurrency) }),
    proxy.groups.length > 0 && t('admin:proxyUsageGroups', { groups: proxy.groups.join(', ') }),
  ].filter(Boolean).join('\n')
  return (
    <Tooltip openOnClick className="max-w-full" content={details}>
      <button type="button" data-slot="proxy-usage" aria-label={details}
        className={cn(detailTrigger, 'inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-5 text-muted-foreground tabular-nums max-md:min-h-6 @min-[58rem]/egress:max-w-48 [&>span]:inline-flex [&>span]:items-center [&>span]:gap-1 [&_svg]:size-3.5')}>
        <span><Link2 aria-hidden />{t('admin:channelsTitle')} <span className="font-medium text-foreground">{formatCount(proxy.channel_count, i18n.language)}</span></span>
        {(proxy.assigned_keys > 0 || proxy.max_keys !== null) && <span><KeyRound aria-hidden />{keys}</span>}
        {proxy.max_concurrency !== null && <span><Gauge aria-hidden />{count(proxy.max_concurrency)}</span>}
        {proxy.groups.length > 0 && <span><Layers aria-hidden />{count(proxy.groups.length)}</span>}
      </button>
    </Tooltip>
  )
}

function hourlyTraffic(row: ProxyTraffic, updatedAt: number) {
  const values = Array<number>(24).fill(0)
  for (const point of row.points) {
    const hoursAgo = Math.floor((updatedAt / 1000 - point.t) / 3600)
    values[Math.max(0, Math.min(23, 23 - hoursAgo))] += point.up_bytes + point.down_bytes
  }
  return values
}

function TrafficCell({ row, updatedAt }: { row?: ProxyTraffic; updatedAt: number }) {
  const { t, i18n } = useTranslation()
  if (!row) return <span className="text-muted-foreground">—</span>
  const bytes = (n: number) => formatBytes(n, i18n.language)
  const total = bytes(row.up_bytes + row.down_bytes)
  return (
    <Tooltip openOnClick content={
      <span className="grid grid-cols-[auto_auto] items-center gap-x-5 gap-y-1.5 text-left text-xs tabular-nums">
        <span className="col-span-full border-b border-border/60 pb-1.5 font-medium">{t('admin:proxyTraffic24h')}</span>
        <span className="inline-flex items-center gap-1 text-muted-foreground"><ArrowDown aria-hidden className="size-3.5 text-chart-1" />{t('admin:proxyTrafficDown')}</span>
        <span className="text-right font-medium">{bytes(row.down_bytes)}</span>
        <span className="inline-flex items-center gap-1 text-muted-foreground"><ArrowUp aria-hidden className="size-3.5 text-chart-2" />{t('admin:proxyTrafficUp')}</span>
        <span className="text-right font-medium">{bytes(row.up_bytes)}</span>
        <span className="text-muted-foreground">{t('admin:proxyTrafficRequests')}</span>
        <span className="text-right font-medium">{row.requests.toLocaleString(i18n.language)}</span>
      </span>
    }>
      <button type="button" data-slot="proxy-traffic" className={cn(detailTrigger, 'inline-flex min-h-9 items-center justify-end gap-2 tabular-nums @max-[27rem]/egress:flex-col-reverse @max-[27rem]/egress:items-end @max-[27rem]/egress:gap-0')}>
        <Sparkline values={hourlyTraffic(row, updatedAt)} area={false} className="h-5 w-[72px] shrink-0 @max-[27rem]/egress:h-4 @max-[27rem]/egress:w-16" />
        <span className="min-w-16 text-right font-medium text-foreground"><span className="sr-only">{t('admin:proxyTraffic24h')} </span>{total}</span>
      </button>
    </Tooltip>
  )
}

export function ProxyList() {
  const { t, i18n } = useTranslation()
  const writable = usePermissionScope()('channel.write') !== 'denied'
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
  const statsAvailable = useStatsAvailable()
  const traffic = useQuery({ ...proxyTrafficOptions('24h'), enabled: statsAvailable, retry: false })
  const trafficById = new Map(traffic.data?.proxies.map(row => [row.proxy_id, row]))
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
                  <Td>
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 @min-[58rem]/egress:max-w-52 @min-[58rem]/egress:flex-col @min-[58rem]/egress:items-start @min-[68rem]/egress:max-w-72">
                      <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                        {writable ? <button
                          type="button"
                          disabled={list.isPlaceholderData}
                          onClick={() => setDrawer({ proxy: p })}
                          className="min-w-0 cursor-pointer truncate rounded-sm text-left font-medium underline decoration-dotted decoration-muted-foreground/60 underline-offset-4 outline-none transition-colors hover:text-primary-ink hover:decoration-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-6 max-md:text-sm"
                          title={p.name}
                        >
                          {p.name}
                        </button> : <span className="truncate font-medium" title={p.name}>{p.name}</span>}
                        {p.is_default && <Badge variant="info">{t('admin:egressDefaultBadge')}</Badge>}
                      </span>
                      <ProxyEndpoint proxy={p} />
                      {p.note && <span className="col-span-full truncate text-xs text-muted-foreground" title={p.note}>{p.note}</span>}
                    </span>
                  </Td>
                  <Td className="@max-[58rem]/egress:col-start-2 @max-[58rem]/egress:row-start-1 @max-[58rem]/egress:justify-self-end @max-[58rem]/egress:self-start">
                    <ProxyStatus proxy={p} />
                  </Td>
                  <Td>
                    <div className="flex min-w-0 flex-col items-start gap-0.5 text-xs leading-4 text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
                      {p.exit_ip && (
                        <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                          <span className="font-mono font-medium text-foreground">{p.exit_ip}</span>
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
                      <ProbeCell proxy={p} />
                      {p.failed_count > 0 && <span>{t('admin:proxyRecentFailures', { n: p.failed_count })}</span>}
                      {p.cooling && p.cooldown_until && <time dateTime={p.cooldown_until} className="text-warning-ink">
                        {t('admin:proxyRecoveryAt', { time: dayjs(p.cooldown_until).format('MM-DD HH:mm') })}
                      </time>}
                    </div>
                  </Td>
                  <Td className="@max-[27rem]/egress:col-span-full">
                    <UsageCell proxy={p} />
                  </Td>
                  <Td numeric className="@max-[58rem]/egress:col-start-2 @max-[58rem]/egress:row-start-2 @max-[58rem]/egress:self-start">
                    <span className="block text-xs text-muted-foreground @min-[58rem]/egress:hidden">{t('admin:proxyTraffic24h')}</span>
                    <TrafficCell row={trafficById.get(p.id)} updatedAt={traffic.dataUpdatedAt} />
                  </Td>
                  {writable && <Td className="@max-[27rem]/egress:col-span-full">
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
        <Suspense fallback={null}>
          <ProxyDrawer
            proxy={drawer.proxy}
            onClose={() => setDrawer(null)}
            onDone={(r) => {
              report(r)
              invalidate()
            }}
          />
        </Suspense>
      )}
    </>
  )
}
