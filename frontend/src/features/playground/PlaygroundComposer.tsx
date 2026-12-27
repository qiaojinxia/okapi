import {
  FileCode2,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Play,
  Send,
  Square,
  Wrench,
} from 'lucide-react'
import { memo, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { Ref } from 'react'
import { useTranslation } from 'react-i18next'
import type { PlaygroundMode } from './agent-sessions'
import type { WorkspaceFile } from './agent-tools'
import type { WorkspaceTab } from './AgentWorkspacePanel'
import type { AgentExecutionPolicy } from './settings'
import { matchSlashCommands, SlashCommandMenu, type SlashCommandId } from './SlashCommandMenu'
import type { ToolsParse } from './tools'
import type { AgentRunState } from './use-chat-stream'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'

export interface PlaygroundComposerHandle {
  setDraft: (value: string) => void
  focus: () => void
}

interface PlaygroundComposerProps {
  ref?: Ref<PlaygroundComposerHandle>
  inputId: string
  mode: PlaygroundMode
  onHasDraftChange?: (hasDraft: boolean) => void
  busy: boolean
  paramsOk: boolean
  agentState: AgentRunState
  keyIssue: string | null
  keyBlocked: boolean
  keysError: boolean
  onRetryKeys: () => void
  trialFailure: boolean
  onRetryTrial: () => void
  modelDenied: boolean
  catalogTrial: boolean
  noModel: boolean
  paramsInvalid: boolean
  toolsError: ToolsParse['error']
  onOpenConfig: () => void
  files: Record<string, WorkspaceFile>
  onOpenArtifact: (path: string) => void
  onOpenWorkspaceTab: (tab: WorkspaceTab) => void
  onAttachFiles: (list: FileList | null) => Promise<void>
  modelValue: string
  enabledToolGroupCount: number
  activeMcpCount: number
  agentPolicy: AgentExecutionPolicy
  hasCustomSettings: boolean
  onRunSlashCommand: (cmd: SlashCommandId) => void
  onSend: (text: string) => boolean
  onStop: () => void
  onContinueAgent: () => void
}

export const PlaygroundComposer = memo(function PlaygroundComposer({
  ref,
  inputId,
  mode,
  onHasDraftChange,
  busy,
  paramsOk,
  agentState,
  keyIssue,
  keyBlocked,
  keysError,
  onRetryKeys,
  trialFailure,
  onRetryTrial,
  modelDenied,
  catalogTrial,
  noModel,
  paramsInvalid,
  toolsError,
  onOpenConfig,
  files,
  onOpenArtifact,
  onOpenWorkspaceTab,
  onAttachFiles,
  modelValue,
  enabledToolGroupCount,
  activeMcpCount,
  agentPolicy,
  hasCustomSettings,
  onRunSlashCommand,
  onSend,
  onStop,
  onContinueAgent,
}: PlaygroundComposerProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const attachInputRef = useRef<HTMLInputElement>(null)
  // 输入草稿独立驻留在输入栏内部，敲字时只重渲染本组件，不波及整棵对话历史树。
  const [draft, setDraft] = useState('')
  const [slashIndex, setSlashIndex] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)

  const hasDraft = draft.trim() !== ''
  useEffect(() => {
    onHasDraftChange?.(hasDraft)
  }, [hasDraft, onHasDraftChange])

  useImperativeHandle(
    ref,
    () => ({
      setDraft: (value: string) => {
        setDraft(value)
        setSlashDismissed(false)
        setSlashIndex(0)
      },
      focus: () => inputRef.current?.focus(),
    }),
    [],
  )

  const slashMatches = useMemo(() => (slashDismissed ? [] : matchSlashCommands(draft)), [draft, slashDismissed])
  const safeSlashIndex = slashMatches.length > 0 ? slashIndex % slashMatches.length : 0
  const activeCommand = slashMatches[safeSlashIndex]

  const selectSlash = (cmd: SlashCommandId) => {
    setDraft('')
    setSlashIndex(0)
    onRunSlashCommand(cmd)
  }

  const submit = () => {
    if (activeCommand) {
      selectSlash(activeCommand.id)
      return
    }
    if (onSend(draft)) {
      setDraft('')
      setSlashDismissed(false)
      setSlashIndex(0)
    }
  }

  const fileCount = Object.keys(files).length
  const policyLabel =
    agentPolicy === 'auto' ? t('portal:agentPolicyAutoShort') : t('portal:agentPolicyApproveShort')

  return (
    <div className="shrink-0 px-3 pt-2 pb-3 sm:px-6 sm:pb-4">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
        {agentState.active && (
          <div
            role="status"
            data-slot="agent-run-banner"
            className="flex items-center justify-between gap-2 rounded-xl border border-primary-soft-border bg-primary-subtle px-3 py-1.5 text-xs text-primary-ink"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin" />
              <span className="truncate font-medium">
                {agentState.runningTool
                  ? t('portal:agentStatusRunningTool', {
                      step: agentState.step,
                      max: agentState.maxSteps,
                      tool: agentState.runningTool,
                    })
                  : t('portal:agentStatusThinking', {
                      step: agentState.step,
                      max: agentState.maxSteps,
                    })}
              </span>
            </div>
          </div>
        )}

        {agentState.hitStepLimit && !busy && (
          <div
            role="status"
            data-slot="agent-step-limit"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning-soft-border bg-warning-soft px-3 py-2 text-xs text-warning-ink"
          >
            <span>{t('portal:agentStepLimitNotice', { n: agentState.maxSteps })}</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="bg-card text-foreground"
              disabled={!paramsOk}
              onClick={onContinueAgent}
            >
              <Play className="h-3 w-3" />
              {t('portal:agentContinue')}
            </Button>
          </div>
        )}

        {(keyIssue || modelDenied || trialFailure || toolsError !== null || noModel || paramsInvalid) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-warning-ink" role="status">
            {keyIssue && <span>{keyIssue}</span>}
            {keyBlocked && <button type="button" onClick={onOpenConfig} className="font-medium underline underline-offset-2 max-md:min-h-11">{t('portal:playgroundChooseKey')}</button>}
            {keyBlocked && keysError && <Button type="button" size="sm" variant="outline" onClick={onRetryKeys}>{t('common:retry')}</Button>}
            {trialFailure && <><span>{t('portal:playgroundTrialFailed')}</span>
              <Button type="button" size="sm" variant="outline" onClick={onRetryTrial}>{t('common:retry')}</Button></>}
            {modelDenied && <span>{t(catalogTrial ? 'portal:playgroundTrialDenied' : 'portal:playgroundModelDenied')}</span>}
            {noModel && <span>{t('portal:playgroundNeedModel')}</span>}
            {paramsInvalid && (
              <button
                type="button"
                className="rounded-sm underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                onClick={onOpenConfig}
              >
                {t('portal:playgroundParamsInvalid')}
              </button>
            )}
            {toolsError !== null && (
              <button
                type="button"
                className="rounded-sm underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                onClick={onOpenConfig}
              >
                {t(toolsError === 'syntax' ? 'portal:playgroundToolsSyntax' : 'portal:playgroundToolsShape')}
              </button>
            )}
          </div>
        )}

        {slashMatches.length > 0 && (
          <SlashCommandMenu
            commands={slashMatches}
            selectedIndex={safeSlashIndex}
            onSelect={selectSlash}
          />
        )}

        <form
          className="rounded-2xl border border-input bg-background/60 shadow-card transition-[border-color,background-color] focus-within:border-primary focus-within:bg-card focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-primary/45"
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          {fileCount > 0 && mode === 'agent' && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border/50 px-3 py-2">
              {Object.keys(files)
                .sort()
                .slice(0, 6)
                .map((path) => (
                  <button
                    key={path}
                    type="button"
                    onClick={() => onOpenArtifact(path)}
                    className="inline-flex max-w-44 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground/85 hover:bg-muted"
                  >
                    {files[path]?.kind === 'image' ? (
                      <ImageIcon aria-hidden className="h-3 w-3 shrink-0 text-primary-ink" />
                    ) : (
                      <FileCode2 aria-hidden className="h-3 w-3 shrink-0 text-primary-ink" />
                    )}
                    <span className="truncate">{path}</span>
                  </button>
                ))}
              {fileCount > 6 && (
                <button
                  type="button"
                  onClick={() => onOpenWorkspaceTab('files')}
                  className="cursor-pointer rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                >
                  +{fileCount - 6}
                </button>
              )}
            </div>
          )}

          <textarea
            ref={inputRef}
            id={inputId}
            rows={2}
            className="block max-h-48 min-h-14 w-full resize-none overflow-y-auto bg-transparent px-4 pt-3 pb-1.5 font-sans text-base leading-6 text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground md:text-sm"
            value={draft}
            placeholder={
              mode === 'agent'
                ? t('portal:agentInputPlaceholder')
                : t('portal:playgroundInputPlaceholder')
            }
            aria-label={t('portal:playgroundInputPlaceholder')}
            onChange={(e) => {
              setDraft(e.target.value)
              setSlashDismissed(false)
              setSlashIndex(0)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
              if (activeCommand) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  const step = e.key === 'ArrowDown' ? 1 : -1
                  setSlashIndex((i) => (i + step + slashMatches.length) % slashMatches.length)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setSlashDismissed(true)
                  return
                }
                if (e.key === 'Tab' && !e.shiftKey) {
                  e.preventDefault()
                  submit()
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
          />
          <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-2.5">
            <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
              <Tooltip content={t('portal:agentAttachFile')}>
                <button
                  type="button"
                  aria-label={t('portal:agentAttachFile')}
                  onClick={() => attachInputRef.current?.click()}
                  className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary/70"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              <input
                ref={attachInputRef}
                type="file"
                multiple
                accept=".txt,.md,.markdown,.json,.csv,.html,.htm,.svg,.js,.ts,.tsx,.jsx,.py,.rs,.go,.yaml,.yml,.toml,.sql,.css,.sh,.png,.jpg,.jpeg,.webp,.gif,image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={(e) => {
                  void onAttachFiles(e.target.files)
                  e.target.value = ''
                }}
              />
              {modelValue && <span className="truncate font-mono">{modelValue}</span>}
              {mode === 'agent' && (
                <button
                  type="button"
                  onClick={() => onOpenWorkspaceTab('tools')}
                  className="hidden shrink-0 cursor-pointer items-center gap-1 rounded-md bg-primary-subtle px-1.5 py-0.5 text-[11px] text-primary-ink transition-colors hover:bg-primary-soft sm:inline-flex"
                >
                  <Wrench aria-hidden className="h-3 w-3" />
                  <span>
                    {activeMcpCount > 0
                      ? t('portal:agentToolsSummaryWithMcp', {
                          n: enabledToolGroupCount,
                          mcp: activeMcpCount,
                          policy: policyLabel,
                        })
                      : t('portal:agentToolsSummaryChip', {
                          n: enabledToolGroupCount,
                          policy: policyLabel,
                        })}
                  </span>
                </button>
              )}
              {hasCustomSettings && (
                <button
                  type="button"
                  onClick={onOpenConfig}
                  className="shrink-0 rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-muted-foreground outline-none transition-[color,background-color] hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                >
                  {t('portal:playgroundCustomized')}
                </button>
              )}
            </div>
            {busy ? (
              <Button type="button" variant="outline" size="sm" className="h-8 rounded-xl px-3" onClick={onStop}>
                <Square className="h-3.5 w-3.5" />
                {t('portal:playgroundStop')}
              </Button>
            ) : (
              <Button type="submit" size="sm" className="h-8 max-w-full rounded-xl px-3.5" disabled={!activeCommand && (!paramsOk || draft.trim() === '')}>
                {activeCommand ? <Play className="h-3.5 w-3.5" /> : <Send className="h-3.5 w-3.5" />}
                {activeCommand ? t('portal:playgroundRunCommand', { command: activeCommand.command }) : t('portal:playgroundSend')}
              </Button>
            )}
          </div>
        </form>
      </div>
    </div>
  )
})
