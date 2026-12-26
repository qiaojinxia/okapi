import { Navigate, Outlet, createFileRoute, redirect, useMatches } from '@tanstack/react-router'
import {
  Activity,
  BarChart3,
  Boxes,
  Coins,
  Gift,
  Globe,
  HeartPulse,
  History,
  KeyRound,
  Landmark,
  LayoutDashboard,
  Network,
  Package,
  Percent,
  ScrollText,
  Server,
  Settings,
  ShieldCheck,
  User,
  Users,
  Wrench,
} from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Shell } from '@/components/layout'
import type { NavGroup } from '@/components/layout'
import { useHasAdminPermission } from '@/hooks/use-auth'
import { getKey, getLoginMode } from '@/lib/api'
import { loadAdminCopy } from '@/lib/i18n'

export const Route = createFileRoute('/admin')({
  beforeLoad: async () => {
    if (getKey() === null && getLoginMode() !== 'account') {
      throw redirect({ to: '/' })
    }
    // admin 文案单独成块，到位前不渲染管理端（否则第一帧露出原始键）
    await loadAdminCopy()
  },
  component: AdminLayout,
})

function AdminLayout() {
  const { t } = useTranslation()
  const hasAdmin = useHasAdminPermission()
  // 哪些页面要撑满视口由叶子路由的 staticData 说了算（见 main.tsx 的类型声明）
  const fitViewport = useMatches({
    select: (matches) => matches.find((m) => m.staticData.fitViewport)?.staticData.fitViewport ?? false,
  })
  // 分组顺序即运维动线：先看总览 → 接入供应商 → 配模型价 → 管用户 → 看数 → 调系统
  const nav = useMemo<NavGroup[]>(() => [
    { items: [{ to: '/admin', label: t('admin:overview'), icon: LayoutDashboard }] },
    {
      title: t('admin:navSupply'),
      items: [
        { to: '/admin/channels', label: t('admin:channels'), icon: Server, permission: 'channel.read', allowOwnScope: true },
        { to: '/admin/pools', label: t('admin:poolsTitle'), icon: Network, permission: 'channel.read' },
        { to: '/admin/proxies', label: t('admin:proxiesTitle'), icon: Globe, permission: 'channel.read', allowOwnScope: true },
      ],
    },
    {
      title: t('admin:navPricing'),
      items: [
        { to: '/admin/pricing', label: t('admin:modelListTitle'), icon: Coins, permission: 'pricing.read' },
        { to: '/admin/groups', label: t('admin:groupsTitle'), icon: Boxes, permission: 'pricing.read' },
        { to: '/admin/rules', label: t('admin:rulesTitle'), icon: Percent, permission: 'pricing.read' },
      ],
    },
    {
      title: t('admin:navGrowth'),
      items: [
        { to: '/admin/plans', label: t('admin:planListTitle'), icon: Package, permission: 'pricing.read' },
        { to: '/admin/codes', label: t('admin:redeemNav'), icon: Gift, permission: 'pricing.read' },
      ],
    },
    {
      title: t('admin:navIdentity'),
      items: [
        { to: '/admin/users', label: t('admin:users'), icon: Users, permission: 'user.read' },
        { to: '/admin/roles', label: t('admin:rolesTitle'), icon: ShieldCheck, permission: 'role.manage' },
        { to: '/admin/keys', label: t('admin:keysNav'), icon: KeyRound, permission: 'user.read' },
      ],
    },
    {
      // 洞察按"谁在看、问什么"拆三页：产品视角问用量构成、运维视角问服务质量、
      // 财务视角问经营；此前七个页签挤在一页，三种人都要在里面找自己那一签
      title: t('admin:navInsight'),
      items: [
        { to: '/admin/stats', label: t('analytics:title'), icon: BarChart3, permission: 'billing.read' },
        { to: '/admin/quality', label: t('analytics:qualityTitle'), icon: HeartPulse, permission: 'billing.read' },
        { to: '/admin/revenue', label: t('analytics:revenueTitle'), icon: Landmark, permission: 'billing.read' },
        { to: '/admin/logs', label: t('admin:logsNav'), icon: ScrollText, permission: ['billing.read', 'conversation.read'] },
      ],
    },
    {
      title: t('admin:navSystem'),
      items: [
        { to: '/admin/settings', label: t('admin:settingsTitle'), icon: Settings, permission: 'settings.read' },
        { to: '/admin/monitor', label: t('monitor:title'), icon: Activity, permission: 'monitor.read' },
        { to: '/admin/ops', label: t('admin:opsTitle'), icon: Wrench, permission: ['settings.write', 'billing.read', 'billing.refund', 'channel.read'] },
        { to: '/admin/audit', label: t('admin:auditTitle'), icon: History, permission: 'audit.read' },
      ],
    },
  ], [t])
  const workspace = useMemo(
    () => ({ to: '/portal', label: t('common:portal'), icon: User }),
    [t],
  )
  // 没有任何管理权限的账号不进后台外壳，回门户：接口本就 403（真正的拦截在后端），
  // 这里只是别让人对着一屏报错，与导航按权限点隐藏入口同一口径
  if (hasAdmin === false) {
    return <Navigate to="/portal" replace />
  }
  return (
    <Shell
      nav={nav}
      workspace={workspace}
      fitViewport={fitViewport}
    >
      <Outlet />
    </Shell>
  )
}
