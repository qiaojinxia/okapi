import { getRouteApi, Link } from '@tanstack/react-router'
import { Boxes, ChevronDown, LayoutGrid, List, Scale, SlidersHorizontal, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CatalogSearch, PricingGroup, TokenUnit } from './types'
import { usePagedCatalog } from './use-paged-catalog'
import { catalogVendors } from './paged-catalog'
import { capabilityKeys, nonnegative } from './catalog-data'
import { VendorIcon } from '@/components/vendor-icon'
import { ModelCard, ModelTableRow } from './ModelCatalogItem'
import { ModelDetails } from './ModelDetails'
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
import { getKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatRatio } from '@/lib/money'
import { cn } from '@/lib/utils'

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
  const signedIn = getKey() !== null
  const vendorNav = useRef<HTMLElement>(null)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const narrow = useMediaQuery('(width < 40rem)')
  const resultsHeading = useRef<HTMLHeadingElement>(null)
  const patch = (values: Partial<CatalogSearch>, replace = true) => {
    const resetPage = ['q', 'vendor', 'group', 'mode', 'capability', 'available', 'sort', 'pageSize'].some((key) => key in values)
    onNavigate((old) => ({ ...old, ...(resetPage ? { page: undefined } : {}), ...values }), replace)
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
  const outOfRange = pricing.isSuccess && clampedPage !== (search.page ?? 1)
  const comparedIds = (search.compare?.split(',') ?? []).filter(id => !catalog.missing.has(id))
  const normalizedCompare = comparedIds.join(',') || undefined
  const canCompare = comparedIds.length >= 2
  const comparing = Boolean(search.comparing && canCompare && !search.model)
  useEffect(() => {
    if (!pricing.isSuccess) return
    if (search.group && !groups.some((g) => g.code === search.group)) {
      onNavigate((old) => ({ ...old, group: undefined, page: undefined }), true)
    } else if (outOfRange) {
      onNavigate((old) => ({ ...old, page: clampedPage === 1 ? undefined : clampedPage }), true)
    } else if (search.compare !== normalizedCompare || (search.comparing && !comparing)) {
      onNavigate(old => ({ ...old, compare: normalizedCompare, comparing: comparing || undefined }), true)
    }
  }, [pricing.isSuccess, groups, search.group, outOfRange, clampedPage, search.compare, normalizedCompare, search.comparing, comparing, onNavigate])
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
  const clear = () => patch({ q: undefined, vendor: undefined, mode: undefined, capability: undefined, available: undefined })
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
  const pricingControls = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 @max-[26rem]/compare:[&_label]:sr-only">
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Label htmlFor="catalog-group" className="shrink-0">{t('pricing:viewAsGroup')}</Label>
        <Select id="catalog-group" size="sm" className="w-56 max-w-full @max-[26rem]/compare:[&_select]:h-11" value={group} onChange={group => patch({ group: group || undefined })} placeholder={t('pricing:baseGroup')}
          disabled={!pricing.isSuccess} options={groups.map(g => ({ value: g.code, label: `${groupName(g)} ×${formatRatio(g.ratio)}` }))} />
      </div>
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
          description={comparing ? undefined : t('catalog:subtitle')}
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
        <div className="flex flex-wrap items-end justify-between gap-2 py-4 sm:gap-4 sm:py-6">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-balance sm:text-3xl">{t('pricing:title')}</h1>
            {!comparing && <p className="mt-1.5 hidden text-sm leading-5 text-muted-foreground sm:block">{t('catalog:subtitle')}</p>}
          </div>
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
        className={cn('flex min-w-0 flex-col items-start gap-3 lg:flex-row lg:gap-6', canCompare && !comparing && 'motion-safe:animate-panel-enter')}>
        <aside className={cn('w-full shrink-0 lg:sticky lg:w-52', embedded ? 'lg:top-20' : 'lg:top-24')}>
          <div className="mb-1.5 flex items-center justify-between px-1 lg:mb-3"><h2 className="text-xs font-semibold text-muted-foreground">{t('catalog:vendors')}</h2><span className="text-xs text-muted-foreground lg:hidden">{t('catalog:swipeVendors')}</span></div>
          <nav ref={vendorNav} aria-label={t('catalog:vendors')} className="flex gap-1.5 overflow-x-auto pb-2 lg:max-h-[calc(100dvh-180px)] lg:flex-col lg:overflow-y-auto lg:pb-0">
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
          <SearchInput className="w-full max-w-xl" value={search.q ?? ''} onChange={(q) => patch({ q: q || undefined })} aria-label={t('pricing:searchHint')} placeholder={t('catalog:searchPlaceholder')} inputClassName="h-12 rounded-xl pl-10 text-base md:text-sm" />
          <button type="button" aria-expanded={filtersOpen} aria-controls="catalog-filters" onClick={() => setFiltersOpen((open) => !open)}
            className="mt-3 flex min-h-11 w-full items-center gap-2 rounded-lg border border-control-border bg-card px-3 text-xs font-medium transition-[background-color,border-color,color] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-expanded:border-primary-soft-border aria-expanded:bg-primary-soft aria-expanded:text-primary-ink sm:hidden">
            <SlidersHorizontal aria-hidden className="h-4 w-4" /><span>{t('catalog:filtersAndPricing')}</span>{activeFilterCount > 0 && <Badge className="min-h-5 px-1.5 tabular-nums">{activeFilterCount}</Badge>}<span className="ml-auto truncate text-muted-foreground">{groupInfo ? groupName(groupInfo) : group || t('catalog:baseShort')} · USD / {unit}</span><ChevronDown aria-hidden className={cn('h-4 w-4 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none', filtersOpen && 'rotate-180')} />
          </button>
          <div
            id="catalog-filters"
            inert={narrow && !filtersOpen}
            className={cn(
              'max-sm:grid max-sm:transition-[grid-template-rows,opacity,visibility] max-sm:duration-200 max-sm:ease-[cubic-bezier(0.2,0,0,1)] max-sm:motion-reduce:transition-none',
              filtersOpen ? 'max-sm:grid-rows-[1fr]' : 'max-sm:invisible max-sm:grid-rows-[0fr] max-sm:opacity-0',
            )}
          >
          <div className="min-h-0 overflow-hidden sm:contents">
          <div className="my-4 flex flex-wrap items-center gap-2">
            <SlidersHorizontal className="mr-1 hidden h-4 w-4 text-muted-foreground sm:block" />
            <Select aria-label={t('catalog:billingMode')} value={search.mode ?? ''} onChange={(mode) => patch({ mode: mode || undefined })} placeholder={t('catalog:allBilling')} options={['ratio', 'per_call', 'tiered'].map((mode) => ({ value: mode, label: t(`analysis:${mode}`) }))} />
            {capabilities.length > 0 && <Select aria-label={t('catalog:capabilities')} value={search.capability ?? ''} onChange={(capability) => patch({ capability: capability || undefined })} placeholder={t('catalog:allCapabilities')} options={capabilities.map((cap) => ({ value: cap, label: t(`catalog:cap_${cap}`) }))} />}
            <Checkbox
              checked={!!search.available}
              label={t('catalog:onlyAvailable')}
              className="min-h-9 px-2 [&_span.text-sm]:text-xs [&_span.text-sm]:text-muted-foreground"
              onChange={(checked) => patch({ available: checked || undefined })}
            />
            {active && <Button size="sm" variant="ghost" onClick={clear}><X className="h-3.5 w-3.5" />{t('catalog:clearFilters')}</Button>}
          </div>
          <div className="flex flex-col gap-2 rounded-xl bg-muted/35 px-3.5 py-2.5">
            {!comparing && pricingControls}
            <p className="text-xs leading-5 text-muted-foreground">{t(signedIn ? 'catalog:myGroupsHint' : 'catalog:publicGroupsHint')} {t('catalog:priceNote')}</p>
          </div>
          </div>
          </div>
          {/* 分享出来的模型链接失效时，提示必须出现在首屏，而不是埋在分页下面 */}
          {lookupStatus}
          {search.model && !selected && pricing.isSuccess && detailQuery?.isSuccess && <Alert tone="warning" className="mt-4" onClose={() => patch({ model: undefined })}>{t('catalog:modelMissing')}</Alert>}
          {pricingStatus ?? <>
            <div className="my-5 flex flex-wrap items-center justify-between gap-3">
              <h2 ref={resultsHeading} tabIndex={-1} className="scroll-mt-24 text-sm font-semibold outline-none" aria-live="polite">{activeVendor ? activeVendor.name || t('catalog:otherVendor') : t('catalog:allModels')}<span className="ml-2 font-normal text-muted-foreground">{t('catalog:resultCount', { n: total })}</span></h2>
              <div className="flex flex-wrap items-center gap-2"><Select aria-label={t('catalog:sort')} value={search.sort ?? 'name'} onChange={(sort) => patch({ sort: sort as CatalogSearch['sort'] })}
                options={[{ value: 'name', label: t('catalog:sortName') }, { value: 'input', label: t('catalog:sortInput') }, { value: 'output', label: t('catalog:sortOutput') }, ...(catalog.stats.data?.has_context ? [{ value: 'context', label: t('catalog:sortContext') }] : [])]} />
                <Segmented ariaLabel={t('catalog:view')} value={search.view ?? 'cards'} onChange={(view) => patch({ view: view === 'cards' ? undefined : view })} options={[{ value: 'cards', label: t('catalog:cards'), icon: LayoutGrid }, { value: 'table', label: t('catalog:table'), icon: List }]} /></div>
            </div>
            {total === 0 ? <EmptyState title={t('common:noResults')} hint={totalModels ? t('catalog:emptyHint') : t('catalog:emptyCatalog')}
              action={active ? <Button variant="outline" size="sm" onClick={clear}>{t('catalog:clearFilters')}</Button> : undefined} />
              : search.view === 'table' ? <Table><THead><Tr><Th>{t('pricing:model')}</Th><Th>{t('catalog:specifications')}</Th><Th>{t('catalog:billingMode')}</Th><Th numeric>{t('pricing:promptPrice')} / {unit}</Th><Th numeric>{t('pricing:completionPrice')} / {unit}</Th><Th>{t('catalog:availability')}</Th><Th><span className="sr-only">{t('catalog:details')}</span></Th></Tr></THead><TBody>
                {shown.map((model) => <ModelTableRow key={model.model} model={model} groups={groups} group={group} factor={factor} unit={unit} onOpen={() => patch({ model: model.model, tab: undefined }, false)} onExamples={() => patch({ model: model.model, tab: 'code' }, false)} {...compareProps(model)} />)}
              </TBody></Table> : <div className="grid grid-cols-1 gap-4 @min-[39rem]/catalog:grid-cols-2 @min-[58rem]/catalog:grid-cols-3">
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
      {selected && <ModelDetails key={selected.model} model={selected} groups={groups} group={group} factor={factor} unit={unit} tab={search.tab ?? 'details'} onTab={(tab) => patch({ tab: tab === 'code' ? 'code' : undefined })} onGroup={(group) => patch({ group: group || undefined })} onClose={() => patch({ model: undefined, tab: undefined })} />}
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
