import { useQuery } from '@tanstack/react-query'
import { Bell, ChevronDown, CircleAlert, Info, TriangleAlert, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/dialog'
import { Tooltip } from '@/components/ui/tooltip'
import { apiFetch } from '@/lib/api'
import { qk } from '@/lib/query-keys'
import { readLocal, rememberLocal } from '@/lib/storage'
import { cn } from '@/lib/utils'

export type NoticeLevel = 'info' | 'warning' | 'critical'
export interface Notice {
  id: string
  title: string
  body: string
  level: NoticeLevel
  /// 没看过时要不要弹窗；不弹窗的只在入口上亮红点
  popup: boolean
  /// 排序依据，也是「看过哪一版」的锚点：站长改过内容再发布，看过的人会再次看到未读
  updated_at: string
}

/// 已发布的公告，新的在前。接口不通或形状不对都当成没有公告——公告是附加信息，不能把页面带崩。
export function useNotices(): Notice[] {
  const query = useQuery({
    queryKey: qk.notices,
    queryFn: () => apiFetch<{ data?: unknown }>('/api/notices'),
    staleTime: 60_000,
    retry: false,
  })
  const data: unknown = query.data?.data
  if (!Array.isArray(data)) return EMPTY
  return data.filter((item): item is Notice => typeof item === 'object' && item !== null
    && typeof (item as Notice).id === 'string' && typeof (item as Notice).body === 'string'
    && typeof (item as Notice).updated_at === 'string')
}
const EMPTY: Notice[] = []

// —— 看过哪些：记在这台浏览器上（公告不登录也能看，没有账号可挂）。键是公告 id，值是看过的那一版的 updated_at ——
const READ_KEY = 'okapi.notices.read'
/// 改版前只有一条公告，关掉横幅时记的是它的 updated_at；那一条搬进列表后 updated_at 没变，认这个记录就不会再提醒一次
const LEGACY_DISMISSED_KEY = 'okapi.notice.dismissed'
const LEGACY = '@legacy'
type Marks = Readonly<Record<string, string>>

let marks: Marks | null = null
const listeners = new Set<() => void>()

function loadMarks(): Marks {
  const loaded: Record<string, string> = {}
  try {
    const stored: unknown = JSON.parse(readLocal(READ_KEY) ?? '{}')
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [id, at] of Object.entries(stored)) if (typeof at === 'string') loaded[id] = at
    }
  } catch {
    // 存的不是 JSON：当没看过
  }
  const legacy = readLocal(LEGACY_DISMISSED_KEY)
  if (legacy) loaded[LEGACY] = legacy
  return loaded
}
const snapshot = () => (marks ??= loadMarks())
function subscribe(listener: () => void) {
  // 另一个标签页里看过了，这边的红点也跟着灭
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== READ_KEY) return
    marks = null
    listener()
  }
  listeners.add(listener)
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

function isUnread(notice: Notice, seen: Marks) {
  const readAt = seen[notice.id]
  return seen[LEGACY] !== notice.updated_at && readAt !== notice.updated_at && !(Date.parse(readAt) > Date.parse(notice.updated_at))
}

function markRead(read: Notice[], all: Notice[]) {
  const current = { ...snapshot(), ...loadMarks() }
  const next: Record<string, string> = {}
  // 旧标签页可能看不到刚发布的公告，不能用旧列表抹掉更新的已读版本。
  const newest = Math.max(...all.map((item) => Date.parse(item.updated_at)))
  const active = new Set(all.map((item) => item.id))
  for (const [id, at] of Object.entries(current)) {
    if (id === LEGACY || active.has(id) || Date.parse(at) >= newest) next[id] = at
  }
  for (const notice of read) if (isUnread(notice, current)) next[notice.id] = notice.updated_at
  marks = next
  const { [LEGACY]: _legacy, ...stored } = next
  rememberLocal(READ_KEY, JSON.stringify(stored))
  listeners.forEach((listener) => listener())
}

type NoticeContent = Pick<Notice, 'title' | 'body' | 'level'>
const versionOf = (notice: Notice) => `${notice.id}:${notice.updated_at}`
const primaryButton = (root: HTMLElement | null) => root?.querySelector<HTMLElement>('button[data-primary]') ?? null
const firstUnread = (root: HTMLElement) => {
  const first = root.querySelector<HTMLElement>('[data-unread] button')
  first?.scrollIntoView({ block: 'nearest' })
  return first
}

function NoticeMeta({ level, updatedAt }: { level: NoticeLevel; updatedAt?: string }) {
  const { t, i18n } = useTranslation()
  const kind = level === 'warning' || level === 'critical' ? level : 'info'
  const Icon = kind === 'critical' ? CircleAlert : kind === 'warning' ? TriangleAlert : Info
  const date = updatedAt ? new Date(updatedAt) : null
  return <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
    <Badge data-slot="notice-stamp" data-level={kind} variant={kind === 'critical' ? 'destructive' : kind}>
      <Icon aria-hidden className="size-3.5" />{t(`common:noticeStamp_${kind}`)}
    </Badge>
    {date && Number.isFinite(date.getTime()) && <time dateTime={updatedAt}>{date.toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })}</time>}
  </span>
}

