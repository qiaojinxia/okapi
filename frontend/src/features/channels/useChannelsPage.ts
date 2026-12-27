import { useMutation, useMutationState, useQuery, useQueryClient, type Mutation, type UseMutationOptions } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { useMe, usePermission, useStatsAvailable } from '@/hooks/use-auth'
import { invalidateChannels } from '@/lib/invalidate'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { useTranslation } from 'react-i18next'
import type { ChannelEditFocus } from '@/features/channels/ChannelDrawer'
import {
  channelRowHealth,
  useChannelHealth24h,
  useChannelUsage,
  type ChannelUsageRow,
} from '@/features/channels/ChannelHealthCell'
import {
  CHANNEL_STATUS_FILTERS,
  CHANNEL_STATUS_VALUE,
  PROVIDERS,
  type ChannelBalance,
  type ChannelRow,
  type ChannelTab,
  type ChannelViewMode,
} from '@/features/channels/types'
import { describeEgress } from '@/features/proxies/EgressPicker'
import { proxyGroupOptions, proxyOptions } from '@/features/proxies/options'
import type { ChannelRow as ChannelStatRow } from '@/features/stats/types'
import { toast } from '@/components/ui/toast'
import { useDraft } from '@/hooks/use-draft'
import { PAGE_SIZES, usePagination } from '@/hooks/use-pagination'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { loadAll } from '@/lib/load-all'
import { maskChannelName } from '@/lib/mask'
import { formatUpstreamBalance } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { oneOf, text } from '@/lib/search-params'

const routeApi = getRouteApi('/admin/channels')
const CHANNEL_VIEW_KEY = 'okapi.channels.view'

// 每档同时适配 1、2、3 列，调整窗口不改变数据范围。
const CARD_PAGE_SIZES = [12, 24, 48, 96]

function readChannelViewMode(): ChannelViewMode {
  try {
    return localStorage.getItem(CHANNEL_VIEW_KEY) === 'cards' ? 'cards' : 'list'
  } catch {
    return 'list'
  }
}

/// 界面上显示的渠道名：渠道名就是订阅账号（邮箱，或等于某把 key 的账号标识）时遮住中间，其余原样。
export const shownChannelName = (c: ChannelRow) =>
  maskChannelName(c.name, c.keys.map((k) => k.account_label))

/// 列表接口的一页：`total` / `enabled` 都是过滤集内的计数（未筛选时即全站）。
export interface ChannelPage {
  data: ChannelRow[]
  total: number
  enabled: number
}

export type ReportState = 'hidden' | 'loading' | 'error' | 'partial' | 'ready'

export interface EnrichedChannelRow {
  channel: ChannelRow
  enabled: boolean
  pools: string[]
  orphan: boolean
  rowStat: ChannelStatRow | undefined
  rowUsage: ChannelUsageRow | undefined
  rowHealth: 'normal' | 'warning' | 'destructive' | 'disabled'
  egress: ChannelEgressBadge | undefined
}

export interface ChannelEgressBadge {
  label: string
  title: string
  mono: boolean
}

const mutationChannelId = ({ state }: Mutation) => (state.variables as ChannelRow).id

function useRowMutation<T>(action: 'test' | 'balance' | 'pin', options: UseMutationOptions<T, Error, ChannelRow>) {
  const client = useQueryClient()
  const filters = { mutationKey: [...qk.adminChannels, action], exact: true }
  const { mutate } = useMutation({ ...options, mutationKey: filters.mutationKey })
  const pending = useMutationState({ filters: { ...filters, status: 'pending' }, select: mutationChannelId })
  return {
    pending: new Set(pending),
    mutate: (channel: ChannelRow) => {
      // 同一轮事件里还没重渲染，直接查 mutation 缓存防止重复提交。
      if (!client.isMutating({ ...filters, predicate: m => mutationChannelId(m) === channel.id })) mutate(channel)
    },
  }
}

