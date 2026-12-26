import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Route as RouteIcon,
  Globe,
  LayoutGrid,
  LayoutList,
  Plus,
  Power,
  PowerOff,
  RotateCcw,
  Server,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Drawer } from '@/components/ui/drawer'
import { WorkspaceDraft } from '@/components/ui/workspace-panel'
import { toast } from '@/components/ui/toast'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useConfirm } from '@/components/ui/confirm'
import { FilterChip } from '@/components/ui/filter-chip'
import { PageHeader, Toolbar } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { SearchInput } from '@/components/ui/search-input'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { SelectionBar } from '@/components/ui/selection-bar'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { ChannelGridCard } from '@/features/channels/ChannelGridCard'
import { ChannelListRow } from '@/features/channels/ChannelListRow'
import {
  shownChannelName,
  useChannelsPage,
  type EnrichedChannelRow,
  type ReportState,
} from '@/features/channels/useChannelsPage'
import { PROVIDERS, type ChannelRow, type ChannelTab, type ChannelViewMode } from '@/features/channels/types'
import type { ChannelEditFocus } from '@/features/channels/ChannelDrawer'
import { useMediaQuery } from '@/hooks/use-media-query'
import { describeError } from '@/lib/i18n'
import { cn } from '@/lib/utils'

// 重型编辑/新建/诊断/批改抽屉按需懒加载，显著压缩渠道列表首屏 JS 体积。
const BatchChannelsDrawer = lazy(() =>
  import('@/features/channels/BatchChannelsDrawer').then((mod) => ({ default: mod.BatchChannelsDrawer })),
)
const ChannelCreateWorkspace = lazy(() =>
  import('@/features/channels/ChannelCreateWorkspace').then((mod) => ({ default: mod.ChannelCreateWorkspace })),
)
const ChannelDrawer = lazy(() =>
  import('@/features/channels/ChannelDrawer').then((mod) => ({ default: mod.ChannelDrawer })),
)
const BatchEgressDrawer = lazy(() =>
  import('@/features/channels/ChannelEgress').then((mod) => ({ default: mod.BatchEgressDrawer })),
)
const ChannelTryDrawer = lazy(() =>
  import('@/features/channels/ChannelTryDrawer').then((mod) => ({ default: mod.ChannelTryDrawer })),
)
const ChannelVerifyDrawer = lazy(() =>
  import('@/features/channels/ChannelVerifyDrawer').then((mod) => ({ default: mod.ChannelVerifyDrawer })),
)
const RouteDiagnosisDrawer = lazy(() =>
  import('@/features/channels/RouteDiagnosis').then((mod) => ({ default: mod.RouteDiagnosisDrawer })),
)

