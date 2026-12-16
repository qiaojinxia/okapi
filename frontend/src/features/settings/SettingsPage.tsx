import { getRouteApi } from '@tanstack/react-router'
import { Bell, Bot, Clock, Coins, CreditCard, Globe, Mail, Megaphone, ShieldAlert, ShieldCheck, SlidersHorizontal, UserPlus } from 'lucide-react'
import { Suspense, lazy, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { PageHeader } from '@/components/ui/page'
import { LoadingState } from '@/components/ui/state'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { usePermission } from '@/hooks/use-auth'
import { useMediaQuery } from '@/hooks/use-media-query'
import { SETTINGS_TABS } from '@/features/settings/setting-catalog'
import type { SettingsSection, SettingsTab } from '@/features/settings/setting-catalog'

const RegistrationCard = lazy(() => import('@/features/settings/RegistrationCard').then((m) => ({ default: m.RegistrationCard })))
const CheckinCard = lazy(() => import('@/features/settings/CheckinCard').then((m) => ({ default: m.CheckinCard })))
const PaymentCard = lazy(() => import('@/features/settings/PaymentCard').then((m) => ({ default: m.PaymentCard })))
const NoticeCard = lazy(() => import('@/features/settings/NoticeCard').then((m) => ({ default: m.NoticeCard })))
const NotifyCard = lazy(() => import('@/features/settings/NotifyCard').then((m) => ({ default: m.NotifyCard })))
const SmtpCard = lazy(() => import('@/features/settings/SmtpCard').then((m) => ({ default: m.SmtpCard })))
const PrivacyCard = lazy(() => import('@/features/settings/PrivacyCard').then((m) => ({ default: m.PrivacyCard })))
const ContentFilterCard = lazy(() => import('@/features/settings/ContentFilterCard').then((m) => ({ default: m.ContentFilterCard })))
const TimezoneCard = lazy(() => import('@/features/settings/TimezoneCard').then((m) => ({ default: m.TimezoneCard })))
const DisplayCard = lazy(() => import('@/features/settings/DisplayCard').then((m) => ({ default: m.DisplayCard })))
const McpSettings = lazy(() => import('@/features/settings/McpSettings').then((m) => ({ default: m.McpSettings })))
const EgressSettings = lazy(() => import('@/features/settings/EgressSettings').then((m) => ({ default: m.EgressSettings })))
const SettingsCard = lazy(() => import('@/features/settings/SettingsKeyValues').then((m) => ({ default: m.SettingsCard })))

const routeApi = getRouteApi('/admin/settings')

/// 系统设置页：只放配置，不放会改动既有数据的动作（退款、留存清理在 /admin/ops）。
/// 常用表单在前，全量键值配置收在高级设置。访问过的面板保留草稿，切签不丢输入。
/// 当前页签在 URL（`?tab=`，缺省为注册与风控），别的页可以直达某个页签。
export function SettingsPage() {
  const { t } = useTranslation()
  const can = usePermission()
  const canWrite = can('settings.write')
  const narrow = useMediaQuery('(width < 48rem)')
  const search = routeApi.useSearch(), navigate = routeApi.useNavigate()
  const tab: SettingsTab = search.tab ?? 'registration'
  const setTab = (next: SettingsTab) => {
    void navigate({ search: next === 'registration' ? {} : { tab: next } })
  }
  const focusSection = useRef<SettingsSection | null>(null)
  const openSection = (section: SettingsSection) => {
    focusSection.current = section
    setTab(section)
  }
  useEffect(() => {
    if (focusSection.current !== tab) return
    focusSection.current = null
    document.getElementById(`settings-tabs-${tab}`)?.focus({ preventScroll: true })
    document.getElementById('settings-tabs')?.scrollIntoView({ block: 'start' })
  }, [tab])

  const items = [
    { id: 'registration', label: t('admin:regTitle'), icon: UserPlus, groupLabel: t('admin:settingsPeople') },
    { id: 'privacy', label: t('admin:privacyTitle'), icon: ShieldCheck },
    { id: 'compliance', label: t('admin:contentFilterTab'), icon: ShieldAlert },
    { id: 'notice', label: t('admin:noticeTitle'), icon: Megaphone, groupLabel: t('admin:settingsMessages') },
    { id: 'notify', label: t('admin:notify'), icon: Bell },
    { id: 'smtp', label: t('admin:smtpTitle'), icon: Mail },
    { id: 'payment', label: t('admin:paymentTab'), icon: CreditCard, groupLabel: t('admin:settingsBusiness') },
    { id: 'timezone', label: t('analytics:tzTab'), icon: Clock },
    { id: 'display', label: t('admin:displayTab'), icon: Coins },
    { id: 'ai', label: t('admin:mcpTitle'), icon: Bot, groupLabel: t('admin:settingsServices') },
    { id: 'egress', label: t('admin:proxiesTitle'), icon: Globe },
    { id: 'values', label: t('admin:settingAdvanced'), icon: SlidersHorizontal },
  ]
  const panels = {
    registration: (
      <div className="flex flex-col gap-4">
        <RegistrationCard />
        <CheckinCard />
      </div>
    ),
    payment: <PaymentCard />,
    notice: <NoticeCard />,
    notify: <NotifyCard />,
    smtp: <SmtpCard />,
    privacy: <PrivacyCard />,
    compliance: <ContentFilterCard />,
    timezone: <TimezoneCard />,
    display: <DisplayCard />,
    ai: <McpSettings />,
    egress: <EgressSettings />,
    values: <SettingsCard onOpenSection={openSection} />,
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <PageHeader compact title={t('admin:settingsTitle')} description={canWrite ? t('admin:settingsHint') : undefined} />
      {!canWrite && <Alert tone="info">{t('common:readOnlyHint')}</Alert>}
      <Tabs
        id="settings-tabs"
        className={narrow
          ? 'scroll-mt-20 [&_[role=tab]]:px-2.5 [&_[role=tab]]:text-[13px]'
          : 'scroll-mt-20 [&_[role=tablist]]:grid [&_[role=tablist]]:grid-flow-col [&_[role=tablist]]:auto-cols-[minmax(max-content,1fr)] [&_[role=tablist]]:grid-rows-[auto_repeat(3,1fr)] [&_[role=tablist]]:gap-x-2 [&_[role=tablist]]:gap-y-0 [&_[role=tablist]]:rounded-xl [&_[role=tablist]]:border [&_[role=tablist]]:bg-card [&_[role=tablist]]:p-1.5 [&_[role=tab]]:px-2.5 [&_[role=tab]]:py-1.5 [&_[role=tab]]:text-[13px] [&_[aria-selected=true]]:bg-primary-subtle'}
        ariaLabel={t('admin:settingsTitle')}
        variant="underline"
        items={items.map(item => ({ ...item, groupLabel: narrow ? undefined : item.groupLabel, icon: narrow ? undefined : item.icon, panelId: `settings-panel-${item.id}` }))}
        active={tab}
        onChange={(id) => setTab(id as SettingsTab)}
      />
      {SETTINGS_TABS.map((id) => (
        <TabPanel key={id} id={`settings-panel-${id}`} labelledBy={`settings-tabs-${id}`} active={tab === id}>
          <Suspense fallback={<LoadingState />}>
            {panels[id]}
          </Suspense>
        </TabPanel>
      ))}
    </div>
  )
}
