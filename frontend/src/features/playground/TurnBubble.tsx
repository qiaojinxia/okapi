import { Bot, RotateCcw, Sparkles } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { outputSpeed } from './cost'
import { Markdown } from './markdown'
import { formatDuration } from './playground-helpers'
import { ToolCallList } from './ToolCalls'
import type { Turn } from './use-chat-stream'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { IconButton } from '@/components/ui/icon-button'
import { ApiError } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatCount, formatMoneyAggregate } from '@/lib/money'
import { cn } from '@/lib/utils'

interface TurnBubbleProps {
  turn: Turn
  locale: string
  cost: number | null
  onRegenerate?: () => void
  onToolResults?: (results: Record<string, string>) => void
  onApproveTools?: (manualOverrides: Record<string, string>) => void
  onOpenArtifact?: (path: string) => void
}

/// 一条消息气泡。流式时只有最后一条的 `turn` 引用在变；其余气泡（以及打字时的整页重渲染）直接跳过。
export const TurnBubble = memo(function TurnBubble({
  turn,
  locale,
  cost,
  onRegenerate,
  onToolResults,
  onApproveTools,
  onOpenArtifact,
}: TurnBubbleProps) {
  const { t } = useTranslation()
  if (turn.role === 'user') {
    return (
      <div className="flex justify-end" data-role="user">
        <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-sm bg-muted px-4 py-2.5 text-sm leading-6 text-foreground [overflow-wrap:anywhere]">
          {turn.content}
        </div>
      </div>
    )
  }
  const done = !turn.streaming && turn.error === undefined
  const speed = turn.usage ? outputSpeed(turn.usage.completion_tokens, turn.ttftMs, turn.durationMs) : null
  return (
    <div className="flex items-start gap-3" data-role="assistant">
      <span
        aria-hidden
        className={cn(
          'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border',
          turn.agentStep
            ? 'border-primary-soft-border bg-primary-subtle text-primary-ink'
            : 'border-border bg-muted/40 text-foreground/75',
        )}
      >
        {turn.agentStep ? <Sparkles className="h-3.5 w-3.5" /> : <Bot className="h-3.5 w-3.5" />}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="min-w-0 text-sm leading-6 text-foreground">
          {turn.reasoning !== undefined && turn.reasoning !== '' && (
            <details className="config-disclosure mb-2.5 text-xs text-muted-foreground">
              <summary>{t('portal:playgroundReasoning')}</summary>
              <div className="leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.reasoning}</div>
            </details>
          )}
          {turn.content !== '' && <Markdown source={turn.content} />}
          {turn.toolCalls !== undefined && turn.toolCalls.length > 0 && (
            <ToolCallList
              calls={turn.toolCalls}
              streaming={turn.streaming === true}
              onSubmit={onToolResults}
              onApprove={onApproveTools}
              onOpenArtifact={onOpenArtifact}
            />
          )}
          {done && turn.content === '' && (!turn.toolCalls || turn.toolCalls.length === 0) && (
            <p className="text-xs italic text-muted-foreground">{t('portal:playgroundStopped')}</p>
          )}
          {turn.streaming && (
            <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-current align-text-bottom" aria-hidden />
          )}
          {turn.error !== undefined && (
            <div
              className="mt-1.5 flex flex-wrap items-start justify-between gap-2 rounded-lg border border-destructive-subtle-border bg-destructive-subtle px-3 py-2 text-xs text-destructive-ink"
              role="alert"
            >
              <div className="min-w-0 flex-1">
                {describeError(new ApiError(turn.error.status, turn.error.code, turn.error.param))}
                {turn.error.message && <span className="mt-1 block whitespace-pre-wrap">{turn.error.message}</span>}
              </div>
              {onRegenerate && (
                <Button type="button" size="xs" variant="outline" onClick={onRegenerate} className="shrink-0 bg-card text-foreground">
                  <RotateCcw className="h-3 w-3" />
                  {t('portal:playgroundRetry')}
                </Button>
              )}
            </div>
          )}
        </div>
        {(done || turn.error !== undefined) && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
            {turn.agentStep !== undefined && (
              <Badge variant="info" className="min-h-4 px-1.5 py-0 font-mono text-[10px]">
                {t('portal:agentStepBadge', { n: turn.agentStep })}
              </Badge>
            )}
            {turn.via && <Badge variant="outline">{t('portal:playgroundVia', { name: turn.via })}</Badge>}
            {done && turn.model && <span className="font-mono text-foreground/75">{turn.model}</span>}
            {done && turn.usage && (
              <span>
                {t('portal:playgroundUsage', {
                  prompt: formatCount(turn.usage.prompt_tokens, locale),
                  completion: formatCount(turn.usage.completion_tokens, locale),
                })}
                {turn.usage.cached_tokens > 0 &&
                  ` · ${t('portal:playgroundCached', { n: formatCount(turn.usage.cached_tokens, locale) })}`}
              </span>
            )}
            {done && turn.ttftMs !== undefined && (
              <span title={t('portal:playgroundTtftHint')}>
                {t('portal:playgroundTtft', { time: formatDuration(turn.ttftMs) })}
              </span>
            )}
            {done && speed !== null && (
              <span>{t('portal:playgroundSpeed', { n: speed.toFixed(speed >= 100 ? 0 : 1) })}</span>
            )}
            {done && cost !== null && (
              <span title={t('portal:playgroundCostHint')}>
                {t('portal:playgroundCost', { cost: formatMoneyAggregate(cost, locale, true) })}
              </span>
            )}
            <span className="ml-auto flex items-center gap-0.5">
              {done && turn.content !== '' && (
                <CopyButton value={turn.content} label={t('portal:playgroundCopyReply')} size="xs" />
              )}
              {onRegenerate && turn.error === undefined && (
                <IconButton icon={RotateCcw} label={t('portal:playgroundRegenerate')} onClick={onRegenerate} className="h-6 w-6" />
              )}
            </span>
          </div>
        )}
      </div>
    </div>
  )
})
