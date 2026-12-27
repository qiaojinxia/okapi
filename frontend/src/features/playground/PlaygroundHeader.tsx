import {
  Ellipsis,
  Eraser,
  FileDown,
  History,
  KeyRound,
  MessageSquare,
  PanelRight,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { PlaygroundMode } from './agent-sessions'
import { ModelPicker } from './ModelPicker'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { IconButton, ICON_BUTTON_CLASS } from '@/components/ui/icon-button'
import { Menu, MenuItem } from '@/components/ui/menu'
import { Tooltip } from '@/components/ui/tooltip'
import type { PricingModel } from '@/features/public-pricing/types'
import { cn } from '@/lib/utils'

interface PlaygroundHeaderProps {
  modelValue: string
  available: string[]
  catalog: PricingModel[]
  factor: number | null
  locale: string
  onSelectModel: (model: string) => void
  mode: PlaygroundMode
  onModeChange: (mode: PlaygroundMode) => void
  keyReady: boolean
  keyPending: boolean
  hasSelectedKey: boolean
  keyName: string
  effectiveGroup: string
  workspaceOpen: boolean
  workspaceBadgeCount: number
  onToggleWorkspace: () => void
  onOpenSessions: () => void
  hasTurns: boolean
  onExport: () => void
  nothingToClear: boolean
  onConfirmClear: () => void
  configOpen: boolean
  hasCustomSettings: boolean
  onOpenConfig: () => void
}

export const PlaygroundHeader = memo(function PlaygroundHeader({
  modelValue,
  available,
  catalog,
  factor,
  locale,
  onSelectModel,
  mode,
  onModeChange,
  keyReady,
  keyPending,
  hasSelectedKey,
  keyName,
  effectiveGroup,
  workspaceOpen,
  workspaceBadgeCount,
  onToggleWorkspace,
  onOpenSessions,
  hasTurns,
  onExport,
  nothingToClear,
  onConfirmClear,
  configOpen,
  hasCustomSettings,
  onOpenConfig,
}: PlaygroundHeaderProps) {
  const { t } = useTranslation()
  return (
    <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b border-border/70 px-2 py-1.5 sm:px-4 @min-[50rem]/playground:grid-cols-[minmax(0,auto)_minmax(16rem,1fr)_auto] @min-[50rem]/playground:py-2">
      <div className="flex min-w-0 max-w-80 items-center">
        <ModelPicker
          value={modelValue}
          available={available}
          catalog={catalog}
          factor={factor}
          locale={locale}
          emptyHint={t('portal:playgroundNoModels')}
          onSelect={onSelectModel}
        />
      </div>
      <div className="col-span-full row-start-2 flex min-w-0 items-center justify-between gap-2 @min-[50rem]/playground:col-span-1 @min-[50rem]/playground:row-start-1 @min-[50rem]/playground:col-start-2 @min-[50rem]/playground:justify-start">
        <div role="group" data-slot="playground-mode-switch" aria-label={t('portal:agentModeSwitch')}
          className="inline-flex shrink-0 items-center rounded-lg border border-border/80 bg-muted/45 p-0.5">
          {(['chat', 'agent'] as const).map(kind => {
            const Icon = kind === 'chat' ? MessageSquare : Sparkles
            return <button key={kind} type="button" aria-pressed={mode === kind} onClick={() => onModeChange(kind)}
              className={cn('inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-md px-2 text-[13px] font-medium transition-colors outline-none focus-visible:outline-2 focus-visible:outline-ring md:min-h-7',
                mode === kind ? 'bg-card text-primary-ink shadow-xs' : 'text-muted-foreground hover:text-foreground')}>
              <Icon aria-hidden className="size-3.5 max-[360px]:hidden" />
              {t(kind === 'chat' ? 'portal:agentModeChat' : 'portal:agentModeAgent')}
            </button>
          })}
        </div>
        <button type="button" data-slot="playground-identity" aria-haspopup="dialog" onClick={onOpenConfig}
          className="flex min-h-11 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground outline-none hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-ring md:min-h-8">
          {keyReady ? <>
            {hasSelectedKey && <KeyRound aria-hidden className="size-3.5 shrink-0" />}
            <span className="truncate font-medium text-foreground" title={keyName}>{keyName}</span>
            {effectiveGroup && <span className="max-w-24 shrink-0 truncate tabular-nums max-sm:max-w-[4.5rem]" title={t('portal:playgroundKeyGroup', { group: effectiveGroup })}>· {effectiveGroup}</span>}
          </> : <span>{t(keyPending ? 'common:loading' : 'portal:playgroundChooseKey')}</span>}
        </button>
      </div>

      <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-self-end gap-0.5 @min-[50rem]/playground:col-start-3">
        {(mode === 'agent' || workspaceBadgeCount > 0) && (
          <Tooltip content={t('portal:agentWorkspaceToggle')}>
            <Button
              type="button"
              variant={workspaceOpen ? 'secondary' : 'ghost'}
              size="sm"
              aria-label={t('portal:agentWorkspaceToggle')}
              aria-pressed={workspaceOpen}
              onClick={onToggleWorkspace}
              className="h-11 min-w-11 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground md:h-8"
            >
              <PanelRight aria-hidden className="h-4 w-4" />
              <span className="hidden md:inline">{t('portal:agentWorkspaceShort')}</span>
              {workspaceBadgeCount > 0 && (
                <Badge variant="muted" className="min-h-4 px-1.5 py-0 font-mono text-[10px] tabular-nums">
                  {workspaceBadgeCount}
                </Badge>
              )}
            </Button>
          </Tooltip>
        )}
        <div className="hidden items-center gap-0.5 @min-[50rem]/playground:flex">
          <IconButton icon={History} label={t('portal:agentSessionsTitle')} onClick={onOpenSessions} />
          <IconButton icon={FileDown} label={t('portal:playgroundExport')} disabled={!hasTurns} onClick={onExport} />
          <IconButton icon={Eraser} label={t('portal:playgroundClear')} disabled={nothingToClear} onClick={onConfirmClear} />
        </div>
        <div className="flex @min-[50rem]/playground:hidden">
          <Menu strategy="fixed" trigger={<Button type="button" variant="ghost" size="icon" className={ICON_BUTTON_CLASS} aria-label={t('common:moreActions')}><Ellipsis aria-hidden /></Button>}>
            <MenuItem icon={History} onSelect={onOpenSessions}>{t('portal:agentSessionsTitle')}</MenuItem>
            <MenuItem icon={FileDown} disabled={!hasTurns} onSelect={onExport}>{t('portal:playgroundExport')}</MenuItem>
            <MenuItem icon={Eraser} destructive disabled={nothingToClear} onSelect={onConfirmClear}>{t('portal:playgroundClear')}</MenuItem>
          </Menu>
        </div>
        <Tooltip content={t('portal:playgroundSettings')}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('portal:playgroundSettings')}
            aria-expanded={configOpen}
            onClick={onOpenConfig}
            className="relative h-11 w-11 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground md:h-8 md:w-8"
          >
            <SlidersHorizontal className="h-4 w-4" />
            {hasCustomSettings && (
              <span aria-hidden className="absolute top-2 right-2 h-1.5 w-1.5 rounded-full bg-primary md:top-1.5 md:right-1.5" />
            )}
          </Button>
        </Tooltip>
      </div>
    </header>
  )
})
