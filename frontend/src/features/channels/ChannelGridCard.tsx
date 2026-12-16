import {
  Activity,
  Copy,
  Ellipsis,
  ExternalLink,
  FilePlus2,
  Gauge,
  Globe,
  KeyRound,
  Loader2,
  MessageSquareText,
  Pencil,
  Pin,
  ShieldCheck,
  Trash2,
  Wallet,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { ActionGroup, ICON_BUTTON_CLASS, IconButton } from '@/components/ui/icon-button'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/menu'
import { Switch } from '@/components/ui/switch'
import { Tooltip } from '@/components/ui/tooltip'
import { formatClientLabel } from '@/features/channels/AllowedClientsEditor'
import { ChannelQuotaCell } from '@/features/channels/account-controls/ChannelQuotaCell'
import { useAccountCapabilities } from '@/features/channels/account-controls/api'
import type { ChannelEditFocus } from '@/features/channels/ChannelDrawer'
import {
  ChannelUsage,
  Health24h,
  KeyStateDetail,
  KeyStateSummary,
  LastBalance,
  LastProbe,
  type ChannelUsageRow,
} from '@/features/channels/ChannelHealthCell'
import { ProviderChip, ProviderMark } from '@/features/channels/ProviderChip'
import {
  balanceSupported,
  costMilliToRatio,
  isOAuthProvider,
  providerConsoleUrl,
  type ChannelRow,
} from '@/features/channels/types'
import type { ChannelRow as ChannelStatRow } from '@/features/stats/types'
import { maskAccount, maskChannelName } from '@/lib/mask'
import { cn } from '@/lib/utils'

function hostOf(base: string): string {
  try {
    return new URL(base).host
  } catch {
    return base
  }
}

export interface ChannelGridCardProps {
  channel: ChannelRow
  enabled: boolean
  orphan: boolean
  selected: boolean
  rowHealth: 'normal' | 'warning' | 'destructive' | 'disabled'
  rowStat: ChannelStatRow | undefined
  hourlyStart?: number
  rowUsage: ChannelUsageRow | undefined
  usageSettled: boolean
  egress?: { label: string; title: string; mono: boolean }
  testing: boolean
  balancing: boolean
  pinning: boolean
  statusPending: boolean
  onTogglePick: () => void
  onToggleStatus: (on: boolean) => void
  onTogglePin: () => void
  onTest: () => void
  onBalance: () => void
  onEdit: (focus?: ChannelEditFocus) => void
  onTry: () => void
  onVerify: () => void
  onDuplicate: () => void
  onUseAsTemplate: () => void
  onDelete: () => void
}

/// 横向网格视图下的渠道卡片：顶部身份与控制 / 中部 24h 绿色成功率柱 / 底部额度余额与 30 天用量。
export function ChannelGridCard({
  channel: c,
  enabled,
  orphan,
  selected,
  rowHealth,
  rowStat,
  hourlyStart,
  rowUsage,
  usageSettled,
  egress,
  testing,
  balancing,
  pinning,
  statusPending,
  onTogglePick,
  onToggleStatus,
  onTogglePin,
  onTest,
  onBalance,
  onEdit,
  onTry,
  onVerify,
  onDuplicate,
  onUseAsTemplate,
  onDelete,
}: ChannelGridCardProps) {
  const { t } = useTranslation()
  const { descriptor } = useAccountCapabilities(c.provider)
  const displayName = maskChannelName(c.name, c.keys.map((k) => k.account_label))
  const plans = [...new Set(c.keys.map((k) => k.account_plan).filter((v): v is string => Boolean(v)))]
  const accounts = [...new Set(c.keys.map((k) => k.account_label).filter((v): v is string => Boolean(v)))]
  const extra = accounts.filter((label) => label !== c.name)
  const consoleUrl = providerConsoleUrl(c.provider, c.api_base)
  const host = !isOAuthProvider(c.provider, descriptor) && c.api_base ? hostOf(c.api_base) : null
  const pools = c.pools ?? []
  const hasKeyAlert = enabled && c.keys.length > 0 && c.keys.some((k) => k.status !== 1)
  const supportsBalance = balanceSupported(c.provider, descriptor)
  const canQueryBalance = enabled && supportsBalance
  const pinned = Boolean(c.pinned)

  return (
    <article
      data-slot="channel-card"
      data-layout="card"
      data-selected={selected || undefined}
      data-enabled={enabled || undefined}
      data-pinned={pinned || undefined}
      data-health={rowHealth}
      className={cn(
        'group/row @container/channel relative flex h-full min-w-0 flex-col justify-between overflow-hidden rounded-xl border bg-card shadow-card transition-[border-color,box-shadow,background-color] duration-150',
        // 与列表行同理：屏幕外的卡片跳过样式、布局与绘制，滚到附近才渲染（占位取卡片常见高度）
        '[content-visibility:auto] [contain-intrinsic-block-size:auto_280px]',
        selected
          ? 'border-primary/50 bg-primary-subtle ring-1 ring-primary-soft-border'
          : rowHealth === 'destructive'
            ? 'border-destructive-subtle-border hover:border-destructive/50'
            : rowHealth === 'warning'
              ? 'border-warning-subtle-border hover:border-warning/55'
              : pinned
                ? 'border-primary-subtle-border hover:border-primary/50 hover:shadow-card-hover'
                : enabled
                  ? 'border-border/80 hover:border-border hover:shadow-card-hover'
                  : 'border-border/65 bg-card/70 hover:border-border/90 hover:bg-card/90',
      )}
    >
      {/* 左侧 3px 圆角语义状态条 */}
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute top-3 bottom-3 left-[3px] w-[3px] rounded-full transition-[color,background-color,border-color]',
          selected
            ? 'bg-primary'
            : rowHealth === 'destructive'
              ? 'bg-destructive'
              : rowHealth === 'warning'
                ? 'bg-warning'
                : pinned
                  ? 'bg-primary/55'
                  : enabled
                    ? 'bg-transparent group-hover/row:bg-primary/45'
                    : 'bg-transparent',
        )}
      />

      {/* 顶部：身份与控制（flex-1 让同行卡片的 24h 柱状带与底部遥测带水平对齐） */}
      <div className="flex-1 space-y-2.5 px-4 pt-3.5 pb-3">
        <div className="flex flex-col gap-2 @min-[29rem]/channel:flex-row @min-[29rem]/channel:items-center">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Checkbox
              srLabel={t('admin:batchPick', { name: displayName })}
              checked={selected}
              onChange={onTogglePick}
            />
            <ProviderMark
              provider={c.provider}
              size="sm"
              className={cn(enabled ? 'group-hover/row:scale-[1.03]' : 'opacity-45 grayscale')}
            />
            <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5">
              <button
                type="button"
                data-slot="channel-name"
                onClick={() => onEdit()}
                className={cn(
                  'min-h-6 min-w-0 cursor-pointer line-clamp-2 rounded-sm text-left text-[14.5px] leading-5 font-semibold tracking-[-0.012em] underline-offset-2 [overflow-wrap:anywhere] transition-colors hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                  !enabled && 'text-muted-foreground',
                )}
                title={displayName}
              >
                {displayName}
              </button>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                #{c.id}
              </span>
              {pinned && (
                <span
                  data-slot="channel-pinned-badge"
                  className="inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded bg-primary-soft px-1.5 text-[10.5px] font-medium text-primary-ink ring-1 ring-inset ring-primary-soft-border"
                >
                  <Pin aria-hidden className="h-2.5 w-2.5 fill-current" />
                  {t('admin:channelPinned')}
                </span>
              )}
              {consoleUrl !== null && (
                <a
                  href={consoleUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="-my-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-[opacity,color,background-color] group-hover/row:opacity-100 group-focus-within/row:opacity-100 hover:bg-primary-soft hover:text-primary-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring [@media(hover:none)]:opacity-100"
                  title={t('admin:providerConsole')}
                  aria-label={t('admin:providerConsole')}
                >
                  <ExternalLink aria-hidden className="size-4" />
                </a>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 max-md:border-t max-md:border-border/60 max-md:pt-2">
            <Switch
              hideLabel
              className="[&>span:last-child]:mt-0 max-md:min-h-11 max-md:min-w-11 max-md:items-center max-md:justify-center"
              label={t('admin:channelScheduleToggle', { name: displayName })}
              checked={enabled}
              disabled={statusPending}
              onChange={onToggleStatus}
            />
            <ActionGroup label={t('common:actions')}>
              <IconButton
                icon={Pin}
                label={pinned ? t('admin:channelUnpin') : t('admin:channelPin')}
                mobileLabel={pinned ? t('admin:channelUnpin') : t('admin:channelPinShort')}
                pressed={pinned}
                loading={pinning}
                onClick={onTogglePin}
                className={cn(pinned && '[&_svg]:fill-current')}
              />
              <IconButton
                icon={Activity}
                label={t('admin:testChannel')}
                mobileLabel={t('admin:testChannel')}
                loading={testing}
                onClick={onTest}
              />
              <IconButton
                icon={Pencil}
                label={t('common:edit')}
                mobileLabel={t('common:edit')}
                onClick={() => onEdit()}
              />
              <Menu
                strategy="fixed"
                className="min-w-44"
                trigger={
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={t('admin:channelMoreActions')}
                    data-caption={t('admin:channelMoreShort')}
                    className={ICON_BUTTON_CLASS}
                  >
                    <Ellipsis aria-hidden />
                  </Button>
                }
              >
                <MenuItem icon={MessageSquareText} onSelect={onTry}>
                  {t('admin:channelTryAction')}
                </MenuItem>
                <MenuItem icon={ShieldCheck} onSelect={onVerify}>
                  {t('admin:channelVerifyAction')}
                </MenuItem>
                {supportsBalance && (
                  <MenuItem icon={Wallet} disabled={balancing} onSelect={onBalance}>
                    {t('admin:balanceQuery')}
                  </MenuItem>
                )}
                <MenuItem icon={Gauge} onSelect={() => onEdit('limits')}>
                  {t('admin:channelLimitsTitle')}
                </MenuItem>
                <MenuItem icon={Copy} onSelect={onDuplicate}>
                  {t('admin:duplicate')}
                </MenuItem>
                <MenuItem icon={FilePlus2} onSelect={onUseAsTemplate}>
                  {t('admin:channelUseAsTemplate')}
                </MenuItem>
                <MenuSeparator />
                <MenuItem icon={Trash2} destructive onSelect={onDelete}>
                  {t('common:delete')}
                </MenuItem>
              </Menu>
            </ActionGroup>
          </div>
        </div>

        {/* 状态与测活行 */}
        <div data-slot="channel-status" className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <ProviderChip provider={c.provider} plans={plans} compact className={cn(!enabled && 'opacity-75')} />
          <KeyStateSummary
            keys={c.keys}
            enabled={enabled}
            onInspectKeys={() => onEdit(c.keys.length === 0 ? 'conn' : 'keys')}
          />
          {orphan && (
            <Tooltip
              content={
                <div className="w-[240px] max-w-full space-y-2 text-left">
                  <div className="flex items-start gap-2 text-[11.5px] leading-relaxed text-foreground">
                    <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-destructive" />
                    <span>{t('admin:poolOrphanWarning')}</span>
                  </div>
                  <div className="border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground">
                    {t('admin:channelClickPools')}
                  </div>
                </div>
              }
            >
              <button
                type="button"
                onClick={() => onEdit('pools')}
                className="inline-flex min-h-[22px] shrink-0 cursor-pointer items-center rounded-md bg-destructive-soft px-2 py-0 text-[11px] font-medium whitespace-nowrap text-destructive-ink ring-1 ring-inset ring-destructive-soft-border outline-none transition-[color,background-color,border-color] hover:bg-destructive/16 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                {t('admin:channelOrphan')}
              </button>
            </Tooltip>
          )}
          <div className="ml-auto">
            <LastProbe probe={c.last_test} probing={testing} onProbe={onTest} />
          </div>
        </div>

        {/* 紧凑路由摘要行 */}
        <div
          data-slot="channel-meta"
          className={cn(
            'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] leading-5 text-muted-foreground',
            !enabled && 'opacity-80',
          )}
        >
          {pools.length > 0 && (
            <button
              type="button"
              onClick={() => onEdit('pools')}
              className="inline-flex h-[19px] max-w-[8.5rem] shrink-0 cursor-pointer items-center truncate rounded-md bg-muted px-1.5 font-mono text-[11px] font-medium text-foreground/85 ring-1 ring-inset ring-border/75 outline-none transition-[color,background-color,border-color] hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              title={pools.join(', ')}
            >
              {pools.length <= 2 ? pools.join(', ') : `${pools[0]} +${pools.length - 1}`}
            </button>
          )}
          {(c.settings?.allowed_clients?.length ?? 0) > 0 && (
            <button
              type="button"
              data-slot="channel-allowed-clients"
              onClick={() => onEdit('clients')}
              title={`${c.settings!.allowed_clients!.map(formatClientLabel).join(', ')} · ${t('admin:channelClickClients')}`}
              className="inline-flex h-[19px] max-w-[10rem] shrink-0 cursor-pointer items-center gap-1 truncate rounded-md bg-primary-soft px-1.5 text-[11px] font-medium text-primary-ink ring-1 ring-inset ring-primary-soft-border outline-none transition-[color,background-color,border-color] hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
            >
              <ShieldCheck aria-hidden className="h-3 w-3 shrink-0" />
              <span className="truncate">
                {c.settings!.allowed_clients!.length <= 2
                  ? c.settings!.allowed_clients!.map(formatClientLabel).join(', ')
                  : `${formatClientLabel(c.settings!.allowed_clients![0]!)} +${c.settings!.allowed_clients!.length - 1}`}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => onEdit('models')}
            className="-mx-1 shrink-0 cursor-pointer rounded px-1 font-medium whitespace-nowrap text-foreground/80 outline-none transition-[color,background-color,border-color] hover:bg-accent/80 hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
          >
            {t('admin:channelModelCount', { n: c.models.length })}
          </button>
          <button
            type="button"
            onClick={() => onEdit('schedule')}
            className="-mx-1 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 whitespace-nowrap tabular-nums outline-none transition-[color,background-color,border-color] hover:bg-accent/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
          >
            <span>
              {t('admin:priority')}{' '}
              <span className={cn(c.priority > 0 ? 'font-semibold text-foreground' : 'font-medium text-foreground/75')}>
                {c.priority}
              </span>
            </span>
            {c.cost_milli !== 1000 && (
              <span className="rounded bg-primary-soft px-1 py-px font-mono text-[10.5px] font-semibold text-primary-ink ring-1 ring-inset ring-primary-soft-border">
                ×{costMilliToRatio(c.cost_milli)}
              </span>
            )}
          </button>
          {c.keys.length > 1 && (
            <button
              type="button"
              onClick={() => onEdit('keys')}
              className="inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-md bg-muted/75 px-1.5 text-[11px] font-medium text-foreground/80 tabular-nums ring-1 ring-inset ring-border/65 outline-none transition-[color,background-color,border-color] hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
            >
              <KeyRound aria-hidden className="h-3 w-3 opacity-75" />
              {c.keys.length}
            </button>
          )}
          {extra.length > 0 ? (
            <span
              data-slot="channel-account"
              className="max-w-[11rem] truncate text-foreground/80"
              title={accounts.map(maskAccount).join('\n')}
            >
              {maskAccount(extra[0])}
            </span>
          ) : (
            host !== null && (
              <span
                data-slot="channel-host"
                className="max-w-[11rem] truncate font-mono text-[11px] text-muted-foreground"
                title={c.api_base ?? undefined}
              >
                {host}
              </span>
            )
          )}
          {egress !== undefined && (
            <button
              type="button"
              data-slot="channel-egress"
              onClick={() => onEdit('egress')}
              className="-mx-1 inline-flex min-w-0 cursor-pointer items-center gap-1 rounded px-1 outline-none transition-[color,background-color,border-color] hover:bg-accent/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              aria-label={`${t('admin:channelStatusEgress')}: ${egress.label} · ${t('admin:channelClickEgress')}`}
            >
              <Globe aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground/70" strokeWidth={1.8} />
              <span className={cn('max-w-[8.5rem] truncate text-[11px]', egress.mono && 'tabular-nums')} title={egress.title}>
                {egress.label}
              </span>
            </button>
          )}
        </div>

        {hasKeyAlert && (
          <KeyStateDetail keys={c.keys} enabled={enabled} onInspect={() => onEdit('keys')} />
        )}
      </div>

      {/* 中部核心：24 小时成功率绿色柱状条 */}
      <div data-slot="channel-health" className="border-t border-border/55 px-4 py-3">
        <Health24h
          stat={rowStat}
          hourlyStart={hourlyStart}
          channel={{ id: c.id, name: c.name, provider: c.provider }}
          layout="card"
        />
      </div>

      {/* 底部遥测带：左额度/余额，右 30 天用量 */}
      <div className="border-t border-border/60 bg-muted/30 px-4 py-2.5">
        <div className="grid grid-cols-1 items-center gap-2.5 @min-[21rem]/channel:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
          <div data-slot="channel-quota" className="flex min-w-0 flex-col justify-center gap-1.5">
            <div
              title={enabled ? t('admin:channelClickLimits') : undefined}
              onClick={(e) => {
                if (!enabled) return
                if ((e.target as HTMLElement).closest('button, a')) return
                onEdit('limits')
              }}
              className={cn(
                'min-w-0 empty:hidden',
                enabled && '-mx-1.5 -my-0.5 cursor-pointer rounded-lg px-1.5 py-0.5 transition-[color,background-color,border-color] hover:bg-accent/65',
              )}
            >
              <ChannelQuotaCell
                channelId={c.id}
                provider={c.provider}
                control={c.settings?.account_control}
                enabled={enabled}
                fallback={
                  c.last_balance ? null : canQueryBalance ? (
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[11px] leading-4 font-medium text-muted-foreground">
                        {t('admin:channelColQuota')}
                      </span>
                      <button
                        type="button"
                        disabled={balancing}
                        onClick={onBalance}
                        className="-ml-1.5 inline-flex w-fit cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-primary-ink outline-none transition-[color,background-color,border-color] hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 disabled:cursor-wait disabled:opacity-60"
                      >
                        {balancing ? (
                          <Loader2 aria-hidden className="h-3 w-3 animate-spin" />
                        ) : (
                          <Wallet aria-hidden className="h-3 w-3" />
                        )}
                        {t('admin:balanceQuery')}
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[11px] leading-4 font-medium text-muted-foreground">
                        {t('admin:channelColQuota')}
                      </span>
                      <span className="text-sm leading-5 text-muted-foreground" aria-hidden>—</span>
                    </div>
                  )
                }
              />
            </div>
            <LastBalance
              balance={c.last_balance}
              refreshing={balancing}
              onRefresh={supportsBalance ? onBalance : undefined}
            />
          </div>
          <div className="flex min-w-0 flex-col justify-center">
            <ChannelUsage usage={rowUsage} channelId={c.id} settled={usageSettled} />
          </div>
        </div>
      </div>
    </article>
  )
}
