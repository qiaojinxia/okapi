import { getRouteApi, Link } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Settings, Upload } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProxyTab } from '@/routes/admin.proxies'
import { Button, buttonVariants } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { usePermission } from '@/hooks/use-auth'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { invalidateEgress } from '@/lib/invalidate'
import { GroupDrawer } from './GroupDrawer'
import { GroupList } from './GroupList'
import { ImportWorkspace } from './ImportDrawer'
import { ProxyList } from './ProxyList'
import { useReportToast } from './report'
import { TrafficPanel } from './TrafficPanel'
import type { ProxyGroupRow } from './types'

const routeApi = getRouteApi('/admin/proxies')

export function ProxiesPage() {
  const { t } = useTranslation()
  const can = usePermission()
  const writable = can('channel.write')
  const queryClient = useQueryClient()
  const report = useReportToast()
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()
  const tab = search.tab ?? 'proxies'
  const pages = useRef<Partial<Record<ProxyTab, number>>>({})
  const task = useWorkspaceEditor<ProxyGroupRow | undefined>()
  const { editor } = task
  const [importMode, setImportMode] = useState<'closed' | 'open' | 'hidden'>('closed')
  const returnTab = useRef<ProxyTab>(tab)
  const [importDirty, setImportDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const view = importMode === 'open' ? 'import' : task.visible ? 'edit' : tab
  const inWorkspace = view === 'import' || view === 'edit'
  const select = (next: string) => {
    if (busy) return
    if (next === 'import') returnTab.current = tab === 'traffic' ? 'proxies' : tab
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
      <PageHeader title={t('admin:proxiesTitle')} description={inWorkspace ? undefined : t('admin:proxiesDesc')}
        className={inWorkspace ? 'flex-row items-center justify-between gap-2' : undefined}
        action={inWorkspace ? <Button variant="outline" disabled={busy} onClick={() => select(view === 'edit' ? 'groups' : returnTab.current)}>
          <ArrowLeft aria-hidden className="size-4" />{t('admin:workspaceBack')}
        </Button> : can('settings.read') ? (
          <Link to="/admin/settings" search={{ tab: 'egress' }} className={buttonVariants({ variant: 'outline' })}>
            <Settings aria-hidden className="size-4" />{t('admin:egressSettingsLink')}
          </Link>
        ) : undefined} />
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty || importDirty || busy} />
      <Tabs id="proxy-tabs" variant="underline" ariaLabel={t('admin:proxiesTitle')} active={view} onChange={select}
        items={[
          { id: 'proxies', label: t('admin:proxiesTab'), panelId: tab === 'proxies' ? 'proxy-list' : undefined },
          { id: 'groups', label: t('admin:proxyGroupsTab'), panelId: tab === 'groups' ? 'proxy-groups' : undefined },
          { id: 'traffic', label: t('admin:proxyTrafficTab'), panelId: tab === 'traffic' ? 'proxy-traffic' : undefined },
          ...(writable ? [{ id: 'import', icon: Upload, label: t('admin:proxyImport'), dirty: importDirty,
            panelId: importMode === 'closed' ? undefined : 'proxy-import' }] : []),
          ...(editor && !editor.quick ? [{ id: 'edit', panelId: 'proxy-group-edit', dirty: task.dirty,
            label: editor.item ? t('admin:proxyGroupEdit', { name: editor.item.name }) : t('admin:proxyGroupCreate') }] : []),
        ]} />
      {tab === 'proxies' && <TabPanel id="proxy-list" labelledBy="proxy-tabs-proxies" active={view === 'proxies'} className="list-page-section">
        <ProxyList onImport={() => select('import')} />
      </TabPanel>}
      {tab === 'groups' && <TabPanel id="proxy-groups" labelledBy="proxy-tabs-groups" active={view === 'groups'} className="list-page-section">
        <GroupList onOpen={openGroup} draftCode={task.dirty ? editor?.item?.code : undefined}
          onDeleted={code => { if (editor?.item?.code === code) task.finish() }} />
      </TabPanel>}
      {tab === 'traffic' && <TabPanel id="proxy-traffic" labelledBy="proxy-tabs-traffic" active={view === 'traffic'} className="list-page-section overflow-y-auto">
        <TrafficPanel />
      </TabPanel>}
      {writable && importMode !== 'closed' && <ImportWorkspace active={view === 'import'} onDirtyChange={setImportDirty}
        onBusyChange={setBusy} draftGroup={task.dirty ? editor?.item?.code : undefined}
        onClose={() => { setImportMode('closed'); setImportDirty(false) }}
        onDone={code => {
          if (code && code === editor?.item?.code) task.finish()
          void invalidateEgress(queryClient)
        }} />}
      {writable && editor && <GroupDrawer key={editor.key} group={editor.item} quick={editor.quick} active={view === 'edit'}
        onDirtyChange={task.setDirty} onBusyChange={setBusy} onExpand={task.expand} onClose={task.finish}
        onCancel={() => task.discard(task.finish)} onDone={result => { report(result); void invalidateEgress(queryClient) }} />}
    </div>
  )
}
