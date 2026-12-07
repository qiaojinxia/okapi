import {
  AlertTriangle,
  ArrowLeft,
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
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useConfirm } from '@/components/ui/confirm'
import { PageHeader, Toolbar } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { SearchInput } from '@/components/ui/search-input'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { SelectionBar } from '@/components/ui/selection-bar'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { BatchChannelsDrawer } from '@/features/channels/BatchChannelsDrawer'
import { ChannelCreateWorkspace } from '@/features/channels/ChannelCreateWorkspace'
import { ChannelDrawer } from '@/features/channels/ChannelDrawer'
import { BatchEgressDrawer } from '@/features/channels/ChannelEgress'
import { ChannelGridCard, type ChannelGridCardProps } from '@/features/channels/ChannelGridCard'
import { ChannelListRow } from '@/features/channels/ChannelListRow'
import { ChannelTryDrawer } from '@/features/channels/ChannelTryDrawer'
import { ChannelVerifyDrawer } from '@/features/channels/ChannelVerifyDrawer'
import { RouteDiagnosisDrawer } from '@/features/channels/RouteDiagnosis'
import {
  shownChannelName,
  useChannelsPage,
  type ChannelViewMode,
  type EnrichedChannelRow,
} from '@/features/channels/useChannelsPage'
import { PROVIDERS, type ChannelTab } from '@/features/channels/types'
import { describeError } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/// 渠道列表页（纯视图装配层）：状态与变更编排见 `useChannelsPage`，列表行结构见 `ChannelListRow`。
export function ChannelsPage() {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const page = useChannelsPage()

  const buildRowProps = (item: EnrichedChannelRow): ChannelGridCardProps => {
    const { channel: c, enabled, orphan, rowStat, rowUsage, rowHealth } = item
    return {
      channel: c,
      enabled,
      orphan,
      selected: page.picked.has(c.id),
      rowHealth,
      rowStat,
      hourlyStart: page.health.data?.hourly_start,
      rowUsage,
      usageSettled: page.usage.data !== undefined,
      egress: page.egressBadge(c),
      testing: page.testingId === c.id,
      balancing: page.balancingId === c.id,
      pinning: page.pinningId === c.id,
      statusPending: page.setStatus.isPending,
      onTogglePick: () => page.togglePick(c.id),
      onToggleStatus: (on) => page.setStatus.mutate({ id: c.id, status: on ? 1 : 2 }),
      onTogglePin: () => page.setPinned.mutate({ id: c.id, pinned: !c.pinned }),
      onTest: () => page.test.mutate(c),
      onBalance: () => page.balance.mutate(c),
      onEdit: (focus) => page.openEdit(c, focus),
      onTry: () => page.setTrying(c),
      onVerify: () => page.setVerifying(c),
      onDuplicate: () => page.duplicate.mutate(c),
      onUseAsTemplate: () => page.openCreateFromTemplate(c),
      onDelete: () =>
        confirm({
          title: t('common:confirmDeleteTitle', { name: shownChannelName(c) }),
          description: t('common:confirmChannelDelete'),
          requireText: shownChannelName(c),
          onConfirm: () => page.remove.mutate(c.id),
        }),
    }
  }

  const listControlBar = (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-1 sm:px-5">
      <Checkbox
        checked={page.allPicked}
        indeterminate={page.somePicked && !page.allPicked}
        label={t('admin:batchPickAll')}
        className="shrink-0 text-muted-foreground [&_span.text-sm]:whitespace-nowrap [&_span.text-sm]:text-xs [&_span.text-sm]:font-medium [&_span.text-sm]:text-muted-foreground"
        onChange={page.togglePickAll}
      />
      <div className="flex flex-wrap items-center gap-2">
        {page.issueCount > 0 && (
          <button
            type="button"
            data-slot="channel-attention-filter"
            aria-pressed={page.focusingIssues}
            onClick={() => page.setAttentionOnly((v) => !v)}
            className={cn(
              'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium whitespace-nowrap tabular-nums ring-1 ring-inset outline-none transition-[color,background-color,border-color] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
              page.focusingIssues
                ? 'bg-warning-soft text-warning-ink ring-warning-soft-border'
                : 'bg-card text-muted-foreground ring-border/80 hover:border-warning-subtle-border hover:text-foreground',
            )}
          >
            <AlertTriangle aria-hidden className={cn('h-3 w-3', page.focusingIssues ? 'text-warning-ink' : 'text-warning')} />
            <span>{t('admin:channelAttentionOnly')}</span>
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
    <div className="list-page">
      <PageHeader
        title={t('admin:channelsTitle')}
        description={t('admin:channelsDesc')}
        meta={page.channels.data && t('admin:channelsSummary', { total: page.total, enabled: page.enabledCount })}
        action={
          page.activeTab === 'create' ? (
            <Button variant="outline" onClick={() => page.setActiveTab('list')}>
              <ArrowLeft aria-hidden className="h-4 w-4" />
              {t('admin:channelBackToList')}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                loading={page.testAll.isPending}
                disabled={page.enabledCount === 0 && !page.filtered}
                onClick={() => page.testAll.mutate()}
              >
                {page.testAll.isPending ? t('admin:testAllRunning') : t('admin:testAll')}
              </Button>
              <Button variant="outline" onClick={() => page.setDiagnosing(true)}>
                {t('admin:diagTitle')}
              </Button>
              <Button onClick={page.openCreate}>
                <Plus aria-hidden className="h-4 w-4" />
                {t('admin:createChannel')}
              </Button>
            </>
          )
        }
      />

      <Tabs
        id="channels-tabs"
        variant="underline"
        ariaLabel={t('admin:channelsTitle')}
        active={page.activeTab}
        onChange={(id) => page.setActiveTab(id as ChannelTab)}
        items={[
          {
            id: 'list',
            label: t('admin:channelTabList'),
            icon: Server,
            count: page.channels.data?.total,
            panelId: 'channels-panel-list',
          },
          {
            id: 'create',
            label: t('admin:channelTabCreate'),
            panelId: 'channels-panel-create',
          },
        ]}
      />

      <TabPanel
        id="channels-panel-create"
        labelledBy="channels-tabs-create"
        active={page.activeTab === 'create'}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-0.5 pb-6 [scrollbar-gutter:stable]"
      >
        <ChannelCreateWorkspace
          key={page.createSession}
          template={page.createTemplate}
          onClearTemplate={page.resetCreateWorkspace}
          onCancel={() => page.setActiveTab('list')}
          onCreated={page.handleCreated}
          onReset={page.resetCreateWorkspace}
        />
      </TabPanel>

      <TabPanel
        id="channels-panel-list"
        labelledBy="channels-tabs-list"
        active={page.activeTab === 'list'}
        className="list-page-section flex-1"
      >
        <Toolbar
          filters={
            <>
              <SearchInput
                id="ch-search"
                hideIcon
                className="w-full sm:w-85"
                aria-label={t('admin:channelSearchHint')}
                value={page.draft}
                placeholder={t('admin:channelSearchHint')}
                onChange={page.setDraft}
                onSubmit={page.applySearch}
                onClear={() => {
                  if (page.query !== '') page.setFilters({ q: '' })
                }}
              />
              <Segmented
                size="field"
                ariaLabel={t('common:status')}
                value={page.statusFilter}
                onChange={(status) => page.setFilters({ status })}
                options={[
                  { value: '', label: t('common:all') },
                  { value: 'enabled', label: t('admin:channelFilterEnabled') },
                  { value: 'disabled', label: t('admin:channelFilterDisabled') },
                ]}
              />
              <Select
                id="ch-provider"
                className="w-full sm:w-40"
                aria-label={t('admin:provider')}
                value={page.providerFilter}
                onChange={(provider) => page.setFilters({ provider })}
                placeholder={t('admin:channelAllProviders')}
                options={PROVIDERS.map((p) => ({ value: p, label: p }))}
              />
              {page.filtered && (
                <Button size="sm" variant="ghost" onClick={page.clearFilters}>
                  {t('common:clearFilters')}
                </Button>
              )}
            </>
          }
        />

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
              hint={t('admin:channelsEmptyHint')}
              action={
                <Button onClick={page.openCreate}>
                  <Plus className="h-4 w-4" />
                  {t('admin:createChannel')}
                </Button>
              }
            />
          )
        ) : (
          <div data-slot="table-frame" className="relative flex min-w-0 w-full flex-col">
            <div
              data-slot="table-viewport"
              className="min-h-0 min-w-0 w-full flex-1 overflow-y-auto overscroll-contain px-0.5 pb-1"
            >
              {page.viewMode === 'cards' ? (
                <div className="flex flex-col gap-2">
                  <div className="sticky top-0 z-10 bg-background">
                    {listControlBar}
                  </div>
                  <div
                    data-slot="channel-card-grid"
                    aria-label={t('admin:channelsTitle')}
                    className="grid grid-cols-1 gap-3 lg:grid-cols-2 2xl:grid-cols-3"
                  >
                    {page.visibleRows.map((item) => (
                      <ChannelGridCard key={item.channel.id} {...buildRowProps(item)} />
                    ))}
                  </div>
                </div>
              ) : (
                <table
                  aria-label={t('admin:channelsTitle')}
                  className="-mt-2 w-full border-separate border-spacing-x-0 border-spacing-y-2"
                >
                  <thead>
                    <tr>
                      <th className="sticky top-0 z-10 bg-background p-0 text-left font-normal">
                        {listControlBar}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.visibleRows.map((item) => (
                      <ChannelListRow key={item.channel.id} {...buildRowProps(item)} />
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        <Pagination {...page.pager} total={page.channels.data?.total} />
      </TabPanel>

      <SelectionBar
        count={page.activeTab === 'list' ? page.picked.size : 0}
        onClear={() => page.setPicked(new Set())}
      >
        <Button size="sm" variant="outline" loading={page.batch.isPending} onClick={() => page.batch.mutate('enable')}>
          <Power className="h-3.5 w-3.5" />
          {t('common:enabled')}
        </Button>
        <Button size="sm" variant="outline" loading={page.batch.isPending} onClick={() => page.batch.mutate('disable')}>
          <PowerOff className="h-3.5 w-3.5" />
          {t('common:disabled')}
        </Button>
        <Button size="sm" variant="outline" onClick={() => page.setBatchEdit(true)}>
          <SlidersHorizontal className="h-3.5 w-3.5" />
          {t('admin:channelBatchEdit')}
        </Button>
        <Button size="sm" variant="outline" onClick={() => page.setBatchEgress(true)}>
          <Globe className="h-3.5 w-3.5" />
          {t('admin:egressBatchAction')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          loading={page.batch.isPending}
          onClick={() => page.batch.mutate('clear_cooldown')}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {t('admin:channelBatchClearCooldown')}
        </Button>
        <Button
          size="sm"
          variant="destructive"
          onClick={() =>
            confirm({
              title: t('common:confirmDeleteTitle', { name: `${page.picked.size}` }),
              description: t('common:confirmBatchDelete', { n: page.picked.size }),
              onConfirm: () => page.batch.mutate('delete'),
            })
          }
        >
          <Trash2 className="h-3.5 w-3.5" />
          {t('common:delete')}
        </Button>
      </SelectionBar>

      {dialog}
      {page.drawer !== null && page.editingChannel !== undefined && (
        <ChannelDrawer
          key={`${page.drawer.channel.id}:${page.drawer.focus ?? 'default'}`}
          channel={page.editingChannel}
          focus={page.drawer.focus}
          onClose={() => page.setDrawer(null)}
          onDone={page.invalidate}
        />
      )}
      {page.trying !== null && <ChannelTryDrawer channel={page.trying} onClose={() => page.setTrying(null)} />}
      {page.verifying !== null && (
        <ChannelVerifyDrawer channel={page.verifying} onClose={() => page.setVerifying(null)} />
      )}
      {page.diagnosing && <RouteDiagnosisDrawer onClose={() => page.setDiagnosing(false)} />}
      {page.batchEdit && (
        <BatchChannelsDrawer
          ids={[...page.picked]}
          onClose={() => page.setBatchEdit(false)}
          onDone={() => {
            page.setPicked(new Set())
            page.invalidate()
          }}
        />
      )}
      {page.batchEgress && (
        <BatchEgressDrawer
          ids={[...page.picked]}
          onClose={() => page.setBatchEgress(false)}
          onDone={() => {
            page.setPicked(new Set())
            page.invalidate()
          }}
        />
      )}
    </div>
  )
}
