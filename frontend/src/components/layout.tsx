import { Link, useMatches, useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  ChevronRight,
  CircleHelp,
  KeyRound,
  LogOut,
  Menu as MenuIcon,
  PanelLeftClose,
  PanelLeftOpen,
  Wallet,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { AppearanceControls } from '@/components/appearance-controls'
import { BrandLockup } from '@/components/brand'
import { NoticeCenter } from '@/components/notice-center'
import { PoweredBy } from '@/components/powered-by'
import { ACTIVE_NAV_CLASS, NavLink, SidebarNav } from '@/components/sidebar-nav'
import type { NavGroup, NavItem } from '@/components/sidebar-nav'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { isPinnedPortalKey, useMe, usePermissionScope } from '@/hooks/use-auth'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useModalFocus } from '@/hooks/use-modal-focus'
import { toast } from '@/components/ui/toast'
import { apiFetch, clearKey, registerAuthExpired } from '@/lib/api'
import { readLocal, rememberLocal } from '@/lib/storage'
import { formatMoney } from '@/lib/money'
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
        'fixed inset-0 z-30 bg-scrim md:hidden',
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

function observeLateTable(
  event: React.AnimationEvent<HTMLDivElement>,
  observerRef: React.MutableRefObject<MutationObserver | null>,
) {
  const { target, currentTarget, animationName } = event
  if (target !== currentTarget || animationName !== 'page-enter') return
  observerRef.current?.disconnect()
  observerRef.current = null
  const skeleton = currentTarget.querySelector(':is(.list-page, .list-page-section):not([hidden]) > [data-slot="table-skeleton"]')
  if (!skeleton?.parentElement) return
  const list = skeleton.parentElement
  // 只看骨架所在层；空态或报错也消耗这次入场机会，避免后续筛选补播。
  const observer = new MutationObserver(() => {
    if (skeleton.parentElement === list) return
    observer.disconnect()
    if (observerRef.current === observer) observerRef.current = null
    list.querySelector(':is(:scope, :scope > .list-page-section) > [data-slot="table-frame"][data-density]')
      ?.classList.add('motion-safe:animate-panel-enter')
  })
  observerRef.current = observer
  observer.observe(list, { childList: true })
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
  // 只订阅路径，不让同页筛选、分页的 pending 状态触发整个外壳重渲染。
  const pathname = useRouterState({ select: (s) => s.resolvedLocation?.pathname ?? s.location.pathname })
  const pendingPathname = useRouterState({
    select: (s) => {
      const resolved = s.resolvedLocation?.pathname ?? s.location.pathname
      return s.status === 'pending' && s.location.pathname !== resolved ? s.location.pathname : null
    },
  })
  // 入场动画的 key 跟着「正在渲染的叶子路由」走，而不是 resolvedLocation：路由库先把新页面渲染出来，
  // 之后才更新 resolvedLocation，按后者做 key 会让新页面刚挂上就被拆掉重挂一遍。
  const pageKey = useMatches({ select: (matches) => matches[matches.length - 1]?.pathname ?? '' })
  const initialPageKey = useRef<string | null>(pageKey)
  const animatePageEnter = initialPageKey.current !== pageKey
  const lateTableObserver = useRef<MutationObserver | null>(null)
  useEffect(() => {
    if (initialPageKey.current !== null && initialPageKey.current !== pageKey) {
      initialPageKey.current = null
    }
    return () => {
      lateTableObserver.current?.disconnect()
      lateTableObserver.current = null
    }
  }, [pageKey])
  const scope = usePermissionScope()
  const canAccess = (item: NavItem) => {
    if (item.permission === undefined) return true
    const list = Array.isArray(item.permission) ? item.permission : [item.permission]
    return list.some((p) => {
      const current = scope(p)
      return current === 'all' || (item.allowOwnScope === true && current === 'own')
    })
  }
  const panel = useRef<HTMLElement>(null)
  const mobileOpen = open && !desktop
  useModalFocus(mobileOpen, panel, undefined, () => setOpen(false))
  const navigate = useNavigate()

  // 当前登录用的 key 失效了（在别处被删除 / 停用 / 过期）：清掉本地 key 并尽量吊销 HttpOnly 会话 Cookie 后回登录页
  useEffect(() => registerAuthExpired(() => {
    clearKey()
    void fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined)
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
      items: g.items.filter(canAccess),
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
        'flex min-h-dvh bg-background md:@container/shell md:grid md:grid-cols-[auto_minmax(0,1fr)] md:overflow-x-clip',
        rail ? '[--nav-width:68px]' : '[--nav-width:16rem]',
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
          'fixed inset-y-0 left-0 z-30 flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar-panel text-sidebar-foreground',
          'w-72 max-w-[calc(100dvw-3rem)] transition-[translate] ease-[cubic-bezier(0.2,0,0,1)]',
          'md:sticky md:top-0 md:h-dvh md:w-[var(--nav-width)] md:translate-x-0 md:overflow-clip md:[&>*]:w-[calc(var(--nav-width)-1px)]',
          mobileOpen ? 'translate-x-0 shadow-drawer duration-250' : '-translate-x-full duration-180',
        )}
      >
        <div
          className={cn(
            'flex h-14 shrink-0 items-center border-b border-sidebar-border bg-background text-foreground',
            rail ? 'justify-center' : 'justify-between pr-2 pl-4',
          )}
        >
          <Link
            to={nav[0]?.items[0]?.to ?? '/'}
            aria-label={t('common:appName')}
            activeOptions={{ exact: true }}
            onClick={() => setOpen(false)}
            className="inline-flex rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
            <X aria-hidden className="size-5" />
          </Button>
        </div>

        <SidebarNav
          pathname={pathname}
          pendingPathname={pendingPathname}
          nav={nav}
          rail={rail}
          onNavigate={() => setOpen(false)}
        />

        <div className={cn('shrink-0 space-y-1.5 border-t border-sidebar-border py-2', rail ? 'px-2.5' : 'px-3')}>
          {workspace && canAccess(workspace) && (
            <div>
              {!rail && <p className="truncate px-3 pb-1 text-xs font-medium text-muted-foreground">{t('common:switchWorkspace')}</p>}
              <NavLink item={workspace} rail={rail} onClick={() => setOpen(false)} />
            </div>
          )}
          <div className="flex items-center gap-1">
            <SidebarFooter rail={rail} onNavigate={() => setOpen(false)} />
            {!desktop && <LogoutButton mobile />}
          </div>
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col" inert={mobileOpen}>
        <TopBar
          desktop={desktop}
          workspaceLabel={workspaceLabel}
          title={pageTitle}
          navOpen={mobileOpen}
          navigating={pendingPathname !== null}
          onOpenNav={() => setOpen(true)}
          collapsed={rail}
          onToggleNav={toggleCollapsed}
          onHelp={onHelp}
        />
        {/* 左缘随侧栏移动，表格和图表只按最终可用宽度排版一次。 */}
        <main id="main-content" tabIndex={-1} className={cn('flex flex-1 flex-col scroll-mt-16 px-4 py-5 outline-none sm:px-6 md:w-[calc(100cqw-var(--nav-width))] lg:px-8', fitActive && 'min-h-0')}>
          <div className={cn('mx-auto flex w-full max-w-[1600px] flex-col gap-4', fitActive && 'min-h-0 flex-1 [&>*]:shrink-0')}>
            <BindPasswordBanner pathname={pathname} />
            {/* 仅换页时重播入场过渡：同页筛选 / 分页 / 切参数不重播 */}
            <div
              key={pageKey}
              className={cn(animatePageEnter && 'motion-safe:animate-page-enter', fitActive && 'min-h-0 flex-1')}
              onAnimationEnd={(event) => observeLateTable(event, lateTableObserver)}
            >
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

function BindPasswordBanner({ pathname }: { pathname: string }) {
  const { t } = useTranslation()
  const me = useMe()
  const [dismissed, setDismissed] = useState(false)
  if (
    dismissed ||
    pathname === '/portal/security' ||
    me.data?.has_password !== false ||
    isPinnedPortalKey(me.data)
  ) {
    return null
  }
  return (
    <div
      role="status"
      data-slot="bind-password-banner"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-4 py-2.5 text-sm"
    >
      <div className="flex min-w-0 items-center gap-2 text-foreground">
        <KeyRound aria-hidden className="size-4 shrink-0 text-primary" />
        <span>{t('security:bindBanner')}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <Link
          to="/portal/security"
          className="inline-flex h-8 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {t('security:bindBannerAction')}
        </Link>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 text-muted-foreground"
          aria-label={t('common:close')}
          onClick={() => setDismissed(true)}
        >
          <X aria-hidden className="size-4" />
        </Button>
      </div>
    </div>
  )
}

function LogoutButton({ mobile = false }: { mobile?: boolean }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [pending, setPending] = useState(false)
  const logout = () => {
    setPending(true)
    void apiFetch('/auth/logout', { method: 'POST', body: {} })
      .catch(() => undefined)
      .finally(() => {
        clearKey()
        void navigate({ to: '/' })
      })
  }
  const label = t('common:logout')
  const button = (
    <Button variant="ghost" size={mobile ? 'sm' : 'icon'} aria-label={label} onClick={logout} loading={pending}
      className={cn('shrink-0 text-muted-foreground hover:bg-destructive-soft hover:text-destructive-ink focus-visible:bg-destructive-soft focus-visible:text-destructive-ink', mobile && 'h-11 gap-1.5 px-2')}>
      <LogOut aria-hidden className="size-[18px]" />
      {mobile && label}
    </Button>
  )
  return mobile ? button : <Tooltip content={label} side="bottom">{button}</Tooltip>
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
    <div className="min-w-0 flex-1">
      <Tooltip content={rail ? t('profile:title') : ''} side="right" className="flex w-full">
        <Link
          to="/portal/profile"
          aria-label={t('profile:title')}
          onClick={onNavigate}
          activeProps={{ className: ACTIVE_NAV_CLASS, 'aria-current': 'page' }}
          className={cn('group flex min-h-12 w-full items-center gap-2 rounded-lg outline-none transition-[background-color,color,box-shadow] duration-150 hover:bg-card/75 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none', rail ? 'justify-center' : 'px-1 py-1.5')}
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-card text-xs font-semibold text-primary-ink ring-1 ring-inset ring-border">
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
          {!rail && <ChevronRight aria-hidden className="ml-auto hidden size-4 shrink-0 text-muted-foreground/75 transition-[translate,color] duration-150 motion-safe:group-hover:translate-x-0.5 group-hover:text-foreground md:block" />}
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
function TopBar({ desktop, workspaceLabel, title, navOpen, navigating, onOpenNav, collapsed, onToggleNav, onHelp }: {
  desktop: boolean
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
  const me = useMe()

  return (
    <header className="sticky top-0 z-20 flex min-h-14 shrink-0 flex-wrap items-center gap-y-1 border-b border-border bg-background px-3 py-1 sm:gap-x-1 sm:px-6 lg:px-8">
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
        <MenuIcon aria-hidden className="size-5" />
      </Button>
      <Tooltip side="bottom" content={collapsed ? t('common:expandNav') : t('common:collapseNav')} className="-ml-2 hidden md:inline-flex">
        <Button
          variant="ghost"
          size="icon"
          className="size-9 text-muted-foreground hover:bg-primary-soft hover:text-primary-ink"
          aria-label={collapsed ? t('common:expandNav') : t('common:collapseNav')}
          aria-controls="app-navigation"
          aria-expanded={!collapsed}
          onClick={onToggleNav}
        >
          {collapsed ? <PanelLeftOpen aria-hidden className="size-[18px]" /> : <PanelLeftClose aria-hidden className="size-[18px]" />}
        </Button>
      </Tooltip>
      {/* 顶栏以「空间 / 当前页」面包屑标明上下文，避免与页内 H1 机械重复同一标题 */}
      <p className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
        <span className="hidden shrink-0 font-normal text-muted-foreground lg:inline">{workspaceLabel}</span>
        {title && <ChevronRight aria-hidden className="hidden size-3.5 shrink-0 text-muted-foreground lg:block" />}
        <span className="truncate font-semibold text-foreground" title={title}>{title}</span>
      </p>

      {me.data && (
        <div className="hidden min-w-0 flex-wrap items-center gap-1.5 sm:flex">
          <Link to="/portal/topup" className="inline-flex rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <Badge variant="outline" className="h-7 gap-1.5 bg-card px-2.5 font-medium shadow-xs tabular-nums transition-[border-color] duration-150 hover:border-primary/40">
              <Wallet aria-hidden className="size-3.5 text-muted-foreground" strokeWidth={2.4} />
              <span className="font-normal text-muted-foreground">{t('common:balance')}</span>{' '}
              <span className="font-semibold text-foreground">{formatMoney(me.data.balance_micro, i18n.language)}</span>
            </Badge>
          </Link>
          {me.data.subscription_until_unix > 0 && (
            <Link to="/portal/plans" className="inline-flex rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              <Badge variant="info" className="h-7 px-2.5 font-medium tabular-nums transition-opacity hover:opacity-85">
                {t('portal:topBarSubQuota', { amount: formatMoney(me.data.subscription_remaining_micro, i18n.language) })}
              </Badge>
            </Link>
          )}
          <Link
            to="/portal/models"
            search={{ group: me.data.group, available: true }}
            className="inline-flex rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
          <Button variant="ghost" size="icon" className="size-11 text-muted-foreground hover:bg-primary-soft hover:text-primary-ink focus-visible:text-primary-ink md:size-9" onClick={onHelp} aria-label={t('common:guide')}>
            <CircleHelp aria-hidden className="size-[18px]" />
          </Button>
        </Tooltip>
      )}

      <AppearanceControls themeControl="menu" />

      {desktop && <>
        <span className="mx-0.5 h-4 w-px bg-border/80" aria-hidden />
        <LogoutButton />
      </>}
    </header>
  )
}
