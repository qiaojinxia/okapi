import { getRouteApi } from '@tanstack/react-router'
import { Archive, Inbox, Scale, TrendingDown, Undo2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { OpsTab } from '@/routes/admin.ops'
import { DlqCard } from '@/features/ops/DlqCard'
import { MarginBreakerCard } from '@/features/ops/MarginBreakerCard'
import { PageHeader } from '@/components/ui/page'
import { ReconciliationCard } from '@/features/ops/ReconciliationCard'
import { RefundCard } from '@/features/ops/RefundCard'
import { RetentionCard } from '@/features/ops/RetentionCard'
import { Tabs } from '@/components/ui/tabs'
import { usePermission } from '@/hooks/use-auth'

const routeApi = getRouteApi('/admin/ops')

/// 运维操作页：会改动或删除既有数据的动作都在这里（退款冲销、死信处置、留存裁剪、毛利熔断）。
/// 纯配置项在 /admin/settings，看数在 /admin/stats——放一起会让人误点。
/// 每个动作各自页签：都是不可逆或改线上行为的操作，同屏堆多个提交按钮正是误点的温床。
export function OpsPage() {
  const { t } = useTranslation()
  const can = usePermission()
  const search = routeApi.useSearch()
  const navigate = routeApi.useNavigate()

  const allItems: { id: OpsTab; label: string; icon: typeof Undo2; allowed: boolean }[] = [
    { id: 'refund', label: t('admin:refundTitle'), icon: Undo2, allowed: can('billing.refund') },
    { id: 'dlq', label: t('admin:dlqTitle'), icon: Inbox, allowed: can('billing.read') },
    { id: 'reconciliation', label: t('admin:reconciliation'), icon: Scale, allowed: can('billing.read') },
    { id: 'retention', label: t('admin:retention'), icon: Archive, allowed: can('settings.write') },
    { id: 'margin', label: t('admin:marginBreakerTitle'), icon: TrendingDown, allowed: can('channel.read') },
  ]
  const items = allItems.filter((item) => item.allowed)
  const fallbackTab: OpsTab = items[0]?.id ?? 'refund'
  const tab: OpsTab = search.tab && items.some((item) => item.id === search.tab) ? search.tab : fallbackTab
  const setTab = (next: OpsTab) =>
    void navigate({ search: next === fallbackTab ? {} : { tab: next }, replace: true, resetScroll: false })

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <PageHeader compact title={t('admin:opsTitle')} description={t('admin:opsDesc')} />
      {items.length > 0 && (
        <Tabs id="ops-tabs" ariaLabel={t('admin:opsTitle')} variant="underline" items={items} active={tab} onChange={(id) => setTab(id as OpsTab)} />
      )}
      {tab === 'refund' && can('billing.refund') && <RefundCard />}
      {tab === 'dlq' && can('billing.read') && <DlqCard />}
      {tab === 'reconciliation' && can('billing.read') && <ReconciliationCard />}
      {tab === 'retention' && can('settings.write') && <RetentionCard />}
      {tab === 'margin' && can('channel.read') && <MarginBreakerCard />}
    </div>
  )
}
