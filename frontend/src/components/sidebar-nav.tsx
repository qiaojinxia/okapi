import { Link, useNavigate } from '@tanstack/react-router'
import { Search } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { SearchInput } from '@/components/ui/search-input'
import { Tooltip } from '@/components/ui/tooltip'
import type { PermissionCode } from '@/lib/contracts.gen'
import { SPRING_INDICATOR } from '@/lib/motion'
import { cn } from '@/lib/utils'

export interface NavItem {
  to: string
  label: string
  icon?: LucideIcon
  permission?: PermissionCode
}

export interface NavGroup {
  title?: string
  items: NavItem[]
}

// nav 已在 Shell 按权限裁剪；检索名称、分组和路径不会暴露无权访问的入口。
export function SidebarNav({ nav, rail, pathname, pendingPathname, onExpand, onNavigate }: {
  nav: NavGroup[]
  rail: boolean
  pathname: string
  pendingPathname?: string | null
  onExpand: () => void
  onNavigate: () => void
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const focusAfterExpand = useRef(false)
  const hintId = useId()
  const navId = useId()
  const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent)
  const shortcutLabel = isMac ? '⌘K' : 'Ctrl K'
  const currentTo = nav.flatMap((group) => group.items).find((item) => item.to === pathname)?.to
  const activeTo = pendingPathname ?? currentTo
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const filtered = nav.map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      const text = `${group.title ?? ''} ${item.label} ${item.to}`.toLocaleLowerCase()
      return terms.every((term) => text.includes(term))
    }),
  })).filter((group) => group.items.length > 0)
  const finish = () => {
    setQuery('')
    onNavigate()
  }

  useEffect(() => {
    if (rail) setQuery('')
    if (!rail && focusAfterExpand.current) {
      focusAfterExpand.current = false
      root.current?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true })
    }
  }, [rail])

  useEffect(() => { setQuery('') }, [pathname])

  // 全局快捷定位侧栏导航：⌘K / Ctrl+K 任意位置触发（模态抽屉打开时不抢焦点）；非输入态按 `/` 同样直达。
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return
      if (document.querySelector('[aria-modal="true"]')) return
      const isCmdK = (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k'
      const target = e.target as HTMLElement | null
      const editable = target !== null && (
        target.isContentEditable ||
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT'
      )
      const isSlash = !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '/' && !editable
      if (!isCmdK && !isSlash) return
      const input = root.current?.querySelector<HTMLInputElement>('input')
      if (!rail && (!input || input.closest('[inert]'))) return
      e.preventDefault()
      if (rail) {
        focusAfterExpand.current = true
        onExpand()
      } else {
        input?.focus({ preventScroll: true })
        input?.select()
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    return () => window.removeEventListener('keydown', onGlobalKey)
  }, [rail, onExpand])

  useLayoutEffect(() => {
    if (query.trim() !== '') return
    const list = root.current?.querySelector('nav')
    const current = list?.querySelector('[aria-current=page]')
    if (!list || !current) return
    // 只移动导航自己的滚动区；深链和换页后当前入口保持可见。
    const bounds = list.getBoundingClientRect()
    const rect = current.getBoundingClientRect()
    if (rect.top < bounds.top + 8) list.scrollTop += rect.top - bounds.top - 8
    else if (rect.bottom > bounds.bottom - 20) list.scrollTop += rect.bottom - bounds.bottom + 20
  }, [currentTo, rail, query])

  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col">
      <div className={cn('shrink-0 border-b border-sidebar-border/65 pt-3 pb-2.5', rail ? 'px-2.5' : 'px-3')}>
        {rail ? (
          <Tooltip content={t('common:searchNav')} side="right" className="w-full">
            <Button
              variant="ghost"
              size="icon"
              className="w-full"
              aria-label={t('common:searchNav')}
              onClick={() => {
                focusAfterExpand.current = true
                onExpand()
              }}
            >
              <Search aria-hidden className="size-5 text-muted-foreground" />
            </Button>
          </Tooltip>
        ) : (
          <form role="search" autoComplete="off" onSubmit={(event) => event.preventDefault()}>
            <SearchInput
              name="navigation-query"
              value={query}
              onChange={setQuery}
              aria-label={t('common:searchNav')}
              placeholder={t('common:searchNavPlaceholder')}
              shortcut={shortcutLabel}
              aria-describedby={terms.length > 0 ? hintId : undefined}
              inputClassName="h-11 md:h-9"
              onSubmit={() => {
                const first = filtered[0]?.items[0]
                if (terms.length === 0 || !first) return
                void navigate({ to: first.to })
                finish()
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query !== '') {
                  e.preventDefault()
                  e.stopPropagation()
                  setQuery('')
                }
              }}
            />
          </form>
        )}
        {terms.length > 0 && (
          <p id={hintId} className="pt-2 text-[11px] text-muted-foreground">{t('common:searchNavHint')}</p>
        )}
      </div>
      <m.nav
        layoutRoot
        layoutScroll
        aria-label={t('common:navigation')}
        className={cn(
          'flex min-h-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto overscroll-contain scroll-pt-2 scroll-pb-5 pt-2.5 pb-5 [mask-image:linear-gradient(to_bottom,transparent,black_8px,black_calc(100%-20px),transparent)]',
          rail ? 'px-2.5' : 'px-3',
        )}
      >
        {filtered.map((group, gi) => (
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
                onClick={finish}
              />
            ))}
          </div>
        ))}
        {filtered.length === 0 && (
          <p role="status" className="px-3 py-6 text-sm leading-6 text-muted-foreground">{t('common:searchNavEmpty')}</p>
        )}
      </m.nav>
    </div>
  )
}

const ACTIVE_NAV_CLASS =
  'bg-primary-soft font-semibold text-primary-ink hover:bg-primary-soft hover:text-primary-ink'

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
          'hover:bg-sidebar-accent/80 hover:text-foreground active:bg-primary-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
          rail ? 'justify-center px-0' : 'px-2',
          active && ACTIVE_NAV_CLASS,
        )}
        activeProps={layoutPrefix ? undefined : { className: ACTIVE_NAV_CLASS }}
      >
        <span className={cn('relative flex min-w-0 items-center gap-2', rail && 'justify-center')}>
          <span aria-hidden className={cn('relative grid size-6 shrink-0 place-items-center rounded-md', rail && 'size-7', active && !layoutPrefix && 'bg-primary')}>
            {active && layoutPrefix && (
              <m.span
                layoutId={reduced ? undefined : `nav-icon-${layoutPrefix}`}
                transition={SPRING_INDICATOR}
                className="pointer-events-none absolute inset-0 rounded-md bg-primary shadow-xs"
              />
            )}
            {item.icon && <item.icon
              aria-hidden
              strokeWidth={active ? 2.3 : 2}
              className={cn('relative size-[18px] transition-[color,stroke-width] duration-150 motion-reduce:transition-none', rail && 'size-5',
                active ? 'text-primary-foreground' : 'text-muted-foreground group-hover/nav:text-primary-ink group-focus-visible/nav:text-primary-ink')}
            />}
          </span>
          {!rail && <span className="truncate">{item.label}</span>}
        </span>
      </Link>
    </Tooltip>
  )
}
