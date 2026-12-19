import { Wallet } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tooltip } from '@/components/ui/tooltip'
import { ChannelQuotaCell } from './account-controls/ChannelQuotaCell'
import { ChannelUsage, Health24h, LastBalance } from './ChannelHealthCell'
import { shownChannelName, type EnrichedChannelRow, type ReportState } from './useChannelsPage'
import { cn } from '@/lib/utils'

export interface ChannelSummaryData extends Pick<EnrichedChannelRow, 'channel' | 'enabled' | 'rowStat' | 'rowUsage'> {
  healthState: ReportState
  usageState: ReportState
  balancing: boolean
  onBalance: () => void
}

export function ChannelConcurrency({ channel, onEdit }: { channel: EnrichedChannelRow['channel']; onEdit: () => void }) {
  const { t } = useTranslation()
  if (channel.keys.length !== 1) return null
  return <button type="button" data-slot="channel-concurrency" onClick={onEdit}
    className="-mx-1 min-h-6 rounded px-1 font-medium whitespace-nowrap tabular-nums underline decoration-muted-foreground/60 decoration-dotted underline-offset-4 transition-colors hover:text-primary-ink hover:decoration-solid focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-9">
    {t('admin:channelConcurrencyChip', { value: channel.keys[0].max_concurrency ?? t('team:noLimit') })}
  </button>
}

interface PoolActionProps {
  onEdit?: () => void
}

export function ChannelPoolWarning({ onEdit }: PoolActionProps) {
  const { t } = useTranslation()
  const badge = 'inline-flex min-h-[22px] items-center rounded-md bg-destructive-soft px-2 text-[11px] font-medium text-destructive-ink ring-1 ring-inset ring-destructive-soft-border'
  if (!onEdit) return <span className={badge} title={t('admin:poolOrphanWarning')}>{t('admin:channelPoolContact')}</span>
  return (
    <Tooltip content={
      <div className="w-[240px] max-w-full space-y-2 text-left">
        <div className="flex items-start gap-2 text-[11.5px] leading-relaxed text-foreground">
          <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-destructive" />
          <span>{t('admin:poolOrphanWarning')}</span>
        </div>
        <div className="border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground">{t('admin:channelClickPools')}</div>
      </div>
    }>
      <button type="button" onClick={onEdit}
        className={cn(badge, 'shrink-0 cursor-pointer whitespace-nowrap outline-none transition-[color,background-color,border-color] hover:bg-destructive/16 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70')}>
        {t('admin:channelOrphan')}
      </button>
    </Tooltip>
  )
}

interface ChannelPoolsProps extends PoolActionProps {
  pools: string[]
  layout?: 'list' | 'card'
}

export function ChannelPools({ pools, layout = 'list', onEdit }: ChannelPoolsProps) {
  const { t } = useTranslation()
  if (!pools.length) return null
  const full = pools.join(', ')
  const label = pools.length <= 2 ? full : `${pools[0]} +${pools.length - 1}`
  const width = layout === 'list' ? 'max-w-[9rem]' : 'max-w-[8.5rem]'
  if (!onEdit && pools.length === 1) return <span className="text-muted-foreground [overflow-wrap:anywhere]">{full}</span>
  const trigger = onEdit ? (
    <button type="button" onClick={onEdit} title={layout === 'card' ? full : undefined}
      className={cn(width, 'truncate rounded font-medium outline-none transition-colors hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring')}>
      {label}
    </button>
  ) : (
    <span tabIndex={0} className={cn(width, 'cursor-help truncate rounded text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring')}>
      {label}
    </span>
  )
  if (layout === 'card' && onEdit) return trigger
  return (
    <Tooltip openOnClick={!onEdit} content={
      <div className="max-w-64 space-y-2 text-left">
        <div className="flex items-center justify-between gap-3 border-b border-border/60 pb-1.5 text-[11px] font-medium text-muted-foreground">
          <span>{t('admin:poolsTitle')}</span>
          <span className="tabular-nums">{pools.length}</span>
        </div>
        <div className="flex flex-wrap gap-1">
          {pools.map(p => (
            <code key={p} className="rounded bg-muted/85 px-1.5 py-0.5 font-mono text-[11px] text-foreground/90 ring-1 ring-inset ring-border/60 [overflow-wrap:anywhere]">{p}</code>
          ))}
        </div>
        {onEdit && <div className="border-t border-border/55 pt-1.5 text-[11px] text-muted-foreground">{t('admin:channelClickPools')}</div>}
      </div>
    }>
      {trigger}
    </Tooltip>
  )
}

interface ScheduleSwitchProps {
  name: string
  enabled: boolean
  disabled: boolean
  onChange: (enabled: boolean) => void
}