function NoticeClose({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  return <Button size="icon" variant="ghost" className="-me-2 size-11 shrink-0 text-muted-foreground hover:text-foreground md:size-9" aria-label={t('common:close')} onClick={onClose}>
    <X aria-hidden className="size-4" />
  </Button>
}

const footerClass = 'flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/80 bg-muted/35 px-4 py-3 sm:px-5 [&>button]:min-h-11 md:[&>button]:min-h-9'

/// 站点公告的入口：顶栏上一个喇叭按钮，有没看过的公告就亮红点；点开是公告列表，逐条展开才算看过。
/// 设了弹窗的公告，没看过时进站先弹出来。没有已发布的公告时入口不显示。
/// 登录页同样有（维护通知对还没登录的人也成立）。
export function NoticeCenter() {
  const { t } = useTranslation()
  const notices = useNotices()
  const seen = useSyncExternalStore(subscribe, snapshot)
  const [open, setOpen] = useState(false)
  const unread = notices.filter((notice) => isUnread(notice, seen))
  const pending = unread.filter((notice) => notice.popup === true)
  const wantsPopup = !open && pending.length > 0
  const [ready, setReady] = useState(false)
  useLayoutEffect(() => {
    if (!wantsPopup) {
      setReady(false)
      return
    }
    const busy = () => document.querySelector('[aria-modal="true"]:not([data-slot="notice-popup"])')
    if (!busy()) {
      setReady(true)
      return
    }
    const observer = new MutationObserver(() => {
      if (busy()) return
      observer.disconnect()
      setReady(true)
    })
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['aria-modal'] })
    return () => observer.disconnect()
  }, [wantsPopup])
  if (notices.length === 0) return null
  const label = unread.length > 0 ? t('common:noticesUnread', { count: unread.length }) : t('common:notices')
  const current = wantsPopup && ready ? pending[0] : undefined
  const close = () => setOpen(false)
  return <>
    <Tooltip content={t('common:notices')} side="bottom">
      <Button variant="ghost" size="icon" className="relative size-11 text-muted-foreground hover:bg-primary-soft hover:text-primary-ink focus-visible:text-primary-ink aria-expanded:bg-primary-soft aria-expanded:text-primary-ink md:size-9" aria-label={label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        <Bell aria-hidden className="size-[18px]" />
        {unread.length > 0 && <span data-slot="notice-dot" aria-hidden className="absolute top-2.5 right-2.5 h-2 w-2 rounded-full bg-destructive ring-2 ring-background md:top-1.5 md:right-1.5" />}
      </Button>
    </Tooltip>
    {!current && <ModalDialog open={open} onClose={close} ariaLabel={t('common:notices')} dataSlot="notice-center" initialFocus={firstUnread}
      className="max-h-[min(42rem,calc(100dvh-2rem))] max-w-xl overflow-hidden">
      <header className="flex shrink-0 items-center gap-3 border-b border-border/80 px-4 py-3 sm:px-5 sm:py-4">
        <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-primary-soft text-primary-ink"><Bell aria-hidden className="size-5" /></span>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg leading-6 font-semibold">{t('common:notices')}</h2>
          <p role="status" className="mt-0.5 text-xs leading-5 text-muted-foreground">
            {unread.length > 0 ? t('common:noticesUnreadHint', { count: unread.length }) : t('common:noticesAllRead')}
          </p>
        </div>
        <NoticeClose onClose={close} />
      </header>
      <ul className="min-h-0 space-y-2.5 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
        {notices.map((notice) => <li key={versionOf(notice)}>
          <NoticeItem notice={notice} unread={isUnread(notice, seen)} onOpen={() => markRead([notice], notices)} />
        </li>)}
      </ul>
      <footer className={footerClass}>
        {unread.length > 0 && <Button variant="ghost" className="me-auto px-2 text-primary-ink" onClick={(event) => {
          primaryButton(event.currentTarget.parentElement)?.focus({ preventScroll: true })
          markRead(unread, notices)
        }}>{t('common:noticeMarkAllRead')}</Button>}
        <Button data-primary variant="outline" onClick={close}>{t('common:close')}</Button>
      </footer>
    </ModalDialog>}
    {!open && <NoticeReadingDialog notice={current ?? null} updatedAt={current?.updated_at} version={current && versionOf(current)}
      remaining={pending.length - 1} onClose={() => { if (current) markRead([current], notices) }} />}
  </>
}

const bodyClass = 'whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground/90'

