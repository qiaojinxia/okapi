import { AlertTriangle, ArrowLeft, Coins, Ellipsis, Info, Pencil, Plus, Rocket, SlidersHorizontal, Trash2, Upload } from 'lucide-react'
import { Menu, MenuItem, MenuLabel } from '@/components/ui/menu'
import { maskChannelName } from '@/lib/mask'
import { Tabs, TabPanel } from '@/components/ui/tabs'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, memo, Suspense, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ModelListRow } from '@/features/models/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Drawer } from '@/components/ui/drawer'
import { ListState } from '@/components/ui/list-state'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { ActionGroup, IconButton } from '@/components/ui/icon-button'
import { modelVendor } from '@/features/public-pricing/catalog-data'
import { VendorIcon } from '@/components/vendor-icon'

const ImportDrawer = lazy(() =>
  import('@/features/models/ImportDrawer').then((mod) => ({ default: mod.ImportDrawer })),
)
const ModelDrawer = lazy(() =>
  import('@/features/models/ModelDrawer').then((mod) => ({ default: mod.ModelDrawer })),
)
import { PageHeader, Toolbar, ToolbarSearch } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { ModelSearchInput } from '@/features/models/model-input'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { Link, getRouteApi } from '@tanstack/react-router'
import type { ChannelRow } from '@/features/channels/types'
import { useDraft } from '@/hooks/use-draft'
import { pagedPath, usePagedQuery, withFilters } from '@/hooks/use-paged-query'
import { ApiError, apiFetch } from '@/lib/api'
import { loadAll } from '@/lib/load-all'
import { describeError } from '@/lib/i18n'
import { invalidatePublishedPricing } from '@/lib/invalidate'
import { formatRatio, formatUnitPrice } from '@/lib/money'
import { usePermission } from '@/hooks/use-auth'
import { qk } from '@/lib/query-keys'
import { text } from '@/lib/search-params'
import { useConfirm } from '@/components/ui/confirm'
import { cn } from '@/lib/utils'

const routeApi = getRouteApi('/admin/pricing')

/// 列表接口的一页：`unpriced` 是搜索范围内的未定价数（"只看未定价"开着时它就等于 total）。
interface ModelPage {
  data: ModelListRow[]
  total: number
  unpriced: number
  base_price_per_1m_micro?: number
  published_base_price_per_1m_micro?: number
}

interface ModelSearchBoxProps {
  query: string
  onSearch: (q: string) => void
}

/// 隔离模型搜索框草稿状态，避免每次按键重渲染下方百行模型定价表。
const ModelSearchBox = memo(function ModelSearchBox({ query, onSearch }: ModelSearchBoxProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useDraft(query)
  const applySearch = () => onSearch(draft)
  return (
    <ToolbarSearch>
      <ModelSearchInput
        id="m-search"
        className="min-w-0 flex-1"
        aria-label={t('admin:modelSearchHint')}
        value={draft}
        placeholder={t('admin:modelSearchHint')}
        onChange={(value) => {
          setDraft(value)
          // 清空输入框即撤掉搜索词，不必再按一次回车
          if (value.trim() === '' && query !== '') onSearch('')
        }}
        onSubmit={applySearch}
        onChoose={onSearch}
      />
      <Button size="sm" variant="outline" className="shrink-0" onClick={applySearch}>
        {t('common:search')}
      </Button>
    </ToolbarSearch>
  )
})

