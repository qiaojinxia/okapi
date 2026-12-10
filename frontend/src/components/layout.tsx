import { Link, useMatches, useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  ChevronRight,
  CircleHelp,
  Languages,
  LogOut,
  Menu as MenuIcon,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Sun,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { BrandLockup } from '@/components/brand'
import { NoticeCenter } from '@/components/notice-center'
import { PoweredBy } from '@/components/powered-by'
import { NavLink, SidebarNav } from '@/components/sidebar-nav'
import type { NavGroup, NavItem } from '@/components/sidebar-nav'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Menu, MenuItem, MenuLabel } from '@/components/ui/menu'
import { Tooltip } from '@/components/ui/tooltip'
import { useMe, usePermission } from '@/hooks/use-auth'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useModalFocus } from '@/hooks/use-modal-focus'
import { toast } from '@/components/ui/toast'
import { apiFetch, clearKey, registerAuthExpired } from '@/lib/api'
import { switchLanguage } from '@/lib/i18n'
import { readLocal, rememberLocal } from '@/lib/storage'
import { formatMoney } from '@/lib/money'
import { useTheme } from '@/lib/theme'
import { AnimatePresence, useIsPresent } from 'motion/react'
import * as m from 'motion/react-m'
import { OVERLAY_ENTER, OVERLAY_EXIT } from '@/lib/motion'
import { roleLabel } from '@/lib/roles'
import { cn } from '@/lib/utils'

export type { NavItem, NavGroup } from '@/components/sidebar-nav'

const SIDEBAR_STORAGE = 'okapi.sidebar'

function MobileScrim({ onClose }: { onClose: () => void }) {
  const isPresent = useIsPresent()
  return (
    <m.div
      aria-hidden
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: OVERLAY_ENTER }}
      exit={{ opacity: 0, transition: OVERLAY_EXIT }}
      className={cn(
        'fixed inset-0 z-30 bg-scrim backdrop-blur-[2px] md:hidden',
        !isPresent && 'pointer-events-none',
      )}
      onClick={onClose}
    />
  )
}

function loadCollapsed(): boolean | null {
  const saved = readLocal(SIDEBAR_STORAGE)
  return saved === 'rail' ? true : saved === 'full' ? false : null
}