function NoticeItem({ notice, unread, onOpen }: { notice: Notice; unread: boolean; onOpen: () => void }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <article data-slot="notice-item" data-unread={unread || undefined}
      className={cn('rounded-lg border transition-colors motion-reduce:transition-none',
        unread ? 'border-primary-subtle-border bg-primary-subtle hover:border-primary/50 hover:bg-primary-soft'
          : 'border-border bg-card hover:border-control-border hover:bg-accent/40')}>
      <button type="button" aria-expanded={open}
        className="flex w-full items-start gap-2 rounded-[inherit] p-3 text-start focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:p-3.5"
        onClick={() => {
          setOpen(!open)
          if (!open && unread) onOpen()
        }}>
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="flex flex-wrap items-center gap-2">
            <NoticeMeta level={notice.level} updatedAt={notice.updated_at} />
            {unread && <span data-slot="notice-unread" className="inline-flex items-center gap-1.5 text-xs font-medium text-primary-ink">
              <span aria-hidden className="size-1.5 rounded-full bg-primary" />{t('common:noticeUnread')}
            </span>}
          </span>
          <span className={cn('text-sm leading-5 [overflow-wrap:anywhere]', unread ? 'font-semibold text-foreground' : 'font-medium text-foreground/85')}>{notice.title || t('common:noticeUntitled')}</span>
          {!open && <span aria-hidden className="line-clamp-2 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{notice.body}</span>}
        </span>
        <ChevronDown aria-hidden className={cn('mt-1 size-4 shrink-0 motion-safe:transition-[rotate,color]', open ? 'rotate-180 text-primary-ink' : 'text-muted-foreground')} />
      </button>
      {open && <p className={cn(bodyClass, 'mx-3 border-t border-border/80 py-3 text-sm leading-6 sm:mx-3.5')}>{notice.body}</p>}
    </article>
  )
}

function NoticeText({ notice, inline }: { notice: NoticeContent; inline?: boolean }) {
  const { t } = useTranslation()
  const Title = inline ? 'p' : 'h2'
  return <>
    <Title aria-live={inline ? undefined : 'polite'} className={cn('font-semibold [overflow-wrap:anywhere]', inline ? 'text-base' : 'text-lg leading-7')}>
      {notice.title || t('common:noticeUntitled')}
    </Title>
    <p className={cn(bodyClass, inline ? 'mt-1.5 text-sm leading-6' : 'mt-2 text-[15px] leading-[1.75]')}>{notice.body}</p>
  </>
}

export function NoticeReadingDialog({ notice, onClose, remaining = 0, updatedAt, version }: {
  notice: NoticeContent | null; onClose: () => void; remaining?: number; updatedAt?: string; version?: string
}) {
  const { t } = useTranslation()
  const reading = useRef<HTMLDivElement>(null)
  const previous = useRef(version)
  // 首次打开由 ModalDialog 记录原焦点，连读时只重置正文与确认按钮。
  useLayoutEffect(() => {
    if (previous.current && version && previous.current !== version && reading.current) {
      reading.current.scrollTop = 0
      primaryButton(reading.current.parentElement)?.focus({ preventScroll: true })
    }
    previous.current = version
  }, [version])
  const title = notice?.title || t('common:noticeUntitled')
  return (
    <ModalDialog open={notice !== null} onClose={onClose} ariaLabel={title} dataSlot="notice-popup" initialFocus={primaryButton}
      className={cn('w-fit min-w-[min(100%,26rem)] max-w-xl overflow-hidden border-t-[3px]',
        notice?.level === 'critical' ? 'border-t-destructive' : notice?.level === 'warning' ? 'border-t-warning' : 'border-t-info')}>
      {notice && <>
        <header className="flex shrink-0 items-center justify-between gap-2 px-4 pt-2.5 pb-1 sm:px-5 sm:pt-3">
          <NoticeMeta level={notice.level} updatedAt={updatedAt} />
          <NoticeClose onClose={onClose} />
        </header>
        <div data-slot="notice-body" ref={reading} tabIndex={0} role="region" aria-label={title}
          className="min-h-0 overflow-y-auto overscroll-contain px-4 pt-1 pb-5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-5">
          <NoticeText notice={notice} />
        </div>
        <footer className={footerClass}>
          <span aria-live="polite" className="me-auto text-xs text-muted-foreground">
            {remaining > 0 && t('common:noticeMorePending', { count: remaining })}
          </span>
          <Button data-primary className="min-w-24" onClick={onClose}>{t('common:noticeGotIt')}</Button>
        </footer>
      </>}
    </ModalDialog>
  )
}

export function NoticeMessage({ notice, className }: { notice: NoticeContent; className?: string }) {
  return <div className={cn('min-w-0 space-y-2.5 rounded-lg border border-border bg-card p-4', className)}>
    <NoticeMeta level={notice.level} />
    <NoticeText notice={notice} inline />
  </div>
}
