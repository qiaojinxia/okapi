import { Link } from '@tanstack/react-router'
import type { LucideIcon } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useId, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Tooltip } from '@/components/ui/tooltip'
import type { PermissionCode } from '@/lib/contracts.gen'
import { SPRING_INDICATOR } from '@/lib/motion'
import { cn } from '@/lib/utils'

export interface NavItem {
  to: string
  label: string
  icon?: LucideIcon
  /// 单个权限点或任一满足（anyOf）的权限点数组。
  permission?: PermissionCode | readonly PermissionCode[]
  /// 允许 `*.own` 范围看到该入口（例如仅持有 `channel.read.own` 的渠道管理员）。
  allowOwnScope?: boolean
}

export interface NavGroup {
  title?: string
  items: NavItem[]
}

export function SidebarNav({ nav, rail, pathname, pendingPathname, onNavigate }: {
  nav: NavGroup[]
  rail: boolean
  pathname: string
  pendingPathname?: string | null
  onNavigate: () => void
}) {
  const { t } = useTranslation()
  const root = useRef<HTMLElement>(null)
  const navId = useId()
  const currentTo = nav.some(group => group.items.some(item => item.to === pathname)) ? pathname : undefined
  const activeTo = pendingPathname ?? currentTo

  useLayoutEffect(() => {
    const list = root.current
    const current = list?.querySelector('[aria-current=page]')
    if (!list || !current) return
    // 只移动导航自己的滚动区；深链和换页后当前入口保持可见。
    const bounds = list.getBoundingClientRect()
    const rect = current.getBoundingClientRect()
    if (rect.top < bounds.top + 8) list.scrollTop += rect.top - bounds.top - 8
    else if (rect.bottom > bounds.bottom - 20) list.scrollTop += rect.bottom - bounds.bottom + 20
  }, [currentTo, rail])

  return (
    <m.nav
      ref={root}
      layoutRoot
      layoutScroll
      aria-label={t('common:navigation')}
      className={cn(
        'flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto overscroll-contain scroll-pt-2 scroll-pb-5 pt-3 pb-5 md:pt-5 [mask-image:linear-gradient(to_bottom,transparent,black_8px,black_calc(100%-20px),transparent)]',
        rail ? 'px-2.5' : 'px-3',
      )}
    >
      {nav.map((group, gi) => (
        <div key={group.title ?? `g${gi}`} className="flex flex-col gap-0.5">
          {group.title !== undefined && (rail ? (
            <span className="mx-2 mb-1 h-px bg-sidebar-border" aria-hidden />
          ) : (
            <span className="mb-1 truncate px-3 text-xs font-medium text-muted-foreground">{group.title}</span>
          ))}
          {group.items.map((item) => (
            <NavLink
              key={item.to}
              item={item}
              rail={rail}
              active={activeTo === item.to}
              layoutPrefix={navId}
              onClick={onNavigate}
            />
          ))}
        </div>
      ))}
    </m.nav>
  )
}

export const ACTIVE_NAV_CLASS =
  'bg-card font-semibold text-primary-ink shadow-control ring-1 ring-inset ring-primary-soft-border hover:bg-card hover:text-primary-ink forced-colors:outline'

export function NavLink({
  item,
  rail,
  active = false,
  layoutPrefix,
  onClick,
}: {
  item: NavItem
  rail: boolean
  active?: boolean
  layoutPrefix?: string
  onClick?: () => void
}) {
  const reduced = useReducedMotion()
  return (
    <Tooltip content={rail ? item.label : ''} side="right" className="w-full">
      <Link
        to={item.to}
        aria-label={item.label}
        onClick={onClick}
        activeOptions={{ exact: true, includeSearch: false }}
        className={cn(
          'group/nav relative flex min-h-11 w-full items-center rounded-lg py-1 text-sm text-sidebar-foreground transition-[background-color,color,box-shadow] duration-150 ease-out motion-reduce:transition-none md:min-h-9',
          'hover:bg-card/75 hover:text-foreground active:bg-primary-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
          rail ? 'justify-center px-0' : 'px-2',
          active && ACTIVE_NAV_CLASS,
        )}
        activeProps={layoutPrefix ? undefined : { className: ACTIVE_NAV_CLASS }}
      >
        {active && layoutPrefix && (
          <m.span
            aria-hidden
            data-slot="nav-indicator"
            layoutId={reduced ? undefined : `nav-indicator-${layoutPrefix}`}
            transition={SPRING_INDICATOR}
            className="pointer-events-none absolute left-0 h-4 w-[3px] rounded-full bg-primary"
          />
        )}
        <span className="flex min-w-0 items-center gap-3">
          {item.icon && <item.icon
            aria-hidden
            strokeWidth={active ? 2.25 : 1.85}
            className={cn('shrink-0 transition-[color,stroke-width] duration-150 motion-reduce:transition-none', rail ? 'size-5' : 'mx-[3px] size-[18px]',
              active ? 'text-primary-ink' : 'text-muted-foreground group-hover/nav:text-primary-ink group-focus-visible/nav:text-primary-ink')}
          />}
          {!rail && <span className="truncate">{item.label}</span>}
        </span>
      </Link>
    </Tooltip>
  )
}
