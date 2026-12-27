import { getRouteApi, Link } from '@tanstack/react-router'
import { Boxes, LayoutGrid, List, Scale, SlidersHorizontal, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CatalogSearch, PricingGroup, TokenUnit } from './types'
import { usePagedCatalog } from './use-paged-catalog'
import { catalogVendors } from './paged-catalog'
import { capabilityKeys, nonnegative } from './catalog-data'
import { VendorIcon } from '@/components/vendor-icon'
import { ModelCard, ModelTableRow } from './ModelCatalogItem'
import { MAX_COMPARE } from './CompareToggle'
import { CompareTray, CompareWorkspace } from './ModelCompare'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { Pagination } from '@/components/ui/pagination'
import { BrandLockup } from '@/components/brand'
import { PoweredBy } from '@/components/powered-by'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/input'
import { AppearanceControls } from '@/components/appearance-controls'
import { PageHeader } from '@/components/ui/page'
import { SearchInput } from '@/components/ui/search-input'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/state'
import { TBody, THead, Table, Th, Tr } from '@/components/ui/table'
import { useMediaQuery } from '@/hooks/use-media-query'
import { hasStoredSession } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatRatio } from '@/lib/money'
import { cn } from '@/lib/utils'

const ModelDetails = lazy(() =>
  import('./ModelDetails').then((mod) => ({ default: mod.ModelDetails })),
)

const pricingRoute = getRouteApi('/pricing')
const portalModelsRoute = getRouteApi('/portal/models')

export function PublicPricingPage() {
  const search = pricingRoute.useSearch()
  const navigate = pricingRoute.useNavigate()
  return (
    <ModelCatalogWorkspace
      search={search}
      onNavigate={(updater, replace) =>
        void navigate({ search: updater, replace, resetScroll: false })
      }
      embedded={false}
    />
  )
}

/// 门户内嵌版模型广场：留在 Portal 侧栏与顶栏外壳内，不再把已登录用户踢出工作区。
export function PortalModelsPage() {
  const search = portalModelsRoute.useSearch()
  const navigate = portalModelsRoute.useNavigate()
  return (
    <ModelCatalogWorkspace
      search={search}
      onNavigate={(updater, replace) =>
        void navigate({ search: updater, replace, resetScroll: false })
      }
      embedded
    />
  )
}

