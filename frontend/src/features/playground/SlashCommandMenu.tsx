import { Bot, Eraser, FileDown, FolderOpen, ListTodo, MessageSquare, Plus, Wrench } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

export type SlashCommandId = 'agent' | 'chat' | 'new' | 'files' | 'plan' | 'tools' | 'clear' | 'export'

export interface SlashCommandDef {
  id: SlashCommandId
  command: string
  descKey: string
  icon: typeof Bot
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { id: 'agent', command: '/agent', descKey: 'portal:agentSlashAgent', icon: Bot },
  { id: 'chat', command: '/chat', descKey: 'portal:agentSlashChat', icon: MessageSquare },
  { id: 'new', command: '/new', descKey: 'portal:agentSlashNew', icon: Plus },
  { id: 'files', command: '/files', descKey: 'portal:agentSlashFiles', icon: FolderOpen },
  { id: 'plan', command: '/plan', descKey: 'portal:agentSlashPlan', icon: ListTodo },
  { id: 'tools', command: '/tools', descKey: 'portal:agentSlashTools', icon: Wrench },
  { id: 'export', command: '/export', descKey: 'portal:agentSlashExport', icon: FileDown },
  { id: 'clear', command: '/clear', descKey: 'portal:agentSlashClear', icon: Eraser },
]

export function matchSlashCommands(draft: string): SlashCommandDef[] {
  if (!draft.startsWith('/') || /\s/.test(draft)) return []
  const prefix = draft.toLowerCase()
  return SLASH_COMMANDS.filter((c) => c.command.startsWith(prefix))
}

/// 输入框顶部轻量级斜杠命令面板（借鉴 OpenCode / pi-agent 交互）。
export function SlashCommandMenu({
  commands,
  selectedIndex,
  onSelect,
}: {
  commands: SlashCommandDef[]
  selectedIndex: number
  onSelect: (id: SlashCommandId) => void
}) {
  const { t } = useTranslation()
  if (commands.length === 0) return null
  return (
    <div
      role="listbox"
      data-slot="playground-slash-menu"
      aria-label={t('portal:agentSlashMenuLabel')}
      className="flex flex-col gap-0.5 rounded-xl border border-border bg-card p-1.5 shadow-popover"
    >
      {commands.map((cmd, idx) => {
        const Icon = cmd.icon
        const active = idx === selectedIndex
        return (
          <button
            key={cmd.id}
            type="button"
            role="option"
            aria-selected={active}
            onMouseDown={(e) => {
              e.preventDefault()
              onSelect(cmd.id)
            }}
            className={cn(
              'flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
              active ? 'bg-primary-soft text-primary-ink' : 'text-foreground hover:bg-muted/60',
            )}
          >
            <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
            <code className="font-mono font-semibold">{cmd.command}</code>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{t(cmd.descKey)}</span>
          </button>
        )
      })}
    </div>
  )
}