/// 三区布局：左侧分组导航 + 顶部栏（当前页标题 / 身份 / 工具）+ 内容区。
///
/// 侧栏在窄屏折叠为抽屉（`md` 断点）——中转后台常在手机上临时处置渠道故障，
/// 折叠比横向滚动可用得多；抽屉展开时铺一层遮罩，点击即关。
/// 桌面端可收成图标栏（记忆到 localStorage）：宽表格的页面（日志/渠道）多出的
/// 190px 正好少一次横向滚动。
export function Shell({ nav: rawNav, workspace, children, fitViewport = false, onHelp }: {
  nav: NavGroup[]
  workspace?: NavItem
  children: React.ReactNode
  /// 表格工作区由内容区内部分配高度，页头、筛选和分页保持在视口内；`'desktop'` 表示仅桌面端锁高、移动端自然滚动。
  fitViewport?: boolean | 'desktop'
  /// 顶栏常驻的"新手引导"入口（门户传入；管理端没有）。
  onHelp?: () => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [collapsedPref, setCollapsedPref] = useState(loadCollapsed)
  const desktop = useMediaQuery('(min-width: 768px)')
  const wideDesktop = useMediaQuery('(min-width: 1280px)')
  // 图标栏只是桌面形态；移动端同一状态渲染成全宽抽屉
  // 未作选择时为小桌面让出内容空间；显式展开或收起后始终尊重该偏好。
  const rail = desktop && (collapsedPref ?? !wideDesktop)
  const router = useRouter()
  // 三个原始值各订阅一次：路由状态在一次切页里会变十几次，返回对象的 selector 每次都是新引用，
  // 整个外壳（侧栏 / 顶栏）跟着重渲染；原始值没变就不渲染。
  const pathname = useRouterState({ select: (s) => s.resolvedLocation?.pathname ?? s.location.pathname })
  const pendingPathname = useRouterState({
    select: (s) => {
      const resolved = s.resolvedLocation?.pathname ?? s.location.pathname
      return s.status === 'pending' && s.location.pathname !== resolved ? s.location.pathname : null
    },
  })
  const navigating = useRouterState({ select: (s) => s.status === 'pending' })
  // 入场动画的 key 跟着「正在渲染的叶子路由」走，而不是 resolvedLocation：路由库先把新页面渲染出来，
  // 之后才更新 resolvedLocation，按后者做 key 会让新页面刚挂上就被拆掉重挂一遍。
  const pageKey = useMatches({ select: (matches) => matches[matches.length - 1]?.pathname ?? '' })
  const can = usePermission()
  const panel = useRef<HTMLElement>(null)
  const mobileOpen = open && !desktop
  useModalFocus(mobileOpen, panel, undefined, () => setOpen(false))
  const navigate = useNavigate()

  // 当前登录用的 key 失效了（在别处被删除 / 停用 / 过期）：清掉本地 key 回登录页并说明原因
  useEffect(() => registerAuthExpired(() => {
    clearKey()
    toast.error(t('common:loginKeyRevoked'))
    void navigate({ to: '/' })
  }), [navigate, t])


  const toggleCollapsed = () => {
    const next = !rail
    rememberLocal(SIDEBAR_STORAGE, next ? 'rail' : 'full')
    setCollapsedPref(next)
  }

  // 换页即关移动端抽屉
  useEffect(() => {
    setOpen(false)
  }, [pathname, desktop])

  // 按权限裁剪导航；整组被裁空时连小标题一起去掉，避免留下空标题
  const nav = rawNav
    .map((g) => ({
      ...g,
      items: g.items.filter((i) => i.permission === undefined || can(i.permission)),
    }))
    .filter((g) => g.items.length > 0)

  // 首屏稳定空闲后静默预热当前工作区侧栏路由的 JS chunk（路由无 loader，不触发任何后端请求），
  // 让后续点击侧栏切换页面零下载等待。一次只预热一个、每个之间再等一次空闲：
  // 一口气全拉会在用户刚开始操作时连着解析执行两百多 KB，滚动和点击都会卡一下。
  // 省流量模式不预热，悬停时的 intent 预加载照常。
  const navTargetsKey = nav.flatMap((g) => g.items.map((i) => i.to)).join('|')
  useEffect(() => {
    const targets = navTargetsKey ? navTargetsKey.split('|').filter((to) => to !== router.latestLocation.pathname) : []
    const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true
    if (targets.length === 0 || saveData) return undefined
    let cancelled = false
    const idle = (fn: () => void) => {
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(fn, { timeout: 3000 })
      else window.setTimeout(fn, 200)
    }
    const warm = (index: number) => {
      if (cancelled || index >= targets.length) return
      void router.preloadRoute({ to: targets[index] })
        .catch(() => undefined)
        .finally(() => idle(() => warm(index + 1)))
    }
    const timer = window.setTimeout(() => idle(() => warm(0)), 1500)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [navTargetsKey, router])

  // 当前页标题：切页中优先响应目标路径，减少等待迟滞；取最长匹配，避免 /admin 抢走 /admin/channels
  const activePath = pendingPathname ?? pathname
  const current = nav
    .flatMap((g) => g.items)
    .filter((i) => activePath === i.to || activePath.startsWith(`${i.to}/`))
    .sort((a, b) => b.to.length - a.to.length)[0]
  const pageTitle = activePath === '/portal/profile' ? t('profile:title') : current?.label ?? ''
  const workspaceLabel = activePath.startsWith('/admin') ? t('common:admin') : t('common:portal')

  useEffect(() => {
    document.title = pageTitle ? `${pageTitle} · Okapi` : 'Okapi'
  }, [pageTitle])

  const fitActive = fitViewport === true || fitViewport === 'desktop'

  return (
    <div
      data-fit-viewport={fitViewport === 'desktop' ? 'desktop' : fitViewport ? 'all' : undefined}
      className={cn(
        'flex min-h-dvh bg-background',
        fitViewport === true && 'h-dvh',
        fitViewport === 'desktop' && 'md:h-dvh',
      )}
    >
      <a
        href="#main-content"
        className="sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:w-auto focus:rounded-md focus:bg-primary focus:p-3 focus:text-primary-foreground focus:not-sr-only"
        inert={mobileOpen}
      >
        {t('common:skipToContent')}
      </a>
      <AnimatePresence>
        {mobileOpen && <MobileScrim key="mobile-nav-scrim" onClose={() => setOpen(false)} />}
      </AnimatePresence>

      <aside
        id="app-navigation"
        ref={panel}
        role={mobileOpen ? 'dialog' : undefined}
        aria-modal={mobileOpen || undefined}
        aria-label={t('common:navigation')}
        aria-hidden={!desktop && !open || undefined}
        inert={!desktop && !open}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && mobileOpen) {
            e.preventDefault()
            e.stopPropagation()
            setOpen(false)
          }
        }}
        className={cn(
          'fixed inset-y-0 left-0 z-30 flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground',
          'transition-[transform,width] duration-250 ease-[cubic-bezier(0.2,0,0,1)] md:sticky md:top-0 md:h-dvh md:translate-x-0',
          rail ? 'w-[68px]' : 'w-72 max-w-[calc(100dvw-3rem)] md:w-64',
          open ? 'translate-x-0 shadow-drawer' : '-translate-x-full',
        )}
      >
        <div
          className={cn(
            'flex h-14 shrink-0 items-center border-b border-sidebar-border',
            rail ? 'justify-center' : 'justify-between pr-2 pl-4',
          )}
        >
          <Link
            to={nav[0]?.items[0]?.to ?? '/'}
            onClick={() => setOpen(false)}
            className="rounded-md outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
          >
            <BrandLockup compact={rail} />
          </Link>
          <Button
            variant="ghost"
            size="icon"
            className="h-11 w-11 md:hidden"
            aria-label={t('common:closeNav')}
            onClick={() => setOpen(false)}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <SidebarNav
          pathname={pathname}
          pendingPathname={pendingPathname}
          nav={nav}
          rail={rail}
          onExpand={toggleCollapsed}
          onNavigate={() => setOpen(false)}
        />

        {workspace && (workspace.permission === undefined || can(workspace.permission)) && (
          <div className={cn('shrink-0 border-t border-sidebar-border py-2', rail ? 'px-2.5' : 'px-3')}>
            {!rail && <p className="px-3 pb-1 text-[11.5px] font-medium text-muted-foreground">{t('common:switchWorkspace')}</p>}
            <NavLink item={workspace} rail={rail} onClick={() => setOpen(false)} />
          </div>
        )}
        <SidebarFooter rail={rail} onNavigate={() => setOpen(false)} />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col" inert={mobileOpen}>
        <TopBar
          workspaceLabel={workspaceLabel}
          title={pageTitle}
          navOpen={mobileOpen}
          navigating={navigating}
          onOpenNav={() => setOpen(true)}
          collapsed={rail}
          onToggleNav={toggleCollapsed}
          onHelp={onHelp}
        />
        <main id="main-content" tabIndex={-1} className={cn('flex flex-1 flex-col scroll-mt-16 px-4 py-5 outline-none sm:px-6 lg:px-8', fitActive && 'min-h-0')}>
          <div className={cn('mx-auto flex w-full max-w-[1600px] flex-col gap-4', fitActive && 'min-h-0 flex-1 [&>*]:shrink-0')}>
            {/* 仅换页时重播入场过渡：同页筛选 / 分页 / 切参数不重播 */}
            <div key={pageKey} className={cn('animate-page-enter', fitActive && 'min-h-0 flex-1')}>
              {children}
            </div>
          </div>
          {/* 署名落在 main 底部留白里：零高度锚点 + 绝对定位，不占布局高度——满屏页按视口精确分高，多一行就撑出屏幕。
              mt-auto 把锚点推到 main 底边：内容短的页面也贴在视口底部，每页同一位置；长页面在内容末尾。 */}
          <div className="relative mt-auto h-0 shrink-0">
            <PoweredBy className="absolute inset-x-0 top-1 text-center text-[11px] leading-3" />
          </div>
        </main>
      </div>
    </div>
  )
}

