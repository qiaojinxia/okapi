import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ComponentProps, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight } from 'lucide-react'
import { Button } from './button'
import { cn } from '@/lib/utils'
import { Drawer } from './drawer'
import { GuidedWorkspace } from './guided-workspace'

interface WorkspacePanelProps extends ComponentProps<typeof GuidedWorkspace> {
  id: string
  labelledBy: string
  active: boolean
  onEscape?: () => void
}

export function WorkspacePanel({ id, labelledBy, active, onEscape, ...workspace }: WorkspacePanelProps) {
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = panel.current
    if (!active || !node || document.activeElement === document.getElementById(labelledBy)) return
    const activeTab = workspace.compactHeader && window.matchMedia('(width < 40rem)').matches
      ? node.querySelector<HTMLElement>('[role=tab][aria-selected=true]') : null
    const target = activeTab ?? node.querySelector<HTMLElement>('h2') ?? node
    if (!activeTab) target.tabIndex = -1
    const frame = requestAnimationFrame(() => {
      if (node.contains(document.activeElement) || node.hidden) return
      target.focus({ preventScroll: true })
    })
    if (node.getBoundingClientRect().top < 0) node.scrollIntoView({ block: 'start', behavior: 'instant' })
    return () => cancelAnimationFrame(frame)
  }, [active, labelledBy, workspace.compactHeader])
  useEffect(() => {
    if (!active || !onEscape) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (document.querySelector('[aria-modal="true"], [role="listbox"], [role="menu"]')) return
      if (event.target !== document.body && !panel.current?.contains(event.target as Node)) return
      event.preventDefault()
      onEscape()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [active, onEscape])
  return (
    <div ref={panel} id={id} role="tabpanel" tabIndex={0} aria-labelledby={labelledBy} hidden={!active}
      className={cn('min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain rounded-xl [container-type:size] [scrollbar-gutter:stable] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        workspace.compactHeader ? '[scroll-padding-block:4.5rem_7rem]' : '[scroll-padding-block:1rem_6rem] motion-safe:animate-panel-enter')}>
      <GuidedWorkspace {...workspace} />
    </div>
  )
}

interface EditorSurfaceProps extends WorkspacePanelProps {
  quick: boolean
  dirty: boolean
  onDirtyChange: (dirty: boolean) => void
  onExpand: () => void
  onClose: () => void
  busy?: boolean
  quickTitle?: string
  quickLabel?: string
  quickPresentation?: ComponentProps<typeof Drawer>['presentation']
  quickSubject?: string
  expandLabel: string
  quickFooter?: ReactNode
}

export type EditorModeProps = Pick<EditorSurfaceProps, 'quick' | 'active' | 'onExpand' | 'onClose' | 'onDirtyChange'>

// 复用同一挂载点，换容器不重置子表单；隐藏时移出文档，避免新建与编辑的 label 指向同名字段。
function useDraftHost(active: boolean, busy = false) {
  const [mount] = useState(() => document.createElement('div'))
  const host = <div className="min-w-0" inert={busy} ref={node => {
    if (!node) return
    if (!active) mount.remove()
    else if (mount.parentElement !== node) node.append(mount)
  }} />
  return { host, mount }
}

export function WorkspaceDraft({ active, children }: { active: boolean; children: ReactNode }) {
  const { host, mount } = useDraftHost(active)
  return <>{host}{createPortal(children, mount)}</>
}

export function EditorSurface({ quick, dirty, busy, onDirtyChange, onExpand, onClose, quickTitle, quickLabel, quickPresentation = 'standard', quickSubject, expandLabel, quickFooter, children, ...workspace }: EditorSurfaceProps) {
  const { t } = useTranslation()
  const { host, mount } = useDraftHost(quick || workspace.active, busy)
  useLayoutEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  return <>
    {quick ? (
      <Drawer busy={busy} dirty={dirty} title={quickTitle ?? workspace.title} icon={workspace.icon} onClose={onClose}
        presentation={quickPresentation} subject={quickSubject} description={quickSubject ? undefined : quickLabel ?? t('common:edit')}
        footer={<>
          <Button data-expand size="sm" variant="link" onClick={onExpand} disabled={busy}
            className="mr-auto h-auto max-w-full gap-1 px-0 py-1.5 text-left whitespace-normal max-md:min-h-11">
            {expandLabel}<ArrowUpRight aria-hidden className="size-4" />
          </Button>
          {quickFooter ?? workspace.footer}
        </>}>
        {host}
      </Drawer>
    ) : <WorkspacePanel {...workspace} onEscape={busy ? undefined : workspace.onEscape}>{host}</WorkspacePanel>}
    {createPortal(children, mount)}
  </>
}
