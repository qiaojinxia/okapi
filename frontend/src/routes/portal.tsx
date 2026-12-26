import { Outlet, createFileRoute, redirect, useMatches, useRouterState } from '@tanstack/react-router'
import {
  FileText,
  FlaskConical,
  Gift,
  KeyRound,
  LayoutDashboard,
  Package,
  Receipt,
  ShieldCheck,
  SlidersHorizontal,
  Tags,
  Users,
  Wallet,
} from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Shell } from '@/components/layout'
import type { NavGroup } from '@/components/layout'
import { GuideContext } from '@/features/portal-guide/guide-state'
import type { GuideRequest } from '@/features/portal-guide/guide-state'
import { getKey, getLoginMode } from '@/lib/api'
import { useHasAdminPermission } from '@/hooks/use-auth'

// 接入引导抽屉只在用户主动点开时加载，不拖慢门户首屏。
const GuideDrawer = lazy(() =>
  import('@/features/portal-guide/GuideDrawer').then((mod) => ({ default: mod.GuideDrawer })),
)

export const Route = createFileRoute('/portal')({
  beforeLoad: () => {
    if (getKey() === null && getLoginMode() !== 'account') {
      throw redirect({ to: '/' })
    }
  },
  component: PortalLayout,
})

function PortalLayout() {
  const { t } = useTranslation()
  const fitViewport = useMatches({
    select: (matches) => matches.find((match) => match.staticData.fitViewport)?.staticData.fitViewport ?? false,
  })
  const hasAdmin = useHasAdminPermission()
  // 引导抽屉挂在外壳层：顶栏 ?、总览卡、密钥页都能打开同一个实例；
  // 点了抽屉里的深链（管理密钥 / 用量日志）即关，不然抽屉会盖在目标页上
  const [guide, setGuide] = useState<GuideRequest | null>(null)
  const [guideMounted, setGuideMounted] = useState(false)
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  useEffect(() => { setGuide(null) }, [pathname])
  const openGuide = useCallback((req?: GuideRequest) => {
    setGuideMounted(true)
    setGuide(req ?? {})
  }, [])
  const guideCtx = useMemo(() => ({ open: openGuide }), [openGuide])
  const handleHelp = useCallback(() => openGuide(), [openGuide])
  // 从接入到排查的常用入口相邻；账单、账号各成一组。
  const nav = useMemo<NavGroup[]>(() => [
    { items: [{ to: '/portal', label: t('portal:dashboard'), icon: LayoutDashboard }] },
    {
      title: t('portal:navUsage'),
      items: [
        { to: '/portal/keys', label: t('portal:keys'), icon: KeyRound },
        { to: '/portal/models', label: t('pricing:title'), icon: Tags },
        { to: '/portal/playground', label: t('portal:playgroundTitle'), icon: FlaskConical },
        { to: '/portal/logs', label: t('logs:title'), icon: FileText },
      ],
    },
    {
      title: t('portal:navBilling'),
      items: [
        { to: '/portal/topup', label: t('portal:topupNav'), icon: Wallet },
        { to: '/portal/plans', label: t('portal:plansNav'), icon: Package },
        { to: '/portal/ledger', label: t('portal:ledgerNav'), icon: Receipt },
        { to: '/portal/aff', label: t('portal:affNav'), icon: Gift },
      ],
    },
    {
      title: t('portal:navAccount'),
      items: [
        { to: '/portal/teams', label: t('team:nav'), icon: Users },
        { to: '/portal/security', label: t('security:nav'), icon: ShieldCheck },
      ],
    },
  ], [t])
  const workspace = useMemo(
    () => (hasAdmin ? { to: '/admin', label: t('common:admin'), icon: SlidersHorizontal } : undefined),
    [hasAdmin, t],
  )
  return (
    <GuideContext.Provider value={guideCtx}>
      <Shell
        fitViewport={fitViewport}
        nav={nav}
        workspace={workspace}
        onHelp={handleHelp}
      >
        <Outlet />
      </Shell>
      {guideMounted && (
        <Suspense fallback={null}>
          <GuideDrawer open={guide !== null} {...guide} onClose={() => setGuide(null)} />
        </Suspense>
      )}
    </GuideContext.Provider>
  )
}