/// 侧栏最底部的身份卡即个人中心入口；折叠与移动端保留相同可访问名称。
function SidebarFooter({ rail, onNavigate }: { rail: boolean; onNavigate: () => void }) {
  const { t } = useTranslation()
  const me = useMe()
  if (!me.data) return null
  const role = roleLabel(me.data.role, t)
  const initial = role.slice(0, 1).toUpperCase()
  const identity = `${me.data.username ? `${me.data.username} ` : ''}#${me.data.user_id}`
  return (
    <div className="shrink-0 border-t border-sidebar-border p-2">
      <Tooltip content={rail ? t('profile:title') : ''} className="flex w-full">
        <Link
          to="/portal/profile"
          aria-label={t('profile:title')}
          onClick={onNavigate}
          activeProps={{ className: 'bg-primary-soft text-primary-ink', 'aria-current': 'page' }}
          className={cn('group flex min-h-12 w-full items-center gap-3 rounded-lg outline-none transition-[color,background-color,border-color] hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70', rail ? 'justify-center' : 'px-2 py-2')}
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xs font-semibold text-primary-ink ring-1 ring-inset ring-primary-soft-border">
            {initial}
          </span>
          {!rail && (
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-sm font-medium">{t('profile:title')}</span>
              <span className="truncate text-xs text-muted-foreground" title={`${identity} · ${me.data.group}`}>
                {identity} · {me.data.group}
              </span>
            </div>
          )}
          {!rail && <ChevronRight className="ml-auto h-4 w-4 shrink-0 text-muted-foreground/75 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground" />}
        </Link>
      </Tooltip>
    </div>
  )
}