/// 模型定价页。
///
/// 只管一件事：模型的倍率配置。价格分组与计费活动各有独立页面——
/// 它们与模型定价是不同的决策，此前挤在同一屏让人分不清改的是哪一层。
export function ModelPricingPage() {
  const { t, i18n } = useTranslation()
  const can = usePermission()
  const queryClient = useQueryClient()
  // 搜索词 / 只看未定价 / 页码都在地址里。
  // 搜索：草稿 → 回车 / 点搜索才提交（服务端 ILIKE，与用户 / 令牌列表同一形态）
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const query = search.q ?? ''
  const onlyUnpriced = search.unpriced === true
  const task = useWorkspaceEditor<ModelListRow | undefined>()
  const { editor } = task
  const [importing, setImporting] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importBusy, setImportBusy] = useState(false)
  const [importDirty, setImportDirty] = useState(false)
  const tab = importing ? 'import' : task.visible ? 'edit' : 'list'
  const open = (model?: ModelListRow, quick = false) => {
    if (editor && model?.model_name === editor.item?.model_name && (!quick || task.dirty)) {
      task.setVisible(true)
      return
    }
    task.start(model, quick)
  }
  const selectTab = (id: string) => {
    if (importBusy) return
    task.setVisible(id === 'edit')
    if (id === 'import') setImportOpen(true)
    setImporting(id === 'import')
  }
  const { confirm, dialog } = useConfirm()
  // 模型表动辄几百行：过滤与切片都在服务端
  // 过滤器与页码同一次导航更新：只按"新条件 + 第一页"请求一次
  const setFilters = useCallback((next: { q?: string; unpriced?: boolean }) =>
    void navigate({
      search: withFilters({
        ...('q' in next ? { q: text(next.q) } : {}),
        ...('unpriced' in next ? { unpriced: next.unpriced ? true : undefined } : {}),
      }),
      resetScroll: false,
    }), [navigate])

  const { query: models, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.adminModelsPage(query, onlyUnpriced, page),
    queryFn: (page) => apiFetch<ModelPage>(pagedPath('/admin/models', page, { q: query, unpriced: onlyUnpriced ? 'true' : undefined })),
  })
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: qk.adminModels })
  // 每个模型有几条启用渠道在服务：定了价却没渠道，请求同样会被拒——
  // 与"未定价"是同一类"配了一半"的漏项，此前只有路由诊断器能查出来
  const canReadChannels = can('channel.read')
  const channels = useQuery({
    queryKey: qk.adminChannels,
    enabled: canReadChannels,
    // 逐页拿整表：只拿第一页会漏掉后续渠道。
    queryFn: async () => ({ data: await loadAll<ChannelRow>('/admin/channels', (c) => c.id) }),
    retry: (failures, error) => failures < 1 && !(error instanceof ApiError && error.status === 403),
  })
  const [channelModel, setChannelModel] = useState<string | null>(null)
  const byModel = useMemo(() => {
    const map = new Map<string, ChannelRow[]>()
    if (!canReadChannels || !channels.isSuccess) return map
    for (const channel of channels.data.data) {
      if (channel.status !== 1) continue
      for (const name of new Set(channel.models)) {
        const matches = map.get(name)
        if (matches) matches.push(channel)
        else map.set(name, [channel])
      }
    }
    return map
  }, [canReadChannels, channels.isSuccess, channels.data])
  const basePrice = models.data?.base_price_per_1m_micro ?? 2_000_000
  const publishedBase = models.data?.published_base_price_per_1m_micro ?? 2_000_000
  // Admin previews the draft; the public catalog uses the published base.
  const perMillion = (ratio: string | null, factor = 1) =>
    ratio === null ? null : Number(ratio) * factor * basePrice

  const remove = useMutation({
    mutationFn: (name: string) =>
      apiFetch<{ requires_publish: boolean }>(`/admin/models/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      }),
    onSuccess: (r, name) => {
      if (editor?.item?.model_name === name) task.finish()
      if (r.requires_publish) toast.warning(t('admin:requiresPublish'))
      else toast.success(t('common:deleted'))
      invalidate()
    },
  })

  const publish = useMutation({
    mutationFn: () =>
      apiFetch<{ epoch: number }>(`/admin/pricing/publish?expected_base_per_1m_micro=${basePrice}`, { method: 'POST', body: {} }),
    onSuccess: (data) => {
      toast.success(t('admin:publishedEpoch', { epoch: data.epoch }))
      void invalidatePublishedPricing(queryClient)
    },
    onError: (err) => {
      toast.error(err instanceof ApiError && err.param === 'pricing_base_changed' ? t('admin:pricingBaseChanged') : describeError(err))
      invalidate()
    },
  })

  const total = models.data?.total ?? 0
  const unpricedCount = models.data?.unpriced ?? 0
  const filtered = query !== '' || onlyUnpriced
  const handleSearch = useCallback((q: string) => setFilters({ q }), [setFilters])
  const clearFilters = () => setFilters({ q: '', unpriced: false })

  return (
    <div className="list-page">
      <PageHeader
        title={t('admin:modelListTitle')}
        description={tab === 'list' ? t('admin:modelsDesc') : undefined}
        // 倍率基准价跟在标题后面：它是这一页所有倍率的换算前提，但不值得单独占一行
        meta={
          <span className={cn('inline-flex flex-wrap items-center gap-2 text-xs', tab !== 'list' && 'max-md:hidden')}>
            <span>{t('catalog:pricingBasePreview', { price: basePrice / 1_000_000 })}</span>
            {basePrice !== publishedBase && <Badge variant="warning">{t('admin:pricingBasePublished', { price: publishedBase / 1_000_000 })} · {t('admin:requiresPublish')}</Badge>}
            {can('settings.read') && <Link to="/admin/settings" search={{ tab: 'values' }} className="rounded-sm text-primary-ink outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">{t('admin:pricingBaseSettings')}</Link>}
          </span>
        }
        action={
          tab !== 'list' ? <Button variant="outline" disabled={importBusy} onClick={() => selectTab('list')}>
            <ArrowLeft aria-hidden className="size-4" />{t('admin:workspaceBack')}
          </Button> : <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => selectTab('import')}>
              <Upload className="h-4 w-4" />
              {t('admin:importTitle')}
            </Button>
            <Button onClick={() => open()}>
              <Plus className="h-4 w-4" />
              {t('admin:createModel')}
            </Button>
          </div>
        }
      />
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty || importDirty} />
      <Tabs id="pricing-tabs" variant="underline" active={tab} onChange={selectTab} ariaLabel={t('admin:modelListTitle')}
        items={[
          { id: 'list', label: t('admin:workspaceModelList'), icon: Coins, panelId: 'pricing-list' },
          ...(editor && !editor.quick ? [{ id: 'edit', label: editor.item ? t('admin:editModel', { name: editor.item.model_name }) : t('admin:createModel'), panelId: 'pricing-edit', dirty: task.dirty }] : []),
          { id: 'import', label: t('admin:workspaceImport'), icon: Upload, panelId: importOpen ? 'pricing-import' : undefined, dirty: importDirty },
        ]} />
      <TabPanel id="pricing-list" labelledBy="pricing-tabs-list" active={tab === 'list'} className="list-page-section">
      <Toolbar
        filtersClassName="basis-full lg:basis-[32rem]"
        filters={
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
            <ModelSearchBox query={query} onSearch={handleSearch} />
            {/* 开着时必须一直可见，否则搜索范围内一条未定价都没有就再关不掉 */}
            {(onlyUnpriced || unpricedCount > 0) && (
              <Button
                size="sm"
                variant="outline"
                aria-pressed={onlyUnpriced}
                // 这是筛选而不是危险动作：开启时用警示软底标出"正在只看未定价"，不借用删除按钮的红色实底
                className={cn(onlyUnpriced && 'border-warning-soft-border bg-warning-soft text-warning-ink hover:bg-warning-soft hover:border-warning-subtle-border')}
                onClick={() => setFilters({ unpriced: !onlyUnpriced })}
              >
                <AlertTriangle aria-hidden className="h-3.5 w-3.5" />
                {t('admin:onlyUnpriced', { n: unpricedCount })}
              </Button>
            )}
            <Badge variant="muted" role="status" className="shrink-0 tabular-nums">
              {t('common:resultCount', { n: total })}
            </Badge>
          </div>
        }
        selection={
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <span className="flex items-center gap-1.5 text-xs leading-5 text-muted-foreground">
              <Info aria-hidden className="h-3.5 w-3.5 shrink-0" />
              {t('admin:publishHint')}
            </span>
            <Button size="sm" className="shrink-0" disabled={models.isPending || models.isError || !can('pricing.publish')} loading={publish.isPending} onClick={() => basePrice === publishedBase ? publish.mutate() : confirm({ title: t('admin:pricingBaseConfirm'), tone: 'default', confirmLabel: t('admin:publish'), description: t('admin:pricingBaseConfirmDesc', { from: publishedBase / 1_000_000, to: basePrice / 1_000_000 }), onConfirm: () => publish.mutate() })}>
              {!publish.isPending && <Rocket className="h-3.5 w-3.5" />}
              {t('admin:publish')}
            </Button>
          </div>
        }
      />

      {canReadChannels && channels.isError && rows.length > 0 && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-warning-ink">
          <AlertTriangle aria-hidden className="size-4" />
          {t('admin:modelChannelLoadFailed')} {describeError(channels.error)}
          <Button size="sm" variant="outline" loading={channels.isFetching} onClick={() => void channels.refetch()}>{t('common:retry')}</Button>
        </div>
      )}
      <ListState
        query={models}
        skeleton={{ rows: 6, cols: canReadChannels ? 6 : 5 }}
        empty={
          filtered ? (
            <EmptyState
              title={t('common:noResults')}
              hint={t('common:noResultsHint')}
              action={
                <Button variant="outline" onClick={clearFilters}>
                  {t('common:clearFilters')}
                </Button>
              }
            />
          ) : (
            <EmptyState hint={t('admin:modelsEmptyHint')} />
          )
        }
      >
        <Table
          stickyHeader
          scrollResetKey={`${query}:${onlyUnpriced}:${pager.offset}:${pager.limit}`}
          aria-label={t('admin:modelListTitle')}
          className="[&_th]:px-2 [&_td]:px-2 [&_th:first-child]:pl-3 [&_td:first-child]:pl-3 [&_th:last-child]:pr-3 [&_td:last-child]:pr-3 max-md:table-fixed max-md:[&_td]:flex max-md:[&_td]:h-auto max-md:[&_td]:min-w-0 max-md:[&_td]:items-center max-md:[&_td]:p-0"
        >
          <THead className="max-md:sr-only max-md:!absolute">
            <Tr>
              <Th>{t('admin:modelName')}</Th>
              <Th>{t('admin:pricingMode')}</Th>
              <Th numeric>{t('admin:perMillionCol')}</Th>
              {canReadChannels && <Th numeric>{t('admin:modelChannelsCol')}</Th>}
              <Th>{t('admin:groupRatio')}</Th>
              <Th className="text-right">{t('common:actions')}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map(m => {
              const matches = byModel.get(m.model_name)
              const vendor = modelVendor(m)
              const mode = m.pricing_mode
              const price = mode === 'ratio' && m.model_ratio !== null
                ? `${formatUnitPrice(perMillion(m.model_ratio), i18n.language)} / ${formatUnitPrice(perMillion(m.model_ratio, Number(m.completion_ratio ?? '1')), i18n.language)}`
                : mode === 'per_call' ? `${formatUnitPrice(m.per_call_price_micro, i18n.language)} / ${t('catalog:modelMeta.callUnit')}`
                  : mode === 'tiered' ? t('admin:tierExpr') : t('admin:workspaceQuickPrice')
              const deleteLocked = task.dirty && editor?.item?.model_name === m.model_name
              const requestDelete = () => confirm({
                title: t('common:confirmDeleteTitle', { name: m.model_name }),
                description: t('common:confirmModelDelete'),
                requireText: m.model_name,
                onConfirm: () => remove.mutate(m.model_name),
              })
              return <Tr key={m.model_name} className="max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:items-center max-md:gap-x-2 max-md:gap-y-1 max-md:px-3 max-md:py-2">
                <Td className="md:max-w-64">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 max-[360px]:hidden"><VendorIcon vendor={vendor} size="sm" /></span>
                    <div className="min-w-0">
                      <button type="button" onClick={() => open(m)} title={m.model_name}
                        className="block max-w-full rounded-sm text-left font-mono text-xs font-medium leading-5 [overflow-wrap:anywhere] hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-ring md:truncate">
                        {m.model_name}
                      </button>
                      <div className="flex items-center gap-1 text-xs text-muted-foreground">
                        {m.catalog_config?.kind && <span className="shrink-0 max-md:hidden">{t(`catalog:modelKinds.${m.catalog_config.kind}`, { defaultValue: m.catalog_config.kind })}</span>}
                        <span className="truncate" title={m.display_name ?? undefined}>{[vendor.name, m.display_name !== m.model_name && m.display_name].filter(Boolean).join(' · ')}</span>
                      </div>
                    </div>
                  </div>
                </Td>
                <Td className="max-md:justify-end">
                  {mode === null ? <Badge variant="destructive">{t('admin:unpriced')}</Badge>
                    : <Badge variant="muted">{t(`analysis:${mode}`, { defaultValue: mode })}</Badge>}
                </Td>
                <Td numeric className="max-md:whitespace-normal">
                  <button type="button" data-slot="model-price" onClick={() => open(m, true)} title={t('admin:workspaceQuickPrice')}
                    className="rounded px-1 py-1 text-sm font-medium text-primary-ink tabular-nums hover:bg-primary-subtle focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11 max-md:text-left">
                    {mode === 'ratio' && <span className="block text-[11px] leading-4 font-normal text-muted-foreground md:hidden">{t('admin:perMillionCol')}</span>}
                    <span className="underline decoration-dotted underline-offset-4">{price}</span>
                  </button>
                </Td>
                {canReadChannels && <Td numeric className="max-md:justify-end">
                  {channels.isPending ? <span className="text-xs text-muted-foreground">{t('common:loading')}</span> : channels.isError ? '—' : !matches ? (
                    <Badge variant={mode === null ? 'muted' : 'destructive'}>{t('admin:modelNoChannel')}</Badge>
                  ) : (
                    <button type="button" data-slot="model-channels" aria-haspopup="dialog" onClick={() => setChannelModel(m.model_name)}
                      className="min-h-11 rounded-sm text-xs font-medium text-primary-ink underline decoration-dotted underline-offset-4 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-ring md:min-h-8">
                      {t('admin:modelChannelCount', { n: matches.length })}
                    </button>
                  )}
                </Td>}
                <Td className="max-md:col-start-1 max-md:row-start-3">
                  <details className="w-full text-xs" data-slot="model-ratios">
                    <summary className="cursor-pointer rounded py-2 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                      <span className="md:hidden">{t('admin:groupRatio')} </span>{formatRatio(m.model_ratio)} / {formatRatio(m.completion_ratio)}
                    </summary>
                    <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 pb-2 tabular-nums [&_dd]:text-right [&_dt]:text-muted-foreground">
                      <dt>{t('catalog:modelRatio')}</dt><dd>{formatRatio(m.model_ratio)}</dd>
                      <dt>{t('catalog:completionRatio')}</dt><dd>{formatRatio(m.completion_ratio)}</dd>
                      <dt>{t('catalog:cacheRatio')}</dt><dd>{formatRatio(m.cache_ratio)}</dd>
                      <dt>{t('admin:cacheWriteRatioShort')}</dt><dd>{formatRatio(m.cache_write_ratio)}</dd>
                      <dt>{t('admin:audioRatioShort')}</dt><dd>{m.audio_ratio == null || Number(m.audio_ratio) === 1 ? '—' : `${formatRatio(m.audio_ratio)} ×${formatRatio(m.audio_completion_ratio ?? '1')}`}</dd>
                      <dt>{t('catalog:imageRatio')}</dt><dd>{formatRatio(m.image_ratio)}</dd>
                    </dl>
                  </details>
                </Td>
                <Td className="max-md:col-start-2 max-md:row-start-3 max-md:justify-end">
                  <div className="hidden items-center justify-end gap-0.5 md:flex">
                    <ActionGroup label={t('common:actions')}>
                      <IconButton icon={SlidersHorizontal} label={t('admin:workspaceQuickPrice')} onClick={() => open(m, true)} />
                      <IconButton icon={Pencil} label={t('common:edit')} onClick={() => open(m)} />
                      <IconButton icon={Trash2} label={t('common:delete')} disabled={deleteLocked}
                        tooltip={deleteLocked ? t('admin:workspaceResolveBeforeDelete') : undefined}
                        variant="destructive" onClick={requestDelete} />
                    </ActionGroup>
                  </div>
                  <div className="md:hidden">
                    <Menu strategy="fixed" trigger={<Button size="icon" variant="ghost" className="size-11" aria-label={t('common:moreActions')}><Ellipsis aria-hidden /></Button>}>
                      <MenuLabel><span className="block max-w-52 truncate">{m.model_name}</span></MenuLabel>
                      <MenuItem icon={Pencil} onSelect={() => open(m)}>{t('common:edit')}</MenuItem>
                      <MenuItem icon={Trash2} disabled={deleteLocked} destructive onSelect={requestDelete}>{t(deleteLocked ? 'admin:workspaceResolveBeforeDelete' : 'common:delete')}</MenuItem>
                    </Menu>
                  </div>
                </Td>
              </Tr>
            })}
          </TBody>
        </Table>
      </ListState>

      <Pagination {...pager} total={models.data?.total} />
      </TabPanel>
      {canReadChannels && channelModel !== null && <Drawer title={t('admin:enabledModelChannels', { model: channelModel })} onClose={() => setChannelModel(null)}>
        {channels.isError ? <ErrorState message={describeError(channels.error)} onRetry={() => void channels.refetch()} />
          : byModel.has(channelModel) ? <ul className="divide-y divide-border">
            {byModel.get(channelModel)?.map(channel => <li key={channel.id} className="flex min-w-0 flex-wrap items-center gap-2 py-3 first:pt-0">
              <span className="font-mono text-xs text-muted-foreground">#{channel.id}</span>
              <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{maskChannelName(channel.name, channel.keys.map(k => k.account_label))}</span>
              <Badge variant="muted">{channel.provider}</Badge>
              <span className="ms-auto text-xs text-muted-foreground">{t('admin:priority')} {channel.priority}</span>
            </li>)}
          </ul> : <EmptyState hint={t('admin:modelNoChannel')} />}
        <Link to="/admin/channels" className="mt-4 inline-flex min-h-11 items-center rounded-sm text-sm font-medium text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-ring">
          {t('admin:viewAllChannels')}
        </Link>
      </Drawer>}

      {dialog}
      {editor && (
        <Suspense fallback={null}>
          <ModelDrawer
            key={editor.key}
            basePriceMicro={basePrice}
            model={editor.item}
            active={tab === 'edit'}
            quick={editor.quick}
            onExpand={task.expand}
            onDirtyChange={task.setDirty}
            onCancel={() => task.discard(task.finish)}
            onClose={task.finish}
            onDone={() => {
              toast.warning(t('admin:requiresPublish'))
              invalidate()
            }}
          />
        </Suspense>
      )}
      {importOpen && (
        <Suspense fallback={null}>
          <ImportDrawer active={importing} blocked={task.dirty} onBusyChange={setImportBusy} onDirtyChange={setImportDirty} onClose={() => {
            setImportOpen(false)
            setImportDirty(false)
            setImporting(false)
          }} onDone={() => {
            if (editor) task.finish()
            invalidate()
          }} />
        </Suspense>
      )}
    </div>
  )
}