function ModelCatalogWorkspace({
  search,
  onNavigate,
  embedded,
}: {
  search: CatalogSearch
  onNavigate: (updater: (old: CatalogSearch) => CatalogSearch, replace: boolean) => void
  embedded: boolean
}) {
  const { t, i18n } = useTranslation()
  const signedIn = hasStoredSession()
  const vendorNav = useRef<HTMLElement>(null)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filtersButton = useRef<HTMLButtonElement>(null)
  const narrow = useMediaQuery('(width < 40rem)')
  const resultsHeading = useRef<HTMLHeadingElement>(null)
  const patch = (values: Partial<CatalogSearch>, replace = true) => {
    const resetPage = ['q', 'vendor', 'group', 'mode', 'capability', 'available', 'sort', 'pageSize'].some((key) => key in values)
    onNavigate((old) => ({ ...old, ...(resetPage ? { page: undefined } : {}), ...values }), replace)
  }
  const patchRef = useRef(patch)
  patchRef.current = patch
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const urlQuery = search.q ?? ''
  const [queryDraft, setQueryDraft] = useState(urlQuery)
  useEffect(() => {
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current)
      searchTimer.current = null
    }
    setQueryDraft(urlQuery)
  }, [urlQuery])
  useEffect(() => () => {
    if (searchTimer.current !== null) clearTimeout(searchTimer.current)
  }, [])
  const handleSearchChange = (q: string) => {
    setQueryDraft(q)
    if (searchTimer.current !== null) clearTimeout(searchTimer.current)
    if (q === '') {
      searchTimer.current = null
      patch({ q: undefined })
      return
    }
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null
      patchRef.current({ q })
    }, 200)
  }
  const unit: TokenUnit = search.unit ?? '1M'
  const catalog = usePagedCatalog(search)
  const pricing = { ...catalog.page,
    isSuccess: catalog.page.isSuccess && catalog.stats.isSuccess && catalog.mine.isSuccess,
    isPending: catalog.page.isPending || catalog.stats.isPending || catalog.mine.isPending,
    isError: catalog.page.isError || catalog.stats.isError || catalog.mine.isError,
    error: catalog.mine.error ?? catalog.page.error ?? catalog.stats.error,
    refetch: () => catalog.mine.isError ? catalog.mine.refetch() : Promise.all([catalog.page.refetch(), catalog.stats.refetch()]),
  }
  const groups = pricing.isSuccess ? pricing.data?.groups ?? [] : []
  const shown = pricing.isSuccess ? pricing.data?.models ?? [] : []
  const group = groups.some((g) => g.code === search.group) ? search.group! : ''
  const total = pricing.data?.total ?? 0
  const totalModels = catalog.stats.data?.total ?? 0
  const pageSize = search.pageSize ?? 24
  const offset = ((search.page ?? 1) - 1) * pageSize
  const clampedPage = Math.min(search.page ?? 1, Math.max(1, Math.ceil(total / pageSize)))
  const outOfRange = pricing.isSuccess && !catalog.page.isPlaceholderData && clampedPage !== (search.page ?? 1)
  const comparedIds = (search.compare?.split(',') ?? []).filter(id => !catalog.missing.has(id))
  const normalizedCompare = comparedIds.join(',') || undefined
  const canCompare = comparedIds.length >= 2
  const comparing = Boolean(search.comparing && canCompare && !search.model)
  useEffect(() => {
    if (!pricing.isSuccess || catalog.page.isPlaceholderData) return
    if (search.group && !groups.some((g) => g.code === search.group)) {
      onNavigate((old) => ({ ...old, group: undefined, page: undefined }), true)
    } else if (outOfRange) {
      onNavigate((old) => ({ ...old, page: clampedPage === 1 ? undefined : clampedPage }), true)
    } else if (search.compare !== normalizedCompare || (search.comparing && !comparing)) {
      onNavigate(old => ({ ...old, compare: normalizedCompare, comparing: comparing || undefined }), true)
    }
  }, [pricing.isSuccess, catalog.page.isPlaceholderData, groups, search.group, outOfRange, clampedPage, search.compare, normalizedCompare, search.comparing, comparing, onNavigate])
  const groupInfo = groups.find((g) => g.code === group)
  const factor = group ? nonnegative(groupInfo?.ratio) : 1
  const query = search.q?.trim() ?? ''
  const vendors = useMemo(() => catalogVendors(catalog.stats.data), [catalog.stats.data])
  const capabilities = capabilityKeys.filter((cap) => catalog.stats.data?.capabilities.includes(cap))
  const changePage = (offset: number) => {
    patch({ page: offset === 0 ? undefined : offset / pageSize + 1 }, false)
    resultsHeading.current?.focus({ preventScroll: true })
    resultsHeading.current?.scrollIntoView({ block: 'start' })
  }
  const selected = catalog.models.get(search.model ?? '') ?? shown.find((m) => m.model === search.model)
  const detailQuery = catalog.detailQuery
  const lookupError = catalog.details.find((query) => query.isError)
  // 对比列表以 URL 为准；目录里已不存在的 ID（分享链接过期、模型下架）直接忽略，不占名额。
  const compared = comparedIds.flatMap(id => {
    const model = catalog.models.get(id) ?? shown.find(m => m.model === id)
    return model ? [model] : []
  })
  const setCompare = (ids: string[]) => patch({ compare: ids.join(',') || undefined, ...(ids.length < 2 ? { comparing: undefined } : {}) })
  const returnPosition = useRef({ top: 0, tray: false })
  const previousView = useRef(comparing)
  const changeView = (next: boolean, tray = false) => {
    if (next) returnPosition.current = { top: window.scrollY, tray }
    patch({ comparing: next || undefined, model: undefined, tab: undefined }, false)
  }
  useLayoutEffect(() => {
    if (previousView.current === comparing) return
    previousView.current = comparing
    if (comparing) {
      document.getElementById('model-tabs-compare')?.focus({ preventScroll: true })
      window.scrollTo({ top: 0, behavior: 'instant' })
      return
    }
    const { top, tray } = returnPosition.current
    const opener = tray ? document.querySelector<HTMLElement>('#model-compare-start:enabled') ?? document.getElementById('model-compare-tray') : null
    const target = opener ?? document.getElementById('model-tabs-catalog') ?? document.getElementById('model-catalog-panel')
    target?.focus({ preventScroll: true })
    window.scrollTo({ top, behavior: 'instant' })
  }, [comparing])
  const toggleCompare = (id: string) => comparedIds.includes(id) ? setCompare(comparedIds.filter((x) => x !== id)) : comparedIds.length < MAX_COMPARE ? setCompare([...comparedIds, id]) : undefined
  const compareProps = (model: { model: string }) => ({ compared: comparedIds.includes(model.model), compareFull: comparedIds.length >= MAX_COMPARE, onCompare: () => toggleCompare(model.model) })
  const active = !!(query || search.vendor || search.mode || search.capability || search.available)
  // 窄屏筛选面板收起时，用计数提醒还有哪些条件在生效（否则 0 条结果会让人摸不着头脑）
  const activeFilterCount = [search.mode, search.capability, search.available].filter(Boolean).length
  const clear = () => {
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current)
      searchTimer.current = null
    }
    setQueryDraft('')
    patch({ q: undefined, vendor: undefined, mode: undefined, capability: undefined, available: undefined })
  }
  const groupName = (g: PricingGroup) => g.name || (g.code === 'default' ? t('flow:defaultGroup') : g.code)
  const activeVendor = vendors.find((v) => v.vendor.id === search.vendor)?.vendor
  useEffect(() => {
    const nav = vendorNav.current
    const selected = nav?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!nav || !selected || nav.scrollWidth <= nav.clientWidth) return
    const parent = nav.getBoundingClientRect(), child = selected.getBoundingClientRect()
    if (child.left < parent.left || child.right > parent.right) nav.scrollLeft += child.left - parent.left - (nav.clientWidth - child.width) / 2
  }, [search.vendor, vendors.length, comparing])

  useEffect(() => {
    if (!embedded) {
      document.title = `${t('pricing:title')} · Okapi`
    }
  }, [embedded, t])

  const lookupStatus = lookupError && <ErrorState className="mt-4" message={describeError(lookupError.error)} onRetry={() => void Promise.all(catalog.details.filter(query => query.isError).map(query => query.refetch()))} />
  const pricingStatus = pricing.isError ? <ErrorState className="mt-5" message={describeError(pricing.error)} onRetry={() => void pricing.refetch()} /> : pricing.isPending || outOfRange ? <LoadingState /> : null
  const groupSelector = <Select id="catalog-group" size="sm" aria-label={t('pricing:viewAsGroup')}
    className="w-56 max-w-full @max-[26rem]/compare:[&_select]:h-11 max-sm:max-w-48 max-sm:[&_select]:h-11" value={group}
    onChange={group => patch({ group: group || undefined })} placeholder={t('pricing:baseGroup')}
    disabled={!pricing.isSuccess} options={groups.map(g => ({ value: g.code, label: `${groupName(g)} ×${formatRatio(g.ratio)}` }))} />
  const compactGroup = narrow && !filtersOpen && !comparing && groups.length > 0
  const pricingControls = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 @max-[26rem]/compare:[&_label]:sr-only">
      {!compactGroup && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Label htmlFor="catalog-group" className="shrink-0">{t('pricing:viewAsGroup')}</Label>
        {groupSelector}
      </div>}
      <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
        <Label className="shrink-0">{t('catalog:currencyUnit')}</Label>
        <Segmented size="sm" ariaLabel={t('pricing:tokenUnit')} value={unit} onChange={unit => patch({ unit: unit === '1M' ? undefined : unit })} options={[{ value: '1M', label: '1M tokens' }, { value: '1K', label: '1K tokens' }]} />
      </div>
    </div>
  )
  const catalogBody = (
    <>
      {embedded ? (
        <PageHeader
          title={t('pricing:title')}
          meta={
            catalog.stats.isSuccess ? (
              <span>
                {totalModels.toLocaleString(i18n.language)} {t('catalog:modelsUnit')} ·{' '}
                {vendors.filter((v) => v.vendor.id !== 'other').length} {t('catalog:vendorsUnit')}
              </span>
            ) : undefined
          }
          className="mb-3"
        />
      ) : (
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-3 sm:py-4">
          <h1 className="text-xl font-semibold tracking-tight text-balance sm:text-2xl">{t('pricing:title')}</h1>
          {catalog.stats.isSuccess && <p className="flex items-baseline gap-1.5 text-xs text-muted-foreground sm:gap-2 sm:text-sm"><strong className="font-semibold text-foreground sm:text-xl">{totalModels.toLocaleString(i18n.language)}</strong>{t('catalog:modelsUnit')}<span aria-hidden className="mx-1 text-muted-foreground sm:mx-2">/</span><strong className="font-semibold text-foreground sm:text-xl">{vendors.filter((v) => v.vendor.id !== 'other').length}</strong>{t('catalog:vendorsUnit')}</p>}
        </div>
      )}
      {canCompare && <Tabs id="model-tabs" variant="underline" ariaLabel={t('pricing:title')} className="mb-5"
        active={comparing ? 'compare' : 'catalog'} onChange={id => changeView(id === 'compare')}
        items={[
          { id: 'catalog', label: t('catalog:compareCatalog'), icon: LayoutGrid, panelId: 'model-catalog-panel' },
          { id: 'compare', label: t('catalog:compareTitle'), icon: Scale, panelId: 'model-compare-panel' },
        ]} />}
      <div id="model-catalog-panel" hidden={comparing} role={canCompare ? 'tabpanel' : undefined}
        aria-labelledby={canCompare ? 'model-tabs-catalog' : undefined} tabIndex={canCompare ? 0 : -1}
        className={cn('flex min-w-0 flex-col items-start gap-2.5 lg:flex-row lg:gap-5', canCompare && !comparing && 'motion-safe:animate-panel-enter')}>
        <aside className={cn('w-full min-w-0 shrink-0 lg:sticky lg:w-48', embedded ? 'lg:top-20' : 'lg:top-24')}>
          <h2 className="mb-2 px-1 text-xs font-semibold text-muted-foreground max-lg:sr-only">{t('catalog:vendors')}</h2>
          <nav ref={vendorNav} aria-label={t('catalog:vendors')} className="flex gap-1 overflow-x-auto lg:max-h-[calc(100dvh-180px)] lg:flex-col lg:overflow-y-auto max-lg:[&_button]:gap-1.5 max-lg:[&_button]:px-2">
            <button type="button" aria-pressed={!search.vendor} onClick={() => patch({ vendor: undefined })}
              className={cn('flex min-h-11 shrink-0 items-center gap-2.5 rounded-xl px-3 text-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring', !search.vendor ? 'bg-primary-soft font-semibold text-primary-ink' : 'hover:bg-muted')}>
              <Boxes className="m-1.5 h-5 w-5" /><span className="flex-1 whitespace-nowrap text-left">{t('catalog:allVendors')}</span><span className="text-xs font-normal">{catalog.stats.isSuccess ? totalModels : '—'}</span>
            </button>
            {vendors.map(({ vendor, count }) => <button key={vendor.id} type="button" aria-pressed={search.vendor === vendor.id} onClick={() => patch({ vendor: vendor.id })}
              className={cn('flex min-h-11 shrink-0 items-center gap-2.5 rounded-xl px-3 py-1.5 text-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring', search.vendor === vendor.id ? 'bg-primary-soft font-semibold text-primary-ink' : 'text-muted-foreground hover:bg-muted hover:text-foreground')}>
              <VendorIcon vendor={vendor} size="sm" /><span className="min-w-0 flex-1 truncate text-left" title={vendor.name}>{vendor.name || t('catalog:otherVendor')}</span><span className="text-xs font-normal">{count}</span>
            </button>)}
          </nav>
        </aside>
        <div className="@container/catalog min-w-0 w-full flex-1">
          <div className="grid min-w-0 items-center gap-2 @min-[48rem]/catalog:grid-cols-[minmax(13rem,1fr)_minmax(0,auto)]">
            <div className="flex min-w-0 items-center gap-2">
              <SearchInput className="min-w-0 flex-1" value={queryDraft} onChange={handleSearchChange}
                aria-label={t('pricing:searchHint')} placeholder={t(narrow ? 'catalog:searchShort' : 'catalog:searchPlaceholder')} inputClassName="h-11 rounded-lg pl-9 text-base md:h-10 md:text-sm" />
              <button ref={filtersButton} type="button" aria-expanded={filtersOpen} aria-controls="catalog-filters" onClick={() => setFiltersOpen(open => !open)}
                aria-label={t('catalog:filtersAndPricing')}
                className="disclosure-trigger flex shrink-0 aria-expanded:text-primary-ink sm:hidden">
                {t('catalog:filterShort')}
                {activeFilterCount > 0 && <Badge className="min-h-5 px-1.5 tabular-nums">{activeFilterCount}</Badge>}
              </button>
            </div>
            <div
              id="catalog-filters"
              inert={narrow && !filtersOpen}
              className={cn(
                'min-w-0 sm:contents max-sm:grid max-sm:transition-[grid-template-rows,opacity,visibility] max-sm:duration-200 max-sm:ease-[cubic-bezier(0.2,0,0,1)] max-sm:motion-reduce:transition-none',
                filtersOpen ? 'max-sm:grid-rows-[1fr]' : 'max-sm:invisible max-sm:grid-rows-[0fr] max-sm:opacity-0',
              )}
            >
              <div className="min-h-0 overflow-hidden sm:contents">
                <div className="my-2 flex min-w-0 flex-wrap items-center gap-2 max-sm:[&_select]:min-h-11 sm:my-0">
                  <SlidersHorizontal aria-hidden className="mr-1 hidden size-4 text-muted-foreground sm:block" />
                  <Select aria-label={t('catalog:billingMode')} value={search.mode ?? ''} onChange={(mode) => patch({ mode: mode || undefined })} placeholder={t('catalog:allBilling')} options={['ratio', 'per_call', 'tiered'].map((mode) => ({ value: mode, label: t(`analysis:${mode}`) }))} />
                  {capabilities.length > 0 && <Select aria-label={t('catalog:capabilities')} value={search.capability ?? ''} onChange={(capability) => patch({ capability: capability || undefined })} placeholder={t('catalog:allCapabilities')} options={capabilities.map((cap) => ({ value: cap, label: t(`catalog:cap_${cap}`) }))} />}
                  <Checkbox
                    checked={!!search.available}
                    label={t('catalog:onlyAvailable')}
                    className="min-h-9 px-2 max-sm:min-h-11 [&_span.text-sm]:text-xs [&_span.text-sm]:text-muted-foreground"
                    onChange={(checked) => patch({ available: checked || undefined })}
                  />
                  {active && <Button size="sm" variant="ghost" className="max-sm:min-h-11" onClick={clear}><X aria-hidden className="size-3.5" />{t('catalog:clearFilters')}</Button>}
                </div>
                <div className="col-span-full flex min-w-0 flex-col gap-1.5 rounded-lg bg-muted/35 px-3 py-2 max-sm:[&_select]:min-h-11">
                  {!comparing && pricingControls}
                  <p className="text-xs leading-5 text-muted-foreground">{t(signedIn ? 'catalog:myGroupsHint' : 'catalog:publicGroupsHint')} {t('catalog:priceNote')}</p>
                </div>
              </div>
            </div>
          </div>
          {narrow && !filtersOpen && activeFilterCount > 0 && <div data-slot="catalog-applied" className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {search.mode && <Badge variant="muted">{t(`analysis:${search.mode}`, { defaultValue: t('catalog:customPricing') })}</Badge>}
            {search.capability && <Badge variant="muted" className="whitespace-normal [overflow-wrap:anywhere]">
              {capabilityKeys.some(cap => cap === search.capability) ? t(`catalog:cap_${search.capability}`) : search.capability}
            </Badge>}
            {search.available && <Badge variant="muted">{t('catalog:onlyAvailable')}</Badge>}
            <Button size="sm" variant="ghost" className="min-h-11 px-2 text-primary-ink" onClick={() => {
              filtersButton.current?.focus({ preventScroll: true })
              patch({ mode: undefined, capability: undefined, available: undefined })
            }}>
              <X aria-hidden className="size-3.5" />{t('catalog:clearOptions')}
            </Button>
          </div>}
          {lookupStatus}
          {search.model && !selected && pricing.isSuccess && detailQuery?.isSuccess && <Alert tone="warning" className="mt-4" onClose={() => patch({ model: undefined })}>{t('catalog:modelMissing')}</Alert>}
          {pricingStatus ?? <>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 sm:my-3">
              <h2 ref={resultsHeading} tabIndex={-1} className="flex max-w-full scroll-mt-24 flex-wrap items-baseline gap-x-2 text-sm font-semibold outline-none" aria-live="polite">
                <span className={cn('min-w-0 truncate', !activeVendor && 'max-sm:sr-only')}>{activeVendor ? activeVendor.name || t('catalog:otherVendor') : t('catalog:allModels')}</span>
                <span className={cn('font-normal text-muted-foreground', !active && total === totalModels && 'sr-only')}>{t('catalog:resultCount', { n: total })}</span>
                {!compactGroup && <span className="min-w-0 text-xs font-normal text-muted-foreground [overflow-wrap:anywhere] sm:hidden">
                  {groupInfo ? `${groupName(groupInfo)} ×${formatRatio(groupInfo.ratio)}` : t('catalog:baseShort')} · USD / {unit}
                </span>}
              </h2>
              {compactGroup && <div className="flex w-full min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
                {groupSelector}<span className="shrink-0">USD / {unit}</span>
              </div>}
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-between"><Select className="min-w-0 max-sm:flex-1 max-sm:[&>select]:h-11" aria-label={t('catalog:sort')} value={search.sort ?? 'name'} onChange={(sort) => patch({ sort: sort as CatalogSearch['sort'] })}
                options={[{ value: 'name', label: t('catalog:sortName') }, { value: 'input', label: t('catalog:sortInput') }, { value: 'output', label: t('catalog:sortOutput') }, ...(catalog.stats.data?.has_context ? [{ value: 'context', label: t('catalog:sortContext') }] : [])]} />
                <Segmented className="max-[380px]:[&_button]:size-11 max-[380px]:[&_[data-slot=choice-text]]:sr-only max-[380px]:[&_svg]:size-[18px]" ariaLabel={t('catalog:view')} value={search.view ?? 'cards'} onChange={(view) => patch({ view: view === 'cards' ? undefined : view })} options={[{ value: 'cards', label: t('catalog:cards'), icon: LayoutGrid }, { value: 'table', label: t('catalog:table'), icon: List }]} /></div>
            </div>
            {total === 0 ? <EmptyState title={t('common:noResults')} hint={totalModels ? t('catalog:emptyHint') : t('catalog:emptyCatalog')}
              action={active ? <Button variant="outline" size="sm" onClick={clear}>{t('catalog:clearFilters')}</Button> : undefined} />
              : search.view === 'table' ? <Table aria-busy={catalog.page.isPlaceholderData} wrapperClassName={cn('transition-opacity duration-150', catalog.page.isPlaceholderData && 'opacity-65')}><THead><Tr><Th>{t('pricing:model')}</Th><Th>{t('catalog:specifications')}</Th><Th>{t('catalog:billingMode')}</Th><Th numeric>{t('pricing:promptPrice')} / {unit}</Th><Th numeric>{t('pricing:completionPrice')} / {unit}</Th><Th>{t('catalog:availability')}</Th><Th><span className="sr-only">{t('catalog:details')}</span></Th></Tr></THead><TBody>
                {shown.map((model) => <ModelTableRow key={model.model} model={model} groups={groups} group={group} factor={factor} unit={unit} onOpen={() => patch({ model: model.model, tab: undefined }, false)} onExamples={() => patch({ model: model.model, tab: 'code' }, false)} {...compareProps(model)} />)}
              </TBody></Table> : <div aria-busy={catalog.page.isPlaceholderData} className={cn('grid grid-cols-1 gap-3 transition-opacity duration-150 @min-[38rem]/catalog:grid-cols-2 @min-[55rem]/catalog:grid-cols-3', catalog.page.isPlaceholderData && 'opacity-65')}>
                {shown.map((model) => <ModelCard key={model.model} model={model} groups={groups} group={group} factor={factor} unit={unit} onOpen={() => patch({ model: model.model, tab: undefined }, false)} onExamples={() => patch({ model: model.model, tab: 'code' }, false)} {...compareProps(model)} />)}
              </div>}
            {total > 12 && <div className="mt-6 flex flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-card">
              <div className="flex items-center justify-between gap-2"><Label htmlFor="catalog-page-size">{t('catalog:pageSize')}</Label><Select id="catalog-page-size" value={String(pageSize)} onChange={(size) => patch({ pageSize: size === '24' ? undefined : Number(size) as 12 | 48 })} options={[12, 24, 48].map((n) => ({ value: String(n), label: t('catalog:perPage', { n }) }))} /></div>
              <Pagination total={total} limit={pageSize} offset={offset} onOffset={changePage} />
            </div>}
            <p className="mt-6 text-xs leading-5 text-muted-foreground">{t('catalog:availabilityHint')}</p>
          </>}
        </div>
      </div>
      {canCompare && <TabPanel id="model-compare-panel" labelledBy="model-tabs-compare" active={comparing} className="min-w-0">
        {comparing && (pricingStatus ?? lookupStatus ?? (compared.length !== comparedIds.length ? <LoadingState /> : (
          <CompareWorkspace models={compared} group={group} factor={factor} unit={unit} pricingControls={pricingControls}
            onRemove={toggleCompare} onBack={() => changeView(false)} />
        )))}
      </TabPanel>}
    </>
  )

  const overlays = (
    <>
      {selected && (
        <Suspense fallback={null}>
          <ModelDetails key={selected.model} model={selected} groups={groups} group={group} factor={factor} unit={unit} tab={search.tab ?? 'details'} onTab={(tab) => patch({ tab: tab === 'code' ? 'code' : undefined })} onGroup={(group) => patch({ group: group || undefined })} onClose={() => patch({ model: undefined, tab: undefined })} />
        </Suspense>
      )}
      {!comparing && compared.length > 0 && <CompareTray embedded={embedded} models={compared} onRemove={toggleCompare} onClear={() => setCompare([])} onStart={() => changeView(true, true)} />}
    </>
  )

  if (embedded) {
    return (
      <div className="min-w-0">
        {catalogBody}
        {overlays}
      </div>
    )
  }

  return <div className="min-h-dvh bg-background">
    <header className="sticky top-0 z-20 border-b border-border bg-card">
      <div className="mx-auto flex h-16 max-w-[1480px] items-center justify-between px-4 sm:px-8">
        <div className="flex items-center gap-6"><Link to="/" className="inline-flex rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"><BrandLockup /></Link>
          <span className="hidden border-l border-border pl-6 text-sm font-medium text-muted-foreground sm:block">{t('pricing:title')}</span></div>
        <div className="flex items-center gap-1 md:gap-2">
          <AppearanceControls themeControl="toggle" />
          <Link to={signedIn ? '/portal' : '/'} className={buttonVariants({ size: 'sm', className: 'h-11 md:h-8' })}>{signedIn ? t('common:portal') : t('common:login')}</Link>
        </div>
      </div>
    </header>
    <main className={cn('mx-auto w-full max-w-[1480px] px-4 pb-12 sm:px-8', !comparing && compared.length > 0 && 'pb-44 sm:pb-32')}>
      {catalogBody}
    </main>
    {overlays}
    <footer className="border-t border-border"><div className="mx-auto flex max-w-[1480px] flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-6 text-xs text-muted-foreground sm:px-8"><span>{t('common:appName')}</span><span>{t('catalog:footer')}</span><PoweredBy /></div></footer>
  </div>
}