/// 顶部栏：左侧当前页标题（窄屏兼作抽屉入口），右侧身份与全局开关。
///
/// 身份区展示余额与分组：中转后台最常被问的两个问题就是"我还有多少钱"和
/// "我在哪个价格组"，放在常驻位置省掉一次跳转。
/// 侧栏收放也在这里：窄屏是抽屉菜单，桌面是收起/展开切换——同一位置一个按钮
/// 只随断点换职责，比塞在侧栏底部更符合"控制不在它所控制的东西里面"的直觉。
function TopBar({ workspaceLabel, title, navOpen, navigating, onOpenNav, collapsed, onToggleNav, onHelp }: {
  workspaceLabel: string
  title: string
  navOpen: boolean
  navigating: boolean
  onOpenNav: () => void
  collapsed: boolean
  onToggleNav: () => void
  onHelp?: () => void
}) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const me = useMe()
  const theme = useTheme()

  // 邮箱密码登录会在服务端建 Redis session（Team / TOTP 等页面靠它鉴权）。
  // 只清本地 key 会留下有效 session，共享设备上下一个人仍能操作那些页面——
  // 故先请服务端清 session，再清本地。服务端清理失败不阻塞本地登出。
  const logout = () => {
    void apiFetch('/auth/logout', { method: 'POST', body: {} })
      .catch(() => undefined)
      .finally(() => {
        clearKey()
        void navigate({ to: '/' })
      })
  }

  const ThemeIcon =
    theme.preference === 'system' ? Monitor : theme.resolved === 'dark' ? Moon : Sun
  const check = (on: boolean) => (on ? '✓' : undefined)

  return (
    <header className="sticky top-0 z-20 flex min-h-14 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-background px-4 py-1 sm:px-6 lg:px-8">
      {navigating && (
        <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden">
          <span className="block h-full w-1/2 rounded-full bg-primary/65 animate-nav-progress" />
        </span>
      )}
      <Button
        variant="ghost"
        size="icon"
        className="-ml-2 h-11 w-11 md:hidden"
        aria-label={t('common:openNav')}
        aria-controls="app-navigation"
        aria-expanded={navOpen}
        onClick={onOpenNav}
      >
        <MenuIcon className="h-4.5 w-4.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="-ml-2 hidden h-9 w-9 text-muted-foreground hover:text-foreground md:inline-flex"
        aria-label={collapsed ? t('common:expandNav') : t('common:collapseNav')}
        aria-controls="app-navigation"
        onClick={onToggleNav}
      >
        {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
      </Button>
      {/* 顶栏以「空间 / 当前页」面包屑标明上下文，避免与页内 H1 机械重复同一标题 */}
      <p key={title} className="flex min-w-0 flex-1 items-center gap-1.5 text-sm animate-fade-in">
        <span className="hidden shrink-0 font-normal text-muted-foreground sm:inline">{workspaceLabel}</span>
        {title && <span aria-hidden className="hidden shrink-0 text-muted-foreground/45 sm:inline">/</span>}
        <span className="truncate font-semibold text-foreground">{title}</span>
      </p>

      {me.data && (
        <div className="hidden min-w-0 flex-wrap items-center gap-1.5 sm:flex">
          <Link to="/portal/topup" className="inline-flex rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
            <Badge variant="outline" className="h-7 gap-1.5 bg-card px-2.5 font-medium shadow-xs tabular-nums transition-[border-color] duration-150 hover:border-primary/40">
              <span className="font-normal text-muted-foreground">{t('common:balance')}</span>{' '}
              <span className="font-semibold text-foreground">{formatMoney(me.data.balance_micro, i18n.language)}</span>
            </Badge>
          </Link>
          {me.data.subscription_until_unix > 0 && (
            <Link to="/portal/plans" className="inline-flex rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
              <Badge variant="info" className="h-7 px-2.5 font-medium tabular-nums transition-opacity hover:opacity-85">
                {t('portal:topBarSubQuota', { amount: formatMoney(me.data.subscription_remaining_micro, i18n.language) })}
              </Badge>
            </Link>
          )}
          <Link
            to="/portal/models"
            search={{ group: me.data.group, available: true }}
            className="inline-flex rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
          >
            <Badge variant="muted" className="h-7 px-2.5 font-mono text-[11px] transition-[color] duration-150 hover:text-foreground">
              {me.data.group}
            </Badge>
          </Link>
        </div>
      )}

      <span className="mx-1 hidden h-5 w-px bg-border sm:block" aria-hidden />

      {/* 站点公告：有已发布的才出现，没看过的亮红点 */}
      <NoticeCenter />

      {/* 新手引导常驻顶栏：总览卡关掉之后，"Base URL 填什么"这类问题仍要有地方查 */}
      {onHelp && (
        <Tooltip content={t('common:guide')} side="bottom">
          <Button variant="ghost" size="icon" className="h-11 w-11 text-muted-foreground hover:text-foreground md:h-9 md:w-9" onClick={onHelp} aria-label={t('common:guide')}>
            <CircleHelp className="h-4 w-4" />
          </Button>
        </Tooltip>
      )}

      <Menu
        align="end"
        className="min-w-44"
        trigger={
          <Button variant="ghost" size="icon" className="h-11 w-11 text-muted-foreground hover:text-foreground md:h-9 md:w-9" aria-label={t('common:language')}>
            <Languages className="h-4 w-4" />
          </Button>
        }
      >
        <MenuLabel>{t('common:language')}</MenuLabel>
        <MenuItem onSelect={() => void switchLanguage('zh-CN')} trailing={check(i18n.language === 'zh-CN')}>
          {t('common:langZh')}
        </MenuItem>
        <MenuItem onSelect={() => void switchLanguage('en')} trailing={check(i18n.language === 'en')}>
          {t('common:langEn')}
        </MenuItem>
      </Menu>

      <Menu
        align="end"
        className="min-w-44"
        trigger={
          <Button variant="ghost" size="icon" className="h-11 w-11 text-muted-foreground hover:text-foreground md:h-9 md:w-9" aria-label={t('common:theme')}>
            <ThemeIcon className="h-4 w-4" />
          </Button>
        }
      >
        <MenuLabel>{t('common:theme')}</MenuLabel>
        <MenuItem icon={Sun} onSelect={() => theme.setPreference('light')} trailing={check(theme.preference === 'light')}>
          {t('common:themeLight')}
        </MenuItem>
        <MenuItem icon={Moon} onSelect={() => theme.setPreference('dark')} trailing={check(theme.preference === 'dark')}>
          {t('common:themeDark')}
        </MenuItem>
        <MenuItem icon={Monitor} onSelect={() => theme.setPreference('system')} trailing={check(theme.preference === 'system')}>
          {t('common:themeSystem')}
        </MenuItem>
      </Menu>

      <span className="mx-0.5 hidden h-4 w-px bg-border/80 sm:block" aria-hidden />

      <Tooltip content={t('common:logout')} side="bottom">
        <Button variant="ghost" size="icon" className="h-11 w-11 text-muted-foreground hover:bg-destructive-soft hover:text-destructive-ink md:h-9 md:w-9" onClick={logout} aria-label={t('common:logout')}>
          <LogOut className="h-4 w-4" />
        </Button>
      </Tooltip>
    </header>
  )
}
