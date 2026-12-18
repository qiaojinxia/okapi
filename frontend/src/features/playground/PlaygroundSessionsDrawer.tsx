import { Plus, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { PlaygroundMode, PlaygroundSession } from './agent-sessions'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Drawer } from '@/components/ui/drawer'
import { IconButton } from '@/components/ui/icon-button'
import { cn } from '@/lib/utils'

interface PlaygroundSessionsDrawerProps {
  open: boolean
  onClose: () => void
  mode: PlaygroundMode
  sessions: PlaygroundSession[]
  activeSessionId: string
  onNewSession: (mode: PlaygroundMode) => void
  onSwitchSession: (session: PlaygroundSession) => void
  onDeleteSession: (id: string) => void
}

export function PlaygroundSessionsDrawer({
  open,
  onClose,
  mode,
  sessions,
  activeSessionId,
  onNewSession,
  onSwitchSession,
  onDeleteSession,
}: PlaygroundSessionsDrawerProps) {
  const { t } = useTranslation()
  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t('portal:agentSessionsTitle')}
      description={t('portal:agentSessionsDesc')}
      size="md"
    >
      <div data-slot="agent-sessions-drawer" className="flex flex-col gap-3">
        <Button type="button" size="sm" className="w-full" onClick={() => onNewSession(mode)}>
          <Plus className="h-3.5 w-3.5" />
          {t('portal:agentSessionNew')}
        </Button>
        <ul className="flex flex-col gap-1.5">
          {sessions.map((s) => {
            const active = s.id === activeSessionId
            const fCount = Object.keys(s.files).length
            return (
              <li
                key={s.id}
                className={cn(
                  'flex items-center gap-2 rounded-xl border p-2.5 transition-colors',
                  active
                    ? 'border-primary/50 bg-primary-subtle'
                    : 'border-border/80 bg-card hover:bg-muted/35',
                )}
              >
                <button
                  type="button"
                  onClick={() => onSwitchSession(s)}
                  className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left"
                >
                  <div className="flex items-center gap-1.5">
                    <Badge variant={s.mode === 'agent' ? 'info' : 'muted'} className="min-h-4 px-1.5 py-0 text-[10px]">
                      {s.mode === 'agent' ? t('portal:agentModeAgent') : t('portal:agentModeChat')}
                    </Badge>
                    <span className="truncate text-xs font-medium text-foreground">
                      {s.title || t('portal:agentSessionUntitled')}
                    </span>
                  </div>
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {t('portal:agentSessionMeta', { turns: s.turns.length, files: fCount })}
                  </span>
                </button>
                <IconButton
                  icon={Trash2}
                  label={t('common:delete')}
                  variant="destructive"
                  onClick={() => onDeleteSession(s.id)}
                />
              </li>
            )
          })}
        </ul>
      </div>
    </Drawer>
  )
}