function channelResult(c: ChannelRow, action: 'test' | 'balance', tone: 'success' | 'error', description: string) {
  toast(shownChannelName(c), { action: `channel:${c.id}:${action}`, tone, description })
}

interface ProbeResponse {
  ok: boolean
  latency_ms?: number
  error_code?: string
  http_status?: number
  scope?: string
  upstream_body?: string
}

const probeOne = (id: number, model?: string) =>
  apiFetch<ProbeResponse>(`/admin/channels/${id}/test`, {
    method: 'POST',
    body: model === undefined ? {} : { model },
  })

/// 渠道页状态、查询与变更编排：把 URL 筛选、分页、多选作用域、抽屉状态与全部 CRUD/测活/余额变更
/// 从 `ChannelsPage` 视图渲染中剥离，保持页面主体为纯布局装配层。
export function useChannelsPage() {
  const { i18n, t } = useTranslation()
  const queryClient = useQueryClient()
  const [attentionOnly, setAttentionOnly] = useState(false)
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const [initialView] = useState<ChannelViewMode>(() => {
    if (search.limit && CARD_PAGE_SIZES.includes(search.limit)) return 'cards'
    if (search.limit && PAGE_SIZES.includes(search.limit)) return 'list'
    return readChannelViewMode()
  })
  const viewMode = search.view ?? initialView
  const pager = usePagination({ pageSizes: viewMode === 'cards' ? CARD_PAGE_SIZES : PAGE_SIZES })
  const setViewMode = (mode: ChannelViewMode) => {
    const sizes = mode === 'cards' ? CARD_PAGE_SIZES : PAGE_SIZES
    const limit = sizes[pager.pageSizes.indexOf(pager.limit)]
    const page = Math.floor(pager.offset / limit) + 1
    void navigate({
      search: (prev) => ({
        ...prev,
        view: mode,
        limit: limit === sizes[0] ? undefined : limit,
        page: page > 1 ? page : undefined,
      }),
      replace: true,
      resetScroll: false,
    })
    try {
      localStorage.setItem(CHANNEL_VIEW_KEY, mode)
    } catch {
      /* ignore storage failure */
    }
  }
  const editing = useWorkspaceEditor<{ channel: ChannelRow; focus?: ChannelEditFocus; opener: HTMLButtonElement | null }>()
  const [reentry, setReentry] = useState<{ key: number; opener: HTMLButtonElement | null; jump?: { focus: ChannelEditFocus } }>()
  const can = usePermission()
  const canBatch = can('channel.write')
  const canDiagnose = can('channel.read')
  const permissions = useMe().data?.permissions
  const canWrite = canBatch || permissions?.includes('channel.write.own') === true
  const activeTab = !canWrite ? 'list' : search.tab === 'create' ? 'create' : editing.visible ? 'edit' : 'list'
  const setActiveTab = (next: ChannelTab | 'edit') => {
    editing.setVisible(next === 'edit')
    if ((search.tab === 'create') === (next === 'create')) return
    void navigate({
      search: (prev) => ({ ...prev, tab: next === 'create' ? 'create' : undefined }),
      resetScroll: false,
    })
  }

  const [createSession, setCreateSession] = useState(0)
  const [createTemplate, setCreateTemplate] = useState<ChannelRow | undefined>(undefined)
  const query = search.q ?? ''
  const providerFilter = search.provider ?? ''
  const statusFilter = search.status ?? ''
  const issueFilter = search.issue
  if (issueFilter && attentionOnly) setAttentionOnly(false)
  const [draft, setDraft] = useDraft(query)
  const [createDirty, setCreateDirty] = useState(false)
  const [diagnosing, setDiagnosing] = useState(false)
  const [trying, setTrying] = useState<ChannelRow | null>(null)
  const [verifying, setVerifying] = useState<ChannelRow | null>(null)
  const [batchEgress, setBatchEgress] = useState(false)
  const [batchEdit, setBatchEdit] = useState(false)

  const proxies = useQuery(proxyOptions())
  const proxyGroups = useQuery(proxyGroupOptions())

  // 切换筛选条件时自动清空多选，防止对当前视图外不可见的渠道误执行批量操作；
  // 切换每页条数时保留已选（见 E2E 契约：页宽切换保留选择）。
  const pickScope = JSON.stringify([query, providerFilter, statusFilter, issueFilter, attentionOnly, canBatch])
  type Pick = { id: number; name: string; status: number }
  const [selection, setSelection] = useState({ scope: pickScope, entries: new Map<number, Pick>() })
  if (selection.scope !== pickScope) setSelection({ scope: pickScope, entries: new Map() })
  const clearSelection = () => setSelection({ scope: pickScope, entries: new Map() })
  const removePicked = (id: number) => setSelection(prev => {
    if (!prev.entries.has(id)) return prev
    const entries = new Map(prev.entries)
    entries.delete(id)
    return { ...prev, entries }
  })
  const picked = selection.entries

  const setFilters = (next: { q?: string; provider?: string; status?: string; clearIssue?: boolean }) => {
    setAttentionOnly(false)
    void navigate({
      search: (prev) => ({
        ...prev,
        ...('q' in next ? { q: text(next.q) } : {}),
        ...('provider' in next ? { provider: oneOf(next.provider, PROVIDERS) } : {}),
        ...('status' in next ? { status: oneOf(next.status, CHANNEL_STATUS_FILTERS) } : {}),
        issue: next.clearIssue || 'status' in next ? undefined : prev.issue,
        page: undefined,
      }),
    })
  }

  const statsAvailable = useStatsAvailable()
  const canReadStats = can('billing.read') && statsAvailable
  const health = useChannelHealth24h(canReadStats)
  const usage = useChannelUsage(canReadStats)
  const healthRows = canReadStats && health.isSuccess ? health.data.data : undefined
  const usageRows = canReadStats && usage.isSuccess ? usage.data.data : undefined
  const healthState: ReportState = !canReadStats ? 'hidden' : health.isError ? 'error' : !healthRows ? 'loading'
    : healthRows.length < (health.data?.total_items ?? 0) ? 'partial' : 'ready'
  const usageState: ReportState = !canReadStats ? 'hidden' : usage.isError ? 'error' : !usageRows ? 'loading'
    : usageRows.length >= 10_000 ? 'partial' : 'ready'
  const channels = useQuery<ChannelPage>({
    queryKey: qk.adminChannelsPage(query, providerFilter, statusFilter, pager, issueFilter),
    meta: { issue: issueFilter },
    queryFn: () => {
      const params = new URLSearchParams({
        limit: String(pager.limit),
        offset: String(pager.offset),
      })
      if (query !== '') params.set('q', query)
      if (providerFilter !== '') params.set('provider', providerFilter)
      if (statusFilter !== '') params.set('status', CHANNEL_STATUS_VALUE[statusFilter])
      if (issueFilter) params.set('issue', issueFilter)
      return apiFetch<ChannelPage>(`/admin/channels?${params}`)
    },
    placeholderData: (previous, last) => last?.meta?.issue === issueFilter ? previous : undefined,
  })

  const invalidate = () => void invalidateChannels(queryClient)
  const fail = (err: unknown) => toast.error(describeError(err))

  const [pendingStatusIds, setPendingStatusIds] = useState<ReadonlySet<number>>(() => new Set())
  const setStatus = useMutation({
    mutationFn: (arg: { id: number; status: number }) =>
      apiFetch(`/admin/channels/${arg.id}/status`, {
        method: 'POST',
        body: { status: arg.status },
      }),
    onMutate: ({ id }) => {
      setPendingStatusIds((prev) => {
        const next = new Set(prev)
        next.add(id)
        return next
      })
    },
    onSuccess: (_, { id }) => {
      removePicked(id)
      invalidate()
    },
    onSettled: (_, __, { id }) => {
      setPendingStatusIds((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    },
    onError: fail,
  })

  const setPinned = useRowMutation('pin', {
    mutationFn: (c: ChannelRow) => apiFetch<{ ok: boolean; pinned: boolean; pinned_at: string | null }>(
      `/admin/channels/${c.id}/pin`,
      { method: 'POST', body: { pinned: !c.pinned } },
    ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.adminChannels }),
    onError: fail,
  })

  const remove = useMutation({
    mutationFn: (id: number) => apiFetch(`/admin/channels/${id}`, { method: 'DELETE' }),
    onSuccess: (_, id) => {
      if (editing.editor?.item.channel.id === id) editing.finish()
      removePicked(id)
      toast.success(t('common:deleted'))
      invalidate()
    },
    onError: fail,
  })

  const duplicate = useMutation({
    mutationFn: (c: ChannelRow) =>
      apiFetch(`/admin/channels/${c.id}/duplicate`, {
        method: 'POST',
        body: { name: `${c.name}-copy` },
      }),
    onSuccess: () => {
      toast.success(t('admin:channelDuplicated'))
      invalidate()
    },
    onError: fail,
  })

  const test = useRowMutation('test', {
    mutationFn: (c: ChannelRow) => probeOne(c.id, c.models[0]),
    onSuccess: (r, c) => {
      let description: string
      if (r.ok) {
        const result = r.latency_ms == null ? t('admin:testOkNoLatency') : t('admin:testOk', { ms: r.latency_ms })
        description = [c.models[0], result].filter(Boolean).join(' · ')
      } else if (r.error_code === 'upstream_not_json') {
        description = t('admin:testNotJson')
      } else if (r.scope === 'model') {
        description = t('admin:testModelFail', {
          model: c.models[0] ?? '',
          code: r.error_code ?? String(r.http_status ?? ''),
          detail: (r.upstream_body ?? '').slice(0, 120),
        })
      } else {
        description = t('admin:testFail', { code: r.error_code ?? 'unknown' })
      }
      channelResult(c, 'test', r.ok ? 'success' : 'error', description)
      invalidate()
    },
    onError: (err, c) => channelResult(c, 'test', 'error', t('admin:testFail', { code: describeError(err) })),
  })

  const balance = useRowMutation('balance', {
    mutationFn: (c: ChannelRow) => apiFetch<ChannelBalance>(`/admin/channels/${c.id}/balance`),
    onSuccess: (r, c) => {
      channelResult(c, 'balance', 'success', t('admin:balanceResult', {
        amount: formatUpstreamBalance(r.balance_micro, r.currency, i18n.language),
        probe: r.probe,
      }))
      invalidate()
    },
    onError: (err, c) => channelResult(c, 'balance', 'error', `${t('admin:balanceQuery')} · ${describeError(err)}`),
  })

  const [probeCount, setProbeCount] = useState(0)
  const testAll = useMutation({
    mutationFn: async () => {
      const rows = await loadAll<ChannelPage['data'][number]>('/admin/channels?status=1', (c) => c.id)
      const ids = rows.filter(c => c.can_write !== false).map(c => c.id)
      setProbeCount(ids.length)
      let ok = 0
      let failed = 0
      const queue = [...ids]
      const worker = async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
          try {
            const r = await probeOne(id)
            if (r.ok) ok += 1
            else failed += 1
          } catch {
            failed += 1
          }
        }
      }
      await Promise.all([worker(), worker(), worker()])
      return { ok, failed, total: ids.length }
    },
    onSuccess: (r) => {
      if (!r.total) {
        toast.warning(t('admin:channelNoProbeTargets'))
        return
      }
      const msg = t('admin:testAllDone', r)
      if (r.failed > 0) toast.warning(msg)
      else toast.success(msg)
      invalidate()
    },
    onError: fail,
    onSettled: () => setProbeCount(0),
  })

  const batch = useMutation({
    mutationFn: (body: { action: 'enable' | 'disable' | 'delete' | 'clear_cooldown'; ids: number[] }) =>
      apiFetch<{ affected: number }>('/admin/channels/batch', { method: 'POST', body }),
    onSuccess: (r) => {
      toast.success(t('admin:batchDone', { n: r.affected }))
      clearSelection()
      invalidate()
    },
    onError: fail,
  })

  const rows = useMemo(() => channels.data?.data ?? [], [channels.data])
  const total = channels.data?.total ?? 0
  const enabledCount = channels.data?.enabled ?? 0
  // 行数据按查询结果记忆：查询结构共享让没变的渠道保持同一引用，列表行据此跳过重渲染
  // （筛选框每敲一个字、勾选一行、测活进度变化时，其余几十行都不用重算）。
  const enriched = useMemo<EnrichedChannelRow[]>(() => {
    // 与原先逐行 find 同义：同一渠道出现多次时取第一条
    const statById = new Map<number, ChannelStatRow>()
    for (const s of healthRows ?? []) if (!statById.has(s.channel_id)) statById.set(s.channel_id, s)
    const usageById = new Map<number, ChannelUsageRow>()
    for (const u of usageRows ?? []) if (!usageById.has(u.channel_id)) usageById.set(u.channel_id, u)
    const egressBadge = (c: ChannelRow): ChannelEgressBadge | undefined => {
      const egress = c.egress
      if (egress === undefined || egress.mode === 'inherit') return undefined
      const label =
        egress.mode === 'proxy'
          ? (proxies.data?.find((proxy) => proxy.id === egress.proxy_id)?.name ?? `#${egress.proxy_id}`)
          : egress.mode === 'group'
            ? (proxyGroups.data?.find((group) => group.code === egress.group_code)?.name ?? egress.group_code)
            : describeEgress(t, egress, proxies.data, proxyGroups.data)
      return {
        label,
        title: describeEgress(t, egress, proxies.data, proxyGroups.data),
        mono: egress.mode === 'proxy',
      }
    }
    return rows.map((c) => {
      const enabled = c.status === 1
      const pools = c.pools ?? []
      const orphan = enabled && pools.length === 0
      const rowStat = statById.get(c.id)
      const rowUsage = usageById.get(c.id)
      const rowHealth = c.status === 3 ? 'destructive' : channelRowHealth(c.keys, enabled, orphan, rowStat)
      return { channel: c, enabled, pools, orphan, rowStat, rowUsage, rowHealth, egress: egressBadge(c) }
    })
  }, [rows, healthRows, usageRows, proxies.data, proxyGroups.data, t])
  const issueCount = enriched.filter(
    (r) => r.rowHealth === 'warning' || r.rowHealth === 'destructive',
  ).length
  const focusingIssues = attentionOnly
  const visibleRows = useMemo(
    () => focusingIssues
      ? enriched.filter((r) => r.rowHealth === 'warning' || r.rowHealth === 'destructive')
      : enriched,
    [enriched, focusingIssues],
  )
  const canManage = (channel: ChannelRow) => canBatch && channel.can_write !== false
  if (selection.scope === pickScope && picked.size && !channels.isPlaceholderData) {
    let update: Map<number, Pick> | undefined
    for (const { channel, rowHealth } of enriched) {
      const saved = picked.get(channel.id)
      if (!saved) continue
      const outsideFilter = attentionOnly && (rowHealth === 'disabled' || (rowHealth === 'normal' && healthState === 'ready'))
      if (!canManage(channel) || outsideFilter) {
        update ??= new Map(picked)
        update.delete(channel.id)
      } else if (saved.status !== channel.status || saved.name !== shownChannelName(channel)) {
        update ??= new Map(picked)
        update.set(channel.id, { id: channel.id, name: shownChannelName(channel), status: channel.status })
      }
    }
    if (update) setSelection({ scope: pickScope, entries: update })
  }
  const pickableRows = visibleRows.filter(({ channel }) => canManage(channel))
  const showPickAll = canBatch && (visibleRows.length === 0 || pickableRows.length > 0)
  const allPicked = pickableRows.length > 0 && pickableRows.every((r) => picked.has(r.channel.id))
  const somePicked = pickableRows.some((r) => picked.has(r.channel.id))
  const filtered = query !== '' || providerFilter !== '' || statusFilter !== '' || issueFilter !== undefined
  const changePicks = (ids: number[], on: boolean) => {
    if (!canBatch || batch.isPending || (on && channels.isPlaceholderData)) return
    const entries = new Map(picked)
    const requested = new Set(ids)
    if (on) {
      for (const { channel } of pickableRows) {
        if (requested.has(channel.id)) entries.set(channel.id, { id: channel.id, name: shownChannelName(channel), status: channel.status })
      }
    } else {
      for (const id of ids) entries.delete(id)
    }
    setSelection({ scope: pickScope, entries })
  }
  const togglePick = (id: number) => changePicks([id], !picked.has(id))
  const togglePickAll = (on: boolean) => changePicks(pickableRows.map(r => r.channel.id), on)

  const openCreate = () => setActiveTab('create')
  const openCreateFromTemplate = (channel: ChannelRow) => {
    setCreateTemplate(channel)
    setCreateSession((n) => n + 1)
    setActiveTab('create')
  }
  const resetCreateWorkspace = () => {
    setCreateTemplate(undefined)
    setCreateSession((n) => n + 1)
  }
  const handleCreated = () => {
    toast.success(t('admin:channelCreatedNextHint'))
    invalidate()
    resetCreateWorkspace()
    setActiveTab('list')
  }
  const openEdit = (channel: ChannelRow, focus: ChannelEditFocus | undefined, opener: HTMLButtonElement | null) => {
    if (editing.editor?.item.channel.id === channel.id && (focus !== 'keys' || editing.dirty)) {
      setReentry({ key: editing.editor.key, opener, jump: focus ? { focus } : undefined })
      editing.setVisible(true)
      return
    }
    editing.start({ channel, focus, opener }, !!focus && focus !== 'conn')
  }
  const resumed = reentry?.key === editing.editor?.key ? reentry : undefined
  const current = editing.editor?.item.channel
  const editingChannel = current && (rows.find(c => c.id === current.id) ?? current)

  return {
    activeTab,
    setActiveTab,
    viewMode,
    setViewMode,
    attentionOnly,
    setAttentionOnly,
    focusingIssues,
    issueCount,
    query,
    providerFilter,
    statusFilter,
    issueFilter,
    draft,
    setDraft,
    filtered,
    setFilters,
    applySearch: () => setFilters({ q: draft }),
    clearFilters: () => {
      setDraft('')
      setFilters({ q: '', provider: '', status: '' })
    },
    pager,
    channels,
    health,
    healthState,
    usage,
    usageState,
    rows,
    total,
    enabledCount,
    visibleRows,
    picked,
    canBatch,
    canManage,
    canWrite,
    canDiagnose,
    clearSelection,
    showPickAll,
    allPicked,
    somePicked,
    togglePick,
    togglePickAll,
    editing,
    createDirty,
    setCreateDirty,
    editingChannel,
    editOpener: resumed ? resumed.opener : editing.editor?.item.opener ?? null,
    jump: resumed?.jump,
    openEdit,
    diagnosing,
    setDiagnosing,
    trying,
    setTrying,
    verifying,
    setVerifying,
    batchEgress,
    setBatchEgress,
    batchEdit,
    setBatchEdit,
    createSession,
    createTemplate,
    openCreate,
    openCreateFromTemplate,
    resetCreateWorkspace,
    handleCreated,
    invalidate,
    setStatus,
    pendingStatusIds,
    setPinned,
    remove,
    duplicate,
    test,
    balance,
    testAll,
    probeCount,
    batch,
  }
}
