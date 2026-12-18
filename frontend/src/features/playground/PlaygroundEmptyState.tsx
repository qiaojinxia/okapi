import { Bot, Sparkles } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { AGENT_MCP_OPS_STARTERS } from './agent-mcp'
import type { PlaygroundMode } from './agent-sessions'
import {
  AGENT_IMAGE_STARTER,
  AGENT_STARTER_TASKS,
  type AgentToolGroupId,
} from './agent-tools'
import { Badge } from '@/components/ui/badge'

interface PlaygroundEmptyStateProps {
  mode: PlaygroundMode
  modelTitle: string
  hasDraft: boolean
  activeMcpCount: number
  enabledToolGroups: AgentToolGroupId[]
  showImageStarter: boolean
  showMcpOpsStarters: boolean
  onPickPrompt: (prompt: string) => void
  onSwitchToAgent: () => void
}

export function PlaygroundEmptyState({
  mode,
  modelTitle,
  hasDraft,
  activeMcpCount,
  enabledToolGroups,
  showImageStarter,
  showMcpOpsStarters,
  onPickPrompt,
  onSwitchToAgent,
}: PlaygroundEmptyStateProps) {
  const { t } = useTranslation()
  if (mode === 'agent') {
    const tasks = [
      ...(showImageStarter ? [AGENT_IMAGE_STARTER] : []),
      ...(showMcpOpsStarters ? AGENT_MCP_OPS_STARTERS : []),
      ...AGENT_STARTER_TASKS,
    ]
    return (
      <div
        data-slot="agent-empty-state"
        className="m-auto flex w-full max-w-2xl flex-col items-center gap-5 text-center"
      >
        <div className="flex flex-col items-center gap-2.5">
          <span
            aria-hidden
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-primary-soft-border bg-primary-subtle text-primary-ink"
          >
            <Sparkles className="h-5 w-5" />
          </span>
          <div className="space-y-1">
            <p className="text-base font-semibold tracking-[-0.01em] text-foreground">
              {t('portal:agentEmptyTitle')}
            </p>
            <p className="max-w-lg text-xs leading-5 text-muted-foreground">
              {t('portal:agentEmptyDesc')}
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-1.5 pt-0.5">
            {activeMcpCount > 0 && (
              <Badge variant="info" className="text-[11px]">
                {t('portal:agentMcpChip', { n: activeMcpCount })}
              </Badge>
            )}
            {enabledToolGroups.map((g) => (
              <Badge key={g} variant="muted" className="text-[11px]">
                {t(`portal:agentToolGroup_${g}`)}
              </Badge>
            ))}
          </div>
        </div>

        {!hasDraft && (
          <div className="grid w-full grid-cols-1 gap-2.5 text-left sm:grid-cols-2">
            {tasks.map((task) => (
              <button
                key={task.id}
                type="button"
                data-agent-starter={task.id}
                onClick={() => onPickPrompt(t(task.promptKey))}
                className="flex cursor-pointer flex-col gap-1.5 rounded-xl border border-border/80 bg-background/60 p-3.5 text-left outline-none transition-[color,background-color,border-color] hover:border-primary/45 hover:bg-primary-subtle/35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-foreground">
                    {t(task.titleKey)}
                  </span>
                  <Badge variant="info" className="min-h-4 shrink-0 px-1.5 py-0 text-[10px]">
                    {t(task.badgeKey)}
                  </Badge>
                </div>
                <span className="text-xs leading-5 text-muted-foreground">
                  {t(task.descKey)}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  const starters = [t('portal:playgroundStarter1'), t('portal:playgroundStarter2'), t('portal:playgroundStarter3')]
  return (
    <div className="m-auto flex w-full max-w-lg flex-col items-center gap-5 text-center">
      <div className="flex flex-col items-center gap-2.5">
        <span
          aria-hidden
          className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-muted/50 text-foreground/75"
        >
          <Bot className="h-5 w-5" />
        </span>
        <div className="space-y-1">
          <p className="text-base font-medium tracking-[-0.01em] text-foreground">
            {modelTitle || t('portal:playgroundTitle')}
          </p>
          <p className="text-xs text-muted-foreground">{t('portal:playgroundEmpty')}</p>
        </div>
      </div>
      {!hasDraft && (
        <ul className="grid w-full gap-2" aria-label={t('portal:playgroundStartersLabel')}>
          {starters.map((starter) => (
            <li key={starter}>
              <button
                type="button"
                onClick={() => onPickPrompt(starter)}
                className="w-full rounded-xl border border-border/80 bg-background/60 px-3.5 py-2.5 text-left text-[13px] text-foreground/85 outline-none transition-[color,background-color,border-color] hover:border-foreground/15 hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                {starter}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        onClick={onSwitchToAgent}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-primary-soft-border bg-primary-subtle px-3 py-1.5 text-xs font-medium text-primary-ink transition-colors hover:bg-primary-soft"
      >
        <Sparkles aria-hidden className="h-3.5 w-3.5" />
        {t('portal:agentTryCallout')}
      </button>
    </div>
  )
}
