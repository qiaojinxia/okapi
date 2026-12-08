import { Check, ChevronDown, ChevronRight, Plus, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input, Label } from '@/components/ui/input'
import { OptionalSection } from '@/components/ui/optional-section'
import { cn } from '@/lib/utils'
import { KNOWN_CLIENT_TYPES, type ChannelSettings, type KnownClientType } from './types'

const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MAX_ALLOWED_CLIENTS = 32

export const CLIENT_LABELS: Record<KnownClientType, string> = {
  'claude-code': 'Claude Code',
  'codex-cli': 'Codex CLI',
  'gemini-cli': 'Gemini CLI',
  zcode: 'ZCode',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  cline: 'Cline',
  'roo-code': 'Roo Code',
  'kilo-code': 'Kilo Code',
  'droid-cli': 'Droid CLI',
  aider: 'Aider',
  continue: 'Continue',
  windsurf: 'Windsurf',
  zed: 'Zed',
  kiro: 'Kiro',
  trae: 'Trae',
  qoder: 'Qoder',
  amp: 'Amp',
  goose: 'Goose',
  augment: 'Augment',
  'claude-desktop': 'Claude Desktop',
  'cherry-studio': 'Cherry Studio',
  lobechat: 'LobeChat',
  chatbox: 'Chatbox',
  nextchat: 'NextChat',
  sillytavern: 'SillyTavern',
  'immersive-translate': 'Immersive Translate',
  dify: 'Dify',
  'openai-python': 'OpenAI Python',
  'openai-node': 'OpenAI Node',
  'anthropic-python': 'Anthropic Python',
  'anthropic-node': 'Anthropic Node',
  'vercel-ai-sdk': 'Vercel AI SDK',
  langchain: 'LangChain',
  litellm: 'LiteLLM',
  postman: 'Postman',
  'python-requests': 'python-requests',
  'python-httpx': 'python-httpx',
  axios: 'axios',
  node: 'Node fetch / undici',
  go: 'Go HTTP',
  okhttp: 'OkHttp',
  curl: 'curl',
}

const AGENT_CLIENTS: readonly KnownClientType[] = [
  'claude-code',
  'codex-cli',
  'gemini-cli',
  'zcode',
  'opencode',
  'cursor',
  'cline',
  'roo-code',
  'kilo-code',
  'droid-cli',
  'aider',
  'continue',
  'windsurf',
  'zed',
  'kiro',
  'trae',
  'qoder',
  'amp',
  'goose',
  'augment',
]

const CHAT_CLIENTS: readonly KnownClientType[] = [
  'claude-desktop',
  'cherry-studio',
  'lobechat',
  'chatbox',
  'nextchat',
  'sillytavern',
  'immersive-translate',
  'dify',
]

const SDK_AND_HTTP_CLIENTS: readonly KnownClientType[] = KNOWN_CLIENT_TYPES.filter(
  (id) => !AGENT_CLIENTS.includes(id) && !CHAT_CLIENTS.includes(id),
)

const KNOWN_SET: ReadonlySet<string> = new Set(KNOWN_CLIENT_TYPES)

export function formatClientLabel(id: string): string {
  return (CLIENT_LABELS as Record<string, string>)[id] ?? id
}