export function ChannelScheduleSwitch({ name, enabled, disabled, onChange }: ScheduleSwitchProps) {
  const { t } = useTranslation()
  return (
    <div className="relative flex shrink-0 items-center gap-1">
      <Switch hideLabel label={t('admin:channelScheduleToggle', { name })} checked={enabled} disabled={disabled} onChange={onChange}
        className="min-h-6 items-center justify-center before:absolute before:inset-0 max-md:min-h-12 max-md:min-w-11 max-md:pb-[18px] [&>span:last-child]:mt-0" />
      <span aria-hidden className="pointer-events-none text-xs whitespace-nowrap text-muted-foreground max-md:absolute max-md:inset-x-0 max-md:bottom-1 max-md:text-center max-md:text-[11px] max-md:leading-4">
        {t('admin:channelScheduleLabel')}
      </span>
    </div>
  )
}

interface SummaryProps extends ChannelSummaryData {
  layout?: 'list' | 'card'
  supportsBalance: boolean
  onLimits?: () => void
}

export function ChannelSummary({ channel, enabled, supportsBalance, balancing, onBalance, onLimits, rowStat, rowUsage, healthState, usageState, layout = 'list' }: SummaryProps) {
  const { t } = useTranslation()
  const list = layout === 'list'
  const showHealth = healthState !== 'hidden'
  const showUsage = usageState !== 'hidden' && usageState !== 'error'
  const emptyHealth = healthState === 'error' ? t('admin:timelineOpen')
    : healthState === 'partial' && !rowStat ? t('admin:channelStatsMissing') : t('admin:health24hIdle')
  const queryBalance = enabled && supportsBalance && !channel.last_balance
  return (
    <div data-slot="channel-summary" className={cn('grid min-w-0 grid-cols-1 items-center gap-x-3 gap-y-1.5 border-t border-border/60 px-3.5 py-2',
      list ? 'md:flex md:gap-3 md:px-4 md:@max-[52rem]/channel:has-[[role=progressbar]]:grid md:@max-[52rem]/channel:grid-cols-[minmax(0,1fr)_11.5rem]'
        : '@min-[21rem]/cards:grid-cols-2 @min-[45rem]/cards:content-between @min-[45rem]/cards:items-start [content-visibility:auto] [contain-intrinsic-block-size:auto_140px]',
      !showHealth && !showUsage && 'has-[[data-slot=channel-quota]:empty]:hidden')}>
      {showHealth && <div data-slot="channel-health" className={cn('@container/health col-span-full min-w-0', list && 'md:flex-1')}>
        {healthState === 'loading' ? <Skeleton className="h-11 w-full" /> : (
          <Health24h stat={rowStat} emptyLabel={emptyHealth}
            channel={{ id: channel.id, displayName: shownChannelName(channel), provider: channel.provider }} layout={layout} />
        )}
      </div>}
      <div data-slot="channel-quota" className={cn('flex min-w-0 flex-col gap-2 empty:hidden',
        list ? 'md:basis-[clamp(11rem,24%,17rem)] md:@min-[52rem]/channel:basis-[42%] md:[&_[data-slot=channel-balance]]:max-w-[17rem]' : 'peer has-[[role=progressbar]]:col-span-full',
        list && showHealth && 'md:border-l md:border-border/60 md:pl-3 md:@max-[52rem]/channel:has-[[role=progressbar]]:border-l-0 md:@max-[52rem]/channel:has-[[role=progressbar]]:pl-0',
        !showUsage && 'col-span-full',
        list && !showHealth && !showUsage && 'md:flex-1')}>
        <ChannelQuotaCell channelId={channel.id} provider={channel.provider} control={channel.settings?.account_control}
          enabled={enabled} onLimits={onLimits} fallback={queryBalance && (
            <Button size="sm" variant="ghost" className="w-fit max-w-full text-primary-ink max-md:min-h-11" loading={balancing} onClick={onBalance}>
              <Wallet aria-hidden className="size-4" />{t('admin:balanceQuery')}
            </Button>
          )} />
        <LastBalance balance={channel.last_balance} refreshing={balancing} onRefresh={supportsBalance ? onBalance : undefined} />
      </div>
      {showUsage && <div className={cn('min-w-0', list
        ? 'border-t border-border/60 pt-2 md:ml-auto md:basis-[clamp(11.5rem,23%,13rem)] md:border-t-0 md:border-l md:pt-0 md:pl-3'
        : 'peer-empty:col-span-full peer-has-[[role=progressbar]]:col-span-full')}>
        {usageState === 'loading' ? <Skeleton className="h-11 w-full" /> : (
          <ChannelUsage usage={rowUsage} channelId={channel.id} partial={usageState === 'partial'} />
        )}
      </div>}
    </div>
  )
}
