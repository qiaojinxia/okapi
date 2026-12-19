import { useCallback, useLayoutEffect, useRef, useState } from 'react'

export const EDIT_TABS = ['conn', 'models', 'sched', 'behavior'] as const
export type EditTab = (typeof EDIT_TABS)[number]
export type ChannelEditFocus = 'conn' | 'egress' | 'models' | 'pools' | 'schedule' | 'keys' | 'limits' | 'clients'

export interface EditTarget {
  tab: EditTab
  selector: string
}

const shortcuts: Record<ChannelEditFocus, EditTarget> = {
  conn: { tab: 'conn', selector: '#d-name' },
  egress: { tab: 'conn', selector: '#channel-egress-edit > summary' },
  models: { tab: 'models', selector: '#d-models' },
  pools: { tab: 'models', selector: '#channel-pools > summary' },
  schedule: { tab: 'sched', selector: '#d-priority' },
  keys: { tab: 'sched', selector: '[data-slot=channel-key-row] input' },
  limits: { tab: 'sched', selector: '#channel-quota-limits > summary' },
  clients: { tab: 'behavior', selector: '#channel-allowed-clients > summary' },
}

export function useChannelNavigation(quick: boolean, focus?: ChannelEditFocus, jump?: { focus: ChannelEditFocus }) {
  const body = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState(shortcuts[focus ?? 'conn'].tab)
  const [target, setTarget] = useState<EditTarget>()
  const go = useCallback((next: EditTarget) => {
    setTab(next.tab)
    setTarget({ ...next })
  }, [])

  useLayoutEffect(() => {
    if (!quick && focus) go(shortcuts[focus])
  }, [quick, focus, go])
  useLayoutEffect(() => {
    if (jump) go(shortcuts[jump.focus])
  }, [jump, go])
  useLayoutEffect(() => {
    if (!target || tab !== target.tab) return
    const node = body.current?.querySelector<HTMLElement>(target.selector)
    if (!node) return
    const section = node.closest('details')
    const summary = section?.querySelector('summary')
    const control = node.matches(':disabled') ? summary : node
    if (!control) return
    const reveal = () => {
      control.focus({ preventScroll: true })
      control.scrollIntoView({ block: 'center', behavior: 'instant' })
      setTarget(undefined)
    }
    if (summary?.getAttribute('aria-expanded') === 'false') summary.click()
    const content = summary?.nextElementSibling
    if (content && control !== summary) {
      // During expansion scrollIntoView would scroll the clipped panel instead of the workspace.
      const observer = new ResizeObserver(() => {
        if (content.clientHeight && content.clientHeight >= content.scrollHeight) reveal()
      })
      observer.observe(content)
      return () => observer.disconnect()
    }
    const frame = requestAnimationFrame(reveal)
    return () => cancelAnimationFrame(frame)
  }, [target, tab])
  const selectTab = (next: EditTab) => {
    setTarget(undefined)
    setTab(next)
    const content = body.current
    const viewport = content?.closest<HTMLElement>('#channels-panel-edit')
    if (viewport && content && viewport.scrollTop > 0) {
      const offset = content.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 8
      if (offset < 0) viewport.scrollTop += offset
    }
  }
  return { body, tab, selectTab, go }
}