/// 渠道级客户端白名单编辑器（`channels.settings.allowed_clients`）：
/// 适用于所有协议，留空即不限制；选中一项或多项后，只有识别层命中该名单的客户端才会路由到此渠道。
export function AllowedClientsEditor({
  settings,
  onChange,
  defaultOpen,
}: {
  settings: ChannelSettings
  onChange: (settings: ChannelSettings) => void
  defaultOpen?: boolean
}) {
  const { t } = useTranslation()
  const selected = settings.allowed_clients ?? []
  const selectedSet = new Set(selected)
  const hasSdkSelected = SDK_AND_HTTP_CLIENTS.some((id) => selectedSet.has(id))
  const [showSdk, setShowSdk] = useState(hasSdkSelected)
  const [customDraft, setCustomDraft] = useState('')

  const setList = (next: string[]) => {
    const { allowed_clients: _drop, ...rest } = settings
    onChange(next.length > 0 ? { ...rest, allowed_clients: next } : rest)
  }

  const toggle = (id: string) => {
    if (selectedSet.has(id)) {
      setList(selected.filter((item) => item !== id))
      return
    }
    if (selected.length >= MAX_ALLOWED_CLIENTS) return
    setList([...selected, id])
  }

  const trimmedDraft = customDraft.trim()
  const draftInvalid = trimmedDraft !== '' && !CLIENT_ID_RE.test(trimmedDraft)
  const maxReached = selected.length >= MAX_ALLOWED_CLIENTS

  const addCustom = () => {
    if (trimmedDraft === '' || draftInvalid || maxReached) return
    if (!selectedSet.has(trimmedDraft)) {
      setList([...selected, trimmedDraft])
    }
    setCustomDraft('')
  }

  const customSelected = selected.filter((id) => !KNOWN_SET.has(id))

  const summary =
    selected.length === 0
      ? t('admin:channelOptionsDefault')
      : selected.length <= 2
        ? t('admin:allowedClientsSummaryList', { list: selected.map(formatClientLabel).join(', ') })
        : t('admin:allowedClientsSummaryCount', { n: selected.length })

  const renderChips = (items: readonly KnownClientType[]) => (
    <div className="flex flex-wrap gap-1.5">
      {items.map((id) => {
        const active = selectedSet.has(id)
        return (
          <button
            key={id}
            type="button"
            data-slot="allowed-client-chip"
            data-client-id={id}
            aria-pressed={active}
            disabled={!active && maxReached}
            title={id}
            onClick={() => toggle(id)}
            className={cn(
              'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-[color,background-color,border-color] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 disabled:cursor-not-allowed disabled:opacity-45',
              active
                ? 'border-primary-subtle-border bg-primary-soft font-medium text-primary-ink'
                : 'border-border/80 bg-card text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground',
            )}
          >
            {active && <Check aria-hidden className="h-3 w-3 shrink-0" strokeWidth={2.3} />}
            <span>{CLIENT_LABELS[id]}</span>
          </button>
        )
      })}
    </div>
  )

  return (
    <OptionalSection
      id="channel-allowed-clients"
      title={t('admin:allowedClients')}
      hint={t('admin:allowedClientsHint')}
      summary={summary}
      defaultOpen={defaultOpen || selected.length > 0}
    >
      <div className="flex flex-col gap-3.5">
        {selected.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary-subtle-border bg-primary-subtle px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {t('admin:allowedClientsSelected', { n: selected.length })}
              </span>
              {customSelected.map((id) => (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 rounded-md border border-primary-subtle-border bg-card px-2 py-0.5 font-mono text-[11px] text-primary-ink"
                >
                  {id}
                  <button
                    type="button"
                    aria-label={`${t('common:delete')} ${id}`}
                    className="cursor-pointer text-muted-foreground transition-[color,background-color,border-color] hover:text-foreground"
                    onClick={() => toggle(id)}
                  >
                    <X aria-hidden className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setList([])}>
              {t('admin:allowedClientsClear')}
            </Button>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <span className="text-[11.5px] font-medium text-muted-foreground">
            {t('admin:allowedClientsGroupAgents')}
          </span>
          {renderChips(AGENT_CLIENTS)}
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-[11.5px] font-medium text-muted-foreground">
            {t('admin:allowedClientsGroupChat')}
          </span>
          {renderChips(CHAT_CLIENTS)}
        </div>

        <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5">
          <button
            type="button"
            onClick={() => setShowSdk((v) => !v)}
            className="inline-flex w-fit cursor-pointer items-center gap-1 text-[11.5px] font-medium text-muted-foreground transition-[color,background-color,border-color] hover:text-foreground"
          >
            {showSdk ? (
              <ChevronDown aria-hidden className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight aria-hidden className="h-3.5 w-3.5" />
            )}
            <span>
              {showSdk ? t('admin:allowedClientsHideMore') : t('admin:allowedClientsShowMore')}
            </span>
          </button>
          {showSdk && (
            <div className="flex flex-col gap-2">
              <span className="sr-only">{t('admin:allowedClientsGroupSdk')}</span>
              {renderChips(SDK_AND_HTTP_CLIENTS)}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-3">
          <Label htmlFor="d-allowed-clients-custom" className="text-xs text-muted-foreground">
            {t('admin:allowedClientsCustomLabel')}
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id="d-allowed-clients-custom"
              className="max-w-xs font-mono text-base md:text-xs"
              value={customDraft}
              disabled={maxReached}
              aria-invalid={draftInvalid}
              placeholder={t('admin:allowedClientsCustomPlaceholder')}
              onChange={(e) => setCustomDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addCustom()
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={trimmedDraft === '' || draftInvalid || maxReached}
              onClick={addCustom}
            >
              <Plus aria-hidden className="h-3.5 w-3.5" />
              {t('admin:allowedClientsCustomAdd')}
            </Button>
          </div>
          {draftInvalid && (
            <p role="alert" className="text-xs text-destructive-ink">
              {t('admin:allowedClientsCustomInvalid')}
            </p>
          )}
          {maxReached && (
            <p className="text-xs text-muted-foreground">{t('admin:allowedClientsMaxReached')}</p>
          )}
        </div>
      </div>
    </OptionalSection>
  )
}
