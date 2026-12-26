import { ArrowDown, ArrowUp, Database, Zap, ZapOff } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { Tooltip } from '@/components/ui/tooltip'
import { formatNumber } from '@/lib/intl-cache'
import { cn } from '@/lib/utils'
import { cacheRead, cacheReadShare, cacheWrite } from './types'
import type { LogRow } from './types'

/** Cache quantities are input subsets, not additional tokens or guaranteed savings. */
export const LogTokenUsage = memo(function LogTokenUsage({ row, compact = false }: { row: Pick<LogRow, 'usage' | 'usage_details_recorded'>; compact?: boolean }) {
  const { t, i18n } = useTranslation(), locale = i18n.language
  const read = cacheRead(row), write = cacheWrite(row)
  const hit = read !== null && read > 0, writing = write !== null && write > 0
  const share = cacheReadShare(row, locale)
  const missing = t(row.usage_details_recorded ? 'logs:unreported' : 'logs:notRecorded')
  const number = (value: number) => formatNumber(value, locale)
  // 按字符计费的行与按 Token 计费的行共用同一套外壳、图标块和字号，列表里上下两行读起来是同一种东西。
  if (row.usage.input_unit === 'characters') return <div data-slot="log-character-usage" className={cn('grid w-full gap-0.5 text-left text-xs leading-4 tabular-nums whitespace-nowrap', compact ? 'min-w-52' : 'min-w-72')}>
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-info-soft text-info-ink"><ArrowDown aria-hidden className="h-3 w-3" /></span>
      <span className="text-muted-foreground">{t('logs:inputCharacters')}</span>
      <span className="font-semibold text-foreground">{row.usage.input_characters == null ? '—' : number(row.usage.input_characters)}</span>
    </span>
    {/* 占位行：与 Token 行的缓存标签行等高，两种行的第一行落在同一个位置 */}
    <span aria-hidden className="h-4" />
  </div>
  const readHint = hit && share ? (
    <div className="w-[244px] max-w-full space-y-1.5 text-left whitespace-normal">
      <div className="flex items-center gap-1.5 border-b border-border/60 pb-1.5 text-[11.5px] font-medium text-foreground">
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
        <span>{t('logs:cacheInputShare', { percent: share })}</span>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('logs:cacheHitHint', { n: number(read) })}</p>
    </div>
  ) : hit ? t('logs:cacheHitHint', { n: number(read) })
    : read === 0 ? t('logs:cacheMissHint') : t('logs:cacheReadMissing', { state: missing })
  const writeHint = write === null ? t('logs:cacheWriteMissing', { state: missing }) : t('logs:cacheWriteHint', { n: number(write) })
  const chip = 'inline-flex h-4 items-center gap-1 rounded border px-1 text-[11px] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70'
  const neutral = 'border-transparent bg-muted/60 text-muted-foreground'
  const unknown = 'border-dashed border-border bg-transparent text-muted-foreground'

  return <div data-slot="log-token-usage" className={cn('grid w-full gap-0.5 text-left text-xs leading-4 tabular-nums whitespace-nowrap', compact ? 'min-w-52' : 'min-w-72')}>
    <div className={cn('grid items-center', compact ? 'grid-cols-[minmax(6.75rem,auto)_minmax(0,1fr)] gap-x-2.5' : 'grid-cols-2 gap-4')}>
      <span data-slot="token-input" className="inline-flex items-center gap-1.5">
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-info-soft text-info-ink"><ArrowDown aria-hidden className="h-3 w-3" /></span>
        <span className="text-muted-foreground">{t('logs:inputShort')}</span>
        <span className="font-semibold text-foreground">{number(row.usage.prompt_tokens)}</span>
      </span>
      <span data-slot="token-output" className="inline-flex items-center gap-1.5">
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-primary-soft text-primary-ink"><ArrowUp aria-hidden className="h-3 w-3" /></span>
        <span className="text-muted-foreground">{t('logs:outputShort')}</span>
        <span className="font-semibold text-foreground">{number(row.usage.completion_tokens)}</span>
      </span>
    </div>
    <div data-slot="token-cache" className="flex items-center gap-1.5">
      <Tooltip content={readHint}>
        <span data-slot="cache-read" data-state={hit ? 'hit' : read === 0 ? 'empty' : 'missing'} tabIndex={0}
          aria-label={`${t('logs:cacheRead')} ${read === null ? missing : number(read)}`}
          className={cn(chip, hit ? 'border-transparent bg-success-soft font-medium text-success-ink' : read === null ? unknown : neutral)}>
          {read === 0 ? <ZapOff aria-hidden className="h-3 w-3 shrink-0" /> : <Zap aria-hidden className="h-3 w-3 shrink-0" />}
          <span>{read === null ? '—' : number(read)}</span>
          {hit && share && <span className="ml-0.5 border-l border-current/20 pl-1" aria-label={t('logs:cacheInputShare', { percent: share })}>{share}</span>}
        </span>
      </Tooltip>
      <Tooltip content={writeHint}>
        <span data-slot="cache-write" data-state={writing ? 'write' : write === 0 ? 'empty' : 'missing'} tabIndex={0}
          aria-label={`${t('logs:cacheWrite')} ${write === null ? missing : number(write)}`}
          className={cn(chip, writing ? 'border-transparent bg-warning-soft text-warning-ink' : write === null ? unknown : neutral)}>
          <Database aria-hidden className="h-3 w-3 shrink-0" />
          <span>{write === null ? '—' : number(write)}</span>
        </span>
      </Tooltip>
    </div>
  </div>
})