/// 渠道列表页（纯视图装配层）：状态与变更编排见 `useChannelsPage`，列表行结构见 `ChannelListRow`。
export function ChannelsPage() {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const page = useChannelsPage()
  const compactLabels = useMediaQuery('(width < 30rem)')
  const compactProvider = useMediaQuery('(width < 380px)')
  const { editing, editingChannel } = page
  const { editor } = editing
  const fullEdit = editor !== null && !editor.quick
  const viewportRef = useRef<HTMLDivElement>(null)
  const clickedButton = useRef<HTMLButtonElement | null>(null)
  const pendingReturn = useRef<HTMLButtonElement | null | undefined>(undefined)
  const backToList = () => {
    pendingReturn.current = page.activeTab === 'edit' ? page.editOpener : null
    page.setActiveTab('list')
  }
  useLayoutEffect(() => {
    if (page.activeTab !== 'list' || pendingReturn.current === undefined) return
    const opener = pendingReturn.current
    pendingReturn.current = undefined
    for (const target of [opener, document.getElementById('channels-tabs-list'), document.getElementById('ch-search')]) {
      if (!target?.isConnected) continue
      target.focus({ preventScroll: true })
      if (document.activeElement !== target) continue
      const viewport = viewportRef.current
      if (viewport?.contains(target)) {
        const controls = viewport.querySelector('[data-slot=channel-list-controls]')
        const box = target.getBoundingClientRect()
        const bounds = viewport.getBoundingClientRect()
        const top = controls?.getBoundingClientRect().bottom ?? bounds.top
        if (box.top < Math.max(0, top) || box.bottom > Math.min(bounds.bottom, window.innerHeight)) {
          target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
        }
      }
      break
    }
  }, [page.activeTab])

  const [reviewing, setReviewing] = useState(false)
  const [createMounted, setCreateMounted] = useState(
    () => page.activeTab === 'create' || page.createDirty || Boolean(page.createTemplate),
  )
  const shouldMountCreate = createMounted || page.activeTab === 'create' || page.createDirty || Boolean(page.createTemplate)
  useEffect(() => {
    if (!createMounted && shouldMountCreate) setCreateMounted(true)
  }, [createMounted, shouldMountCreate])
  const selectionCount = page.activeTab === 'list' && page.canBatch ? page.picked.size : 0
  const selection = [...page.picked.values()]
  const ids = selection.map(c => c.id)
  const shownIds = new Set(page.visibleRows.map(({ channel }) => channel.id))
  const showSelectionBar = selectionCount > 0
  if (reviewing && !showSelectionBar) setReviewing(false)
  const showWorkspace = page.activeTab !== 'list'
  const testLabel = t(page.testAll.isPending ? 'admin:testAllRunning' : 'admin:testAll')
  const probeHint = t(page.filtered || page.attentionOnly ? 'admin:channelProbeAllFiltered' : 'admin:channelProbeAll')
  const hiddenPicked = showSelectionBar
    ? selectionCount - page.visibleRows.filter(({ channel }) => page.picked.has(channel.id)).length
    : 0

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    viewport.scrollTop = 0
    if (window.matchMedia('(width < 48rem)').matches && viewport.getBoundingClientRect().top < 0) {
      viewport.scrollIntoView({ block: 'start', behavior: 'instant' })
    }
  }, [page.pager.offset, page.pager.limit, page.query, page.providerFilter, page.statusFilter, page.issueFilter, page.focusingIssues])

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!showSelectionBar || !viewport) return
    const checkbox = viewport.querySelector('[data-slot="channel-card"] input[type="checkbox"]:focus:checked')
    if (!checkbox) return
    // 批选栏首次占位会缩短视口，给焦点框和偏移各留 2px。
    const overflow = checkbox.getBoundingClientRect().bottom + 4 - viewport.getBoundingClientRect().bottom
    if (overflow > 0) viewport.scrollTop += Math.ceil(overflow)
  }, [showSelectionBar])

  // 行操作收成一个引用稳定的对象，内部总是读最新的 page / confirm：
  // 每次渲染给每行新建十几个回调会让行组件的 memo 形同虚设，敲一个字几十行全部重渲染。
  const replaceCreate = (action: () => void) => {
    if (!page.createDirty) return action()
    confirm({ title: t('common:unsavedLeaveTitle'), description: t('common:unsavedLeaveDesc'),
      confirmLabel: t('common:discardChanges'), onConfirm: action })
  }
  const latest = useRef({ page, confirm, t, replaceCreate })
  useLayoutEffect(() => {
    latest.current = { page, confirm, t, replaceCreate }
  })
  const listReady = page.channels.isSuccess && !page.channels.isPlaceholderData
  const batchLocked = !listReady || page.batch.isPending
  const runBatch = (action: 'enable' | 'disable' | 'delete' | 'clear_cooldown') => {
    const current = latest.current.page
    if (!current.canBatch || current.picked !== page.picked || current.activeTab !== 'list' || !current.channels.isSuccess || current.channels.isPlaceholderData) {
      toast.warning(t('admin:channelPickChanged'))
      return
    }
    if (!current.batch.isPending) current.batch.mutate({ action, ids })
  }
  const pickedList = <>
    {hiddenPicked > 0 && <p>{t('admin:channelBulkRange', { n: hiddenPicked })}</p>}
    <ul className="mt-2 space-y-1 text-foreground">
      {selection.map(c => <li key={c.id}>#{c.id} · {c.name}{!shownIds.has(c.id) && <span className="ms-2 text-warning-ink">{t('admin:channelOutside')}</span>}</li>)}
    </ul>
  </>
  const actions = useMemo<ChannelRowActions>(() => {
    const target = (c: ChannelRow) => {
      const current = latest.current.page
      if (!current.canWrite || current.activeTab !== 'list' || !current.channels.isSuccess || current.channels.isPlaceholderData) return
      return current.visibleRows.some(row => row.channel.id === c.id && row.channel.can_write !== false) ? current : undefined
    }
    return {
      togglePick: (c) => latest.current.page.togglePick(c.id),
      toggleStatus: (c, on) => target(c)?.setStatus.mutate({ id: c.id, status: on ? 1 : 2 }),
      togglePin: (c) => target(c)?.setPinned.mutate(c),
      test: (c) => target(c)?.test.mutate(c),
      balance: (c) => target(c)?.balance.mutate(c),
      edit: (c, focus) => {
        const current = target(c)
        if (!current || (focus === 'pools' && !current.canManage(c))) return
        const active = document.activeElement
        current.openEdit(c, focus, clickedButton.current ?? (active instanceof HTMLButtonElement ? active : null))
      },
      tryOut: (c) => target(c)?.setTrying(c),
      verify: (c) => target(c)?.setVerifying(c),
      duplicate: (c) => target(c)?.duplicate.mutate(c),
      useAsTemplate: (c) => latest.current.replaceCreate(() => target(c)?.openCreateFromTemplate(c)),
      remove: (c) => {
        const current = target(c)
        if (!current) return
        const { confirm: ask, t: tr } = latest.current
        if (current.editing.dirty && current.editingChannel?.id === c.id) {
          toast.warning(tr('admin:workspaceResolveBeforeDelete'))
          current.editing.setVisible(true)
          return
        }
        ask({
          title: tr('common:confirmDeleteTitle', { name: shownChannelName(c) }),
          description: tr('common:confirmChannelDelete'),
          requireText: shownChannelName(c),
          onConfirm: () => {
            const ready = target(c)
            if (ready) ready.remove.mutate(c.id)
            else toast.warning(tr('admin:channelPickChanged'))
          },
        })
      },
    }
  }, [])
  const rowState = (item: EnrichedChannelRow) => ({
    item,
    readOnly: !page.canWrite || item.channel.can_write === false,
    stale: !listReady,
    selected: page.picked.has(item.channel.id),
    canManage: page.canManage(item.channel),
    pickDisabled: batchLocked,
    healthState: page.healthState,
    usageState: page.usageState,
    testing: page.test.pending.has(item.channel.id),
    balancing: page.balance.pending.has(item.channel.id),
    pinning: page.setPinned.pending.has(item.channel.id),
    statusPending: page.pendingStatusIds.has(item.channel.id),
    actions,
  })

  const listControlBar = (
    <div
      role="group"
      aria-label={t('admin:channelTabList')}
      data-slot="channel-list-controls"
      className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 bg-background p-1 sm:px-4"
    >
      {page.showPickAll && <Checkbox
        checked={page.allPicked}
        disabled={batchLocked || page.visibleRows.length === 0}
        indeterminate={page.somePicked && !page.allPicked}
        label={t(compactLabels ? 'admin:channelPickAllShort' : 'admin:batchPickAll')}
        srLabel={t('admin:batchPickAll')}
        className="shrink-0 text-muted-foreground max-md:min-h-11 max-[380px]:gap-1.5 [&_span.text-sm]:whitespace-nowrap [&_span.text-sm]:text-xs [&_span.text-sm]:font-medium [&_span.text-sm]:text-muted-foreground"
        onChange={page.togglePickAll}
      />}
      <div className="ms-auto flex min-w-0 max-w-full flex-wrap items-center gap-1.5 sm:gap-2">
        {!page.issueFilter && (page.issueCount > 0 || page.attentionOnly) && (
          <button
            type="button"
            data-slot="channel-attention-filter"
            disabled={!listReady}
            aria-label={`${t('admin:channelAttentionOnly')} ${page.issueCount}`}
            aria-pressed={page.focusingIssues}
            onClick={() => page.setAttentionOnly((v) => !v)}
            className={cn(
              'inline-flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs font-medium whitespace-nowrap tabular-nums ring-1 ring-inset outline-none transition-[color,background-color,border-color] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:h-8',
              page.focusingIssues
                ? 'bg-warning-soft text-warning-ink ring-warning-soft-border'
                : 'bg-card text-muted-foreground ring-border/80 hover:ring-warning-subtle-border hover:text-foreground',
            )}
          >
            <AlertTriangle aria-hidden className="size-3.5 text-warning-ink max-[380px]:hidden" strokeWidth={2.3} />
            <span>{t(compactLabels ? 'admin:channelAttentionShort' : 'admin:channelAttentionOnly')}</span>
            <span
              className={cn(
                'rounded-full px-1.5 text-[10.5px] font-semibold',
                page.focusingIssues ? 'bg-warning-soft text-warning-ink ring-1 ring-inset ring-warning-soft-border' : 'bg-muted text-foreground/80',
              )}
            >
              {page.issueCount}
            </span>
          </button>
        )}
        <div className="max-w-full shrink-0">
          <Segmented<ChannelViewMode>
            size="sm"
            ariaLabel={t('admin:channelViewMode')}
            dataSlot="channel-view-toggle"
            className="max-sm:[&_button]:px-1.5 max-[380px]:[&_button]:size-11 max-[380px]:[&_[data-slot=choice-text]]:sr-only max-[380px]:[&_svg]:size-[18px]"
            value={page.viewMode}
            onChange={page.setViewMode}
            options={[
              { value: 'list', label: t('admin:channelViewList'), icon: LayoutList },
              { value: 'cards', label: t('admin:channelViewCards'), icon: LayoutGrid },
            ]}
          />
        </div>
      </div>
    </div>
  )

  return (
    <div className={cn('list-page', showWorkspace ? 'max-md:h-[calc(100dvh-6rem)]!' : '[--page-gap:0.75rem]')}>
      <PageHeader
        className={showWorkspace ? undefined : 'max-sm:gap-y-2 max-sm:[&_[data-slot=page-header-actions]]:w-full'}
        title={t('admin:channelsTitle')}
        meta={!showWorkspace && page.channels.data && (page.channels.isPlaceholderData
          ? <span role="status">{page.query ? t('admin:channelFinding', { query: page.query }) : t('admin:channelUpdating')}</span>
          : t('admin:channelsSummary', { total: page.total, enabled: page.enabledCount }))}
        description={showWorkspace ? undefined : !page.canWrite ? t('admin:channelReadOnly')
          : page.probeCount ? t('admin:channelProbeCount', { n: page.probeCount })
            : page.filtered || page.attentionOnly ? probeHint : undefined}
        action={
          showWorkspace ? (
            <Button variant="outline" onClick={backToList}>
              <ArrowLeft aria-hidden className="h-4 w-4" />
              {t('admin:channelBackToList')}
            </Button>
          ) : (
            <div className="flex max-w-full flex-wrap items-center gap-2 max-sm:grow max-sm:[&_button]:h-11 max-sm:[&_button]:flex-1 max-sm:[&_button]:text-[13px] max-lg:[&_button]:gap-1 max-lg:[&_button]:px-2">
              {page.canWrite && <Button
                variant="outline"
                title={probeHint}
                aria-label={testLabel}
                aria-description={probeHint}
                loading={page.testAll.isPending}
                disabled={page.channels.isPlaceholderData || (page.enabledCount === 0 && !page.filtered)}
                onClick={() => page.testAll.mutate()}
              >
                <Activity aria-hidden className="size-4" />
                {compactLabels ? t('admin:channelTestShort') : testLabel}
              </Button>}
              {page.canDiagnose && <Button variant="outline" aria-label={t('admin:diagTitle')} onClick={() => page.setDiagnosing(true)}>
                <RouteIcon aria-hidden className="size-4" />
                {t(compactLabels && page.canWrite ? 'admin:channelDiagShort' : 'admin:diagTitle')}
              </Button>}
              {page.canWrite && <Button onClick={page.openCreate} aria-label={t('admin:createChannel')}>
                <Plus aria-hidden className="size-4" strokeWidth={2.5} />
                {t(compactLabels ? 'admin:channelCreateShort' : 'admin:createChannel')}
              </Button>}
            </div>
          )
        }
      />

      <Tabs
        id="channels-tabs"
        variant="underline"
        className={cn(
          !showWorkspace && !fullEdit && !page.createDirty && !page.createTemplate && 'max-md:hidden',
          fullEdit && 'max-sm:[&_[role=tab]]:px-1.5 max-sm:[&_[role=tab]]:text-[13px] max-sm:[&_[role=tab]_svg]:hidden max-sm:[&_#channels-tabs-edit]:min-w-0 max-sm:[&_#channels-tabs-edit]:shrink max-sm:[&_#channels-tabs-edit>span]:min-w-0 max-sm:[&_#channels-tabs-edit_.truncate]:max-w-full',
        )}
        ariaLabel={t('admin:channelsTitle')}
        active={page.activeTab}
        onChange={(id) => page.setActiveTab(id as ChannelTab | 'edit')}
        items={[
          {
            id: 'list',
            label: t('admin:channelTabList'),
            icon: Server,
            count: page.channels.data?.total,
            panelId: 'channels-panel-list',
          },
          ...(page.canWrite ? [{
            id: 'create',
            label: t('admin:channelTabCreate'),
            shortLabel: fullEdit && compactLabels ? t('admin:channelCreateShort') : undefined,
            icon: Plus,
            panelId: 'channels-panel-create',
            dirty: page.createDirty,
          }] : []),
          ...(page.canWrite && fullEdit && editingChannel ? [{ id: 'edit', panelId: 'channels-panel-edit', dirty: editing.dirty,
            shortLabel: compactLabels ? shownChannelName(editingChannel) : undefined,
            label: t('admin:editChannel', { name: shownChannelName(editingChannel) }) }] : []),
        ]}
      />
      {editing.dialog}
      <WorkspaceLeaveGuard dirty={editing.dirty || page.createDirty} />
      <TabPanel
        id="channels-panel-create"
        labelledBy="channels-tabs-create"
        active={page.activeTab === 'create'}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-xl [scrollbar-gutter:stable]"
      >
        {page.canWrite && shouldMountCreate && <WorkspaceDraft active={page.activeTab === 'create'}>
          <Suspense fallback={<LoadingState />}>
            <ChannelCreateWorkspace
              key={page.createSession}
              template={page.createTemplate}
              onDirtyChange={page.setCreateDirty}
              onClearTemplate={() => replaceCreate(page.resetCreateWorkspace)}
              onCancel={() => page.setActiveTab('list')}
              onCreated={page.handleCreated}
              onReset={() => replaceCreate(page.resetCreateWorkspace)}
            />
          </Suspense>
        </WorkspaceDraft>}
      </TabPanel>

      <TabPanel
        id="channels-panel-list"
        labelledBy="channels-tabs-list"
        active={page.activeTab === 'list'}
        // 批选栏退场前仍占位，等列表恢复为末项后再还原表格最小高度。
        className="list-page-section flex-1 md:not-last:[--table-min-height:8rem] md:not-last:overflow-y-auto"
      >
        <Toolbar
          filtersClassName="gap-2"
          filters={
            <>
              <div className="flex w-full min-w-0 items-center gap-2 sm:w-85 md:max-lg:w-78">
                <SearchInput
                  id="ch-search"
                  className="flex-1"
                  inputClassName="h-11 placeholder-shown:pr-2 md:h-9"
                  aria-label={t('admin:channelSearchHint')}
                  value={page.draft}
                  appliedValue={page.query}
                  placeholder={t('admin:channelSearchHint')}
                  onChange={page.setDraft}
                  onSubmit={page.applySearch}
                  onClear={() => {
                    if (page.query !== '') page.setFilters({ q: '' })
                  }}
                />
                <Button variant="outline" className="min-h-11 shrink-0 px-3 text-primary-ink md:min-h-9" disabled={page.draft.trim() === page.query} onClick={page.applySearch}>
                  {t('common:search')}
                </Button>
              </div>
              <Segmented
                size="field"
                ariaLabel={t('common:status')}
                className="max-md:[&_button]:min-w-11 max-[380px]:[&_button]:px-1 md:max-lg:[&_button]:px-2"
                value={page.statusFilter || page.issueFilter || ''}
                onChange={(status) => page.setFilters({ status })}
                options={[
                  { value: '', label: t('common:all') },
                  { value: 'enabled', label: t('admin:channelFilterEnabled') },
                  { value: 'disabled', label: t('admin:channelFilterDisabled') },
                ]}
              />
              <Select
                id="ch-provider"
                className="min-w-0 flex-1 basis-28 max-[380px]:basis-22 sm:max-w-40 max-md:[&>select]:h-11 max-sm:[&>select]:pl-2 max-sm:[&>select]:pr-6 max-sm:[&>svg]:right-1.5 max-sm:[&>select]:text-ellipsis"
                aria-label={t('admin:provider')}
                value={page.providerFilter}
                onChange={(provider) => page.setFilters({ provider })}
                placeholder={t(compactProvider && !page.providerFilter ? 'admin:provider' : 'admin:channelAllProviders')}
                options={PROVIDERS.map((p) => ({ value: p, label: p }))}
              />
              {page.issueFilter && (
                <FilterChip
                  label={t('common:status')}
                  value={t(page.issueFilter === 'no_key' ? 'admin:channelNoKeyFilter' : 'admin:channelAutoDisabledFilter')}
                  removeLabel={t('admin:channelIssueClear')}
                  onRemove={() => page.setFilters({ clearIssue: true })}
                  className="h-9 max-md:h-11 max-md:[&_button]:size-10"
                />
              )}
              {page.filtered && (
                <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={page.clearFilters}>
                  {t('common:clearFilters')}
                </Button>
              )}
            </>
          }
        />

        {page.channels.isSuccess && page.rows.length > 0 && (page.healthState === 'error' || page.usageState === 'error') && (
          <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-warning-ink">
            {(['health', 'usage'] as const).map(key => page[`${key}State`] === 'error' && (
              <span key={key}>{t('admin:channelStatsError', { period: t(key === 'health' ? 'admin:channelStatus24h' : 'admin:channelColUsage30') })}</span>
            ))}
            <Button size="sm" variant="outline" loading={page.health.isFetching || page.usage.isFetching} onClick={() => {
              if (page.healthState === 'error') void page.health.refetch()
              if (page.usageState === 'error') void page.usage.refetch()
            }}>{t('admin:channelStatsRetry')}</Button>
          </div>
        )}
        {page.channels.isError ? (
          <ErrorState
            message={describeError(page.channels.error)}
            onRetry={() => void page.channels.refetch()}
          />
        ) : page.channels.isPending ? (
          <TableSkeleton rows={6} cols={4} />
        ) : page.rows.length === 0 ? (
          page.filtered ? (
            <EmptyState
              title={t('common:noResults')}
              hint={t('common:noResultsHint')}
              action={
                <Button variant="outline" onClick={page.clearFilters}>
                  {t('common:clearFilters')}
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={Server}
              hint={page.canWrite ? t('admin:channelsEmptyHint') : undefined}
              action={page.canWrite && (
                <Button variant="outline" onClick={page.openCreate}>
                  <Plus className="h-4 w-4" />
                  {t('admin:createChannel')}
                </Button>
              )}
            />
          )
        ) : (
          <div data-slot="table-frame" className="relative flex w-full min-w-0 flex-col">
            {page.channels.isPlaceholderData && (
              <div role="status" className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden rounded-full bg-primary-soft">
                <span className="sr-only">{t('common:loading')}</span>
                <div className="h-full bg-primary motion-safe:animate-pulse" />
              </div>
            )}
            <div
              ref={viewportRef}
              data-slot="table-viewport"
              onClickCapture={({ target, currentTarget }) => {
                clickedButton.current = target instanceof Element && currentTarget.contains(target)
                  ? target.closest('button') ?? target.closest('[data-slot="channel-quota"]')?.querySelector('button') ?? null
                  : null
              }}
              aria-busy={page.channels.isPlaceholderData || undefined}
              className="min-h-0 min-w-0 w-full flex-1 overflow-y-auto overscroll-contain px-0.5 pb-1"
            >
              {listControlBar}
              {page.attentionOnly && page.visibleRows.length === 0 ? (
                <EmptyState title={t('admin:channelNoIssuesHere')} action={<div className="flex flex-wrap justify-center gap-2">
                  <Button variant="outline" onClick={() => page.setAttentionOnly(false)}>{t('admin:channelResetIssues')}</Button>
                  {page.pager.offset + page.pager.limit < page.total && <Button onClick={() => page.pager.onOffset(page.pager.offset + page.pager.limit)}>{t('common:nextPage')}</Button>}
                </div>} />
              ) : page.viewMode === 'cards' ? (
                <div className="@container/cards pt-2">
                  <div
                    data-slot="channel-card-grid"
                    aria-label={t('admin:channelsTitle')}
                    className="grid grid-cols-1 gap-3 motion-safe:animate-panel-enter @min-[45rem]/cards:grid-cols-2 @min-[67.5rem]/cards:grid-cols-3"
                  >
                    {page.visibleRows.map((item) => (
                      <ChannelRowView key={item.channel.id} view="cards" {...rowState(item)} />
                    ))}
                  </div>
                </div>
              ) : (
                <table
                  aria-label={t('admin:channelsTitle')}
                  className="w-full table-fixed border-separate border-spacing-x-0 border-spacing-y-2"
                >
                  <tbody className="motion-safe:animate-panel-enter">
                    {page.visibleRows.map((item) => (
                      <ChannelRowView key={item.channel.id} view="list" {...rowState(item)} />
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        <Pagination {...page.pager} total={page.channels.data?.total} />
      </TabPanel>

      <SelectionBar count={selectionCount} onClear={page.clearSelection} onReview={() => setReviewing(true)}>
        {hiddenPicked > 0 && listReady && (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-warning-ink" role="status">
            <AlertTriangle aria-hidden className="size-3.5" />{t('admin:channelPickedElsewhere', { n: hiddenPicked })}
          </span>
        )}
        <Button size="sm" variant="outline" loading={page.batch.isPending} disabled={batchLocked} onClick={() => runBatch('enable')}>
          <Power className="h-3.5 w-3.5" />
          {t('common:enable')}
        </Button>
        <Button size="sm" variant="outline" loading={page.batch.isPending} disabled={batchLocked} onClick={() => {
          const disable = () => runBatch('disable')
          if (hiddenPicked === 0) return disable()
          confirm({
            title: t('admin:channelBulkPause', { n: ids.length }),
            description: pickedList,
            confirmLabel: t('common:disable'), onConfirm: disable,
          })
        }}>
          <PowerOff className="h-3.5 w-3.5" />
          {t('common:disable')}
        </Button>
        <Button size="sm" variant="outline" disabled={batchLocked} onClick={() => page.setBatchEdit(true)}>
          <SlidersHorizontal className="h-3.5 w-3.5" />
          {t('admin:channelBatchEdit')}
        </Button>
        <Button size="sm" variant="outline" disabled={batchLocked} onClick={() => page.setBatchEgress(true)}>
          <Globe className="h-3.5 w-3.5" />
          {t('admin:egressBatchAction')}
        </Button>
        <Button size="sm" variant="outline" loading={page.batch.isPending} disabled={batchLocked} onClick={() => runBatch('clear_cooldown')}>
          <RotateCcw className="h-3.5 w-3.5" />
          {t('admin:channelBatchClearCooldown')}
        </Button>
        <Button
          size="sm"
          variant="destructive"
          disabled={batchLocked}
          onClick={() => {
            if (editing.dirty && editingChannel && page.picked.has(editingChannel.id)) {
              toast.warning(t('admin:workspaceResolveBeforeDelete'))
              editing.setVisible(true)
              return
            }
            confirm({
              title: t('admin:channelBulkDelete', { n: ids.length }),
              description: <div className="space-y-2">
                <p>{t('common:confirmBatchDelete', { n: ids.length })}</p>
                {pickedList}
              </div>,
              onConfirm: () => runBatch('delete'),
            })
          }}
        >
          <Trash2 className="h-3.5 w-3.5" />
          {t('common:delete')}
        </Button>
      </SelectionBar>

      {reviewing && showSelectionBar && <Drawer onClose={() => setReviewing(false)} title={t('admin:channelReview')}
        description={t('common:selectedCount', { n: selectionCount })}>
        <ul className="divide-y divide-border">
          {selection.map(c => <li key={c.id} className="flex min-w-0 items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <strong className="text-sm font-medium [overflow-wrap:anywhere]">{c.name}</strong>
              <div className="text-xs text-muted-foreground">#{c.id} · {t(c.status === 1 ? 'common:enabled' : 'common:disabled')}
                {!shownIds.has(c.id) && <span className="ms-2 text-warning-ink">{t('admin:channelOutside')}</span>}
              </div>
            </div>
            <Button variant="outline" size="sm" className="max-md:min-h-11" aria-label={t('admin:channelRemovePick', { name: `${c.name} #${c.id}` })}
              onClick={() => { page.togglePick(c.id); if (selectionCount === 1) setReviewing(false) }}>{t('common:clearSelection')}</Button>
          </li>)}
        </ul>
      </Drawer>}
      {dialog}
      <Suspense fallback={null}>
        {page.canWrite && editor && editingChannel && editingChannel.can_write !== false && (
          <ChannelDrawer
            key={editor.key}
            channel={editingChannel}
            focus={editor.item.focus}
            jump={page.jump}
            quick={editor.quick}
            active={page.activeTab === 'edit'}
            onExpand={editing.expand}
            onDirtyChange={editing.setDirty}
            onClose={editing.finish}
            onCancel={() => editing.discard(editing.finish)}
            onDone={page.invalidate}
          />
        )}
        {page.canWrite && page.trying !== null && <ChannelTryDrawer channel={page.trying} onClose={() => page.setTrying(null)} />}
        {page.canWrite && page.verifying !== null && (
          <ChannelVerifyDrawer channel={page.verifying} onClose={() => page.setVerifying(null)} />
        )}
        {page.canDiagnose && page.diagnosing && <RouteDiagnosisDrawer onClose={() => page.setDiagnosing(false)} />}
        {page.canBatch && page.batchEdit && (
          <BatchChannelsDrawer
            ids={ids}
            onClose={() => page.setBatchEdit(false)}
            onDone={() => {
              page.clearSelection()
              page.invalidate()
            }}
          />
        )}
        {page.canBatch && page.batchEgress && (
          <BatchEgressDrawer
            ids={ids}
            onClose={() => page.setBatchEgress(false)}
            onDone={() => {
              page.clearSelection()
              page.invalidate()
            }}
          />
        )}
      </Suspense>
    </div>
  )
}

interface ChannelRowActions {
  togglePick: (c: ChannelRow) => void
  toggleStatus: (c: ChannelRow, on: boolean) => void
  togglePin: (c: ChannelRow) => void
  test: (c: ChannelRow) => void
  balance: (c: ChannelRow) => void
  edit: (c: ChannelRow, focus?: ChannelEditFocus) => void
  tryOut: (c: ChannelRow) => void
  verify: (c: ChannelRow) => void
  duplicate: (c: ChannelRow) => void
  useAsTemplate: (c: ChannelRow) => void
  remove: (c: ChannelRow) => void
}

interface ChannelRowViewProps {
  view: ChannelViewMode
  item: EnrichedChannelRow
  selected: boolean
  canManage: boolean
  pickDisabled: boolean
  readOnly: boolean
  stale: boolean
  healthState: ReportState
  usageState: ReportState
  testing: boolean
  balancing: boolean
  pinning: boolean
  statusPending: boolean
  actions: ChannelRowActions
}

/// 一行渠道（列表行或卡片）：入参都是原始值或引用稳定的对象，没变就整行跳过渲染。
const ChannelRowView = memo(function ChannelRowView({ view, item, selected, canManage, pickDisabled, readOnly, stale, healthState, usageState, testing, balancing, pinning, statusPending, actions }: ChannelRowViewProps) {
  const c = item.channel
  const props = {
    channel: c,
    enabled: item.enabled,
    orphan: item.orphan,
    selected,
    canManage,
    pickDisabled,
    readOnly,
    stale,
    rowHealth: item.rowHealth,
    rowStat: item.rowStat,
    rowUsage: item.rowUsage,
    healthState,
    usageState,
    egress: item.egress,
    testing,
    balancing,
    pinning,
    statusPending,
    onTogglePick: () => actions.togglePick(c),
    onToggleStatus: (on: boolean) => actions.toggleStatus(c, on),
    onTogglePin: () => actions.togglePin(c),
    onTest: () => actions.test(c),
    onBalance: () => actions.balance(c),
    onEdit: (focus?: ChannelEditFocus) => actions.edit(c, focus),
    onTry: () => actions.tryOut(c),
    onVerify: () => actions.verify(c),
    onDuplicate: () => actions.duplicate(c),
    onUseAsTemplate: () => actions.useAsTemplate(c),
    onDelete: () => actions.remove(c),
  }
  return view === 'cards' ? <ChannelGridCard {...props} /> : <ChannelListRow {...props} />
})
