import { CircleAlert } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { OptionalSection } from '@/components/ui/optional-section'
import { Tabs } from '@/components/ui/tabs'
import { useMediaQuery } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'

export interface ModelPane {
  id: string
  label: string
  shortLabel?: string
  content: ReactNode
  error?: string
}

interface ModelOptionsSectionProps {
  id: string
  title: string
  summary: string
  dirty: boolean
  initial: string
  panes: ModelPane[]
  tools?: ReactNode
  error?: string
}

export function ModelOptionsSection({ id, title, summary, dirty, initial, panes, tools, error }: ModelOptionsSectionProps) {
  const { t } = useTranslation()
  const [chosen, setChosen] = useState<string>()
  const compact = useMediaQuery('(width < 70rem)')
  const inlineTools = !compact && Boolean(tools)
  const active = panes.find(pane => pane.id === chosen) ?? panes.find(pane => pane.id === initial) ?? panes[0]
  const issue = panes.find(pane => pane.error)
  const tabsId = `${id}-tabs`
  const items = panes.map(pane => ({
    id: pane.id,
    label: compact && pane.shortLabel ? pane.shortLabel : pane.label,
    icon: pane.error ? CircleAlert : undefined,
    panelId: pane.id,
  }))
  const actions = tools && <div className={cn('col-span-full flex min-h-11 flex-wrap items-center justify-end gap-x-4 border-t border-border md:min-h-9',
    inlineTools && '@min-[42rem]/model-options:col-start-2 @min-[42rem]/model-options:row-start-1 @min-[42rem]/model-options:self-stretch @min-[42rem]/model-options:border-t-0 @min-[42rem]/model-options:border-b @min-[42rem]/model-options:pl-3')}>{tools}</div>
  return (
    <OptionalSection id={id} title={title} summary={issue || error ? '' : summary} hideSummaryWhenOpen dirtyLabel={dirty ? t('admin:modelSimple.edited') : undefined} error={error ?? issue?.error}
      onOpenChange={open => { if (open) setChosen(issue?.id ?? active.id) }}>
      <div className="@container/model-options grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-y-3">
        <Tabs id={tabsId} variant="underline" ariaLabel={title} items={items} active={active.id} onChange={setChosen}
          className={cn('col-span-full [&_[role=tab]]:min-w-11 [&_[role=tab]]:justify-center [&_[role=tab]]:px-0.5 [&_[role=tab]]:text-[13px] [&_[role=tablist]]:justify-between @min-[24rem]/model-options:[&_[role=tablist]]:justify-start @min-[24rem]/model-options:[&_[role=tablist]]:gap-4 [&_[role=tab]_svg]:text-destructive-ink',
            inlineTools && '@min-[42rem]/model-options:col-span-1')} />
        {panes.map(pane => <div key={pane.id} id={pane.id} role="tabpanel" aria-labelledby={`${tabsId}-${pane.id}`} hidden={pane !== active}
          className={cn('col-span-full min-w-0 space-y-2.5', pane === active && 'motion-safe:animate-panel-enter')}>
          {pane.content}
        </div>)}
        {actions}
      </div>
    </OptionalSection>
  )
}
