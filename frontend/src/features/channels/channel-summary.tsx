import { Wallet } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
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
        list ? 'md:basis-[clamp(11rem,24%,17rem)] md:has-[[role=progressbar]]:basis-[42%]' : 'peer has-[[role=progressbar]]:col-span-full',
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
