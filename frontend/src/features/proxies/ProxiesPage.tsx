import { getRouteApi, Link } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Settings, Upload } from 'lucide-react'
import { lazy, Suspense, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProxyTab } from '@/routes/admin.proxies'
import { Button, buttonVariants } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page'
import { LoadingState } from '@/components/ui/state'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { usePermission, usePermissionScope } from '@/hooks/use-auth'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { invalidateEgress } from '@/lib/invalidate'
import { GroupList } from './GroupList'
import { ProxyList } from './ProxyList'
import { useReportToast } from './report'
import { TrafficPanel } from './TrafficPanel'
import type { ProxyGroupRow } from './types'

const GroupDrawer = lazy(() =>
  import('./GroupDrawer').then((mod) => ({ default: mod.GroupDrawer })),
)
const ImportWorkspace = lazy(() =>
  import('./ImportDrawer').then((mod) => ({ default: mod.ImportWorkspace })),
)

const routeApi = getRouteApi('/admin/proxies')

export function ProxiesPage() {
  const { t } = useTranslation()
  const can = usePermission()
  const scope = usePermissionScope()
  const writable = scope('channel.write') !== 'denied'
  const queryClient = useQueryClient()
  const report = useReportToast()
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const tab = search.tab ?? 'proxies'
  const pages = useRef<Partial<Record<ProxyTab, number>>>({})
  const task = useWorkspaceEditor<ProxyGroupRow | undefined>()
  const { editor } = task
  const [importMode, setImportMode] = useState<'closed' | 'open' | 'hidden'>('closed')
  const [importDirty, setImportDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const view = importMode === 'open' ? 'import' : task.visible ? 'edit' : tab
  const inWorkspace = view === 'import' || view === 'edit'
  const select = (next: string) => {
    if (busy) return
    task.setVisible(next === 'edit')
    setImportMode(state => next === 'import' ? 'open' : state === 'closed' ? state : 'hidden')
    if (next === 'import') return
    const target = next === 'edit' ? 'groups' : next as ProxyTab
    if (target === tab) return
    pages.current[tab] = search.page
    void navigate({ search: prev => ({ ...prev, tab: target === 'proxies' ? undefined : target, page: pages.current[target] }), replace: true, resetScroll: false })
  }
  const openGroup = (group?: ProxyGroupRow, quick = false) => {
    if (editor && editor.item?.code === group?.code && (task.dirty || !quick)) {
      task.setVisible(true)
      return
    }
    task.start(group, quick)
  }
  return (
    <div className="list-page">
      <PageHeader compact title={t('admin:proxiesTitle')} description={inWorkspace ? undefined : t('admin:proxiesDesc')}
        className="max-lg:gap-2 max-lg:[&>div:first-child]:contents max-lg:[&_p]:order-last max-lg:[&_p]:w-full max-md:[&_a]:min-h-11 max-md:[&_button]:min-h-11"
        action={inWorkspace ? <Button variant="outline" disabled={busy} onClick={() => select(view === 'edit' ? 'groups' : tab)}>
          <ArrowLeft aria-hidden className="size-4" />{t(view === 'import' && tab === 'traffic' ? 'admin:proxyTrafficImportBack' : 'admin:workspaceBack')}
        </Button> : can('settings.read') ? (
          <Link to="/admin/settings" search={{ tab: 'egress' }} aria-label={t('admin:egressSettingsLink')}
            className={buttonVariants({ variant: 'outline', className: 'max-sm:px-3' })}>
            <Settings aria-hidden className="size-4" />
            <span className="sm:hidden">{t('admin:egressSettingsShort')}</span>
            <span className="max-sm:hidden">{t('admin:egressSettingsLink')}</span>
          </Link>
        ) : undefined} />
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty || importDirty || busy} />
      <Tabs id="proxy-tabs" variant="underline" ariaLabel={t('admin:proxiesTitle')} active={view} onChange={select}
        className="@container/tabs max-sm:[&_[role=tab]]:px-2 max-sm:[&_[role=tab]]:text-[13px] max-sm:[&_[role=tab]_svg]:hidden"
        items={[
          { id: 'proxies', label: t('admin:proxiesTab'), panelId: tab === 'proxies' ? 'proxy-list' : undefined },
          { id: 'groups', label: t('admin:proxyGroupsTab'), shortLabel: t('admin:proxyGroupsShort'), panelId: tab === 'groups' ? 'proxy-groups' : undefined },
          { id: 'traffic', label: t('admin:proxyTrafficTab'), panelId: tab === 'traffic' ? 'proxy-traffic' : undefined },
          ...(writable ? [{ id: 'import', icon: Upload, label: t('admin:proxyImport'), shortLabel: t('admin:proxyImportShort'), dirty: importDirty,
            panelId: importMode === 'closed' ? undefined : 'proxy-import' }] : []),
          ...(editor && !editor.quick ? [{ id: 'edit', panelId: 'proxy-group-edit', dirty: task.dirty,
            label: editor.item ? t('admin:proxyGroupEdit', { name: editor.item.name }) : t('admin:proxyGroupCreate') }] : []),
        ]} />
      {tab === 'proxies' && <TabPanel id="proxy-list" labelledBy="proxy-tabs-proxies" active={view === 'proxies'} className="list-page-section @container/egress">
        <ProxyList />
      </TabPanel>}
      {tab === 'groups' && <TabPanel id="proxy-groups" labelledBy="proxy-tabs-groups" active={view === 'groups'} className="list-page-section @container/egress">
        <GroupList onOpen={openGroup} draftCode={task.dirty ? editor?.item?.code : undefined}
          onDeleted={code => { if (editor?.item?.code === code) task.finish() }} />
      </TabPanel>}
      {tab === 'traffic' && <TabPanel id="proxy-traffic" labelledBy="proxy-tabs-traffic" active={view === 'traffic'} className="list-page-section overflow-y-auto">
        <TrafficPanel />
      </TabPanel>}
      {writable && importMode !== 'closed' && (
        <Suspense fallback={<LoadingState />}>
          <ImportWorkspace active={view === 'import'} onDirtyChange={setImportDirty}
            onBusyChange={setBusy} draftGroup={task.dirty ? editor?.item?.code : undefined}
            onClose={() => { setImportMode('closed'); setImportDirty(false) }}
            onDone={code => {
              if (code && code === editor?.item?.code) task.finish()
              void invalidateEgress(queryClient)
            }} />
        </Suspense>
      )}
      {writable && editor && (
        <Suspense fallback={editor.quick ? null : <LoadingState />}>
          <GroupDrawer key={editor.key} group={editor.item} quick={editor.quick} active={view === 'edit'}
            onDirtyChange={task.setDirty} onBusyChange={setBusy} onExpand={task.expand} onClose={task.finish}
            onCancel={() => task.discard(task.finish)} onDone={result => { report(result); void invalidateEgress(queryClient) }} />
        </Suspense>
      )}
    </div>
  )
}
