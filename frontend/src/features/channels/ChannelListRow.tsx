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
import type { ChannelGridCardProps } from '@/features/channels/ChannelGridCard'
import {
  ChannelUsage,
  Health24h,
  KeyStateDetail,
  KeyStateSummary,
  LastBalance,
  LastProbe,
} from '@/features/channels/ChannelHealthCell'
import { ProviderChip, ProviderMark } from '@/features/channels/ProviderChip'
import { shownChannelName } from '@/features/channels/useChannelsPage'
import {
  balanceSupported,
  costMilliToRatio,
  isOAuthProvider,
  providerConsoleUrl,
  type ChannelRow,
} from '@/features/channels/types'
import { maskAccount } from '@/lib/mask'
import { cn } from '@/lib/utils'

export type ChannelListRowProps = ChannelGridCardProps

/// 列表视图下的双层结构化渠道卡片行（所见即可点）：
/// - 上层：身份、出口/池/模型/调度摘要、状态胶囊、最近测活、开关与操作组；
/// - 下层：三栏遥测仪表盘（额度与余额 / 近 24h 健康与 TTFT / 近 30 天用量）。
export function ChannelListRow({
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
}: ChannelListRowProps) {
  const { t } = useTranslation()
  const { descriptor } = useAccountCapabilities(c.provider)
  const pinned = Boolean(c.pinned)
  const hasKeyAlert = enabled && c.keys.length > 0 && c.keys.some((k) => k.status !== 1)
  const supportsBalance = balanceSupported(c.provider, descriptor)
  const canQueryBalance = enabled && supportsBalance

  return (
    <tr
      data-selected={selected || undefined}
      data-enabled={enabled || undefined}
      data-pinned={pinned || undefined}
      data-health={rowHealth}
      className="group/row"
    >
      <td className="p-0 align-top">
        {/* content-visibility:auto：屏幕外的卡片跳过样式、布局与绘制（一页 50 张卡、每张近 200 个节点，
            进页时这部分占了大头）；滚到附近才渲染。占位高度按卡片常见高度给，渲染过一次就记住真实高度。
            卡片本就 overflow-hidden，菜单与提示都挂在 body 上，包含（contain）不会裁到它们。 */}
        <div
          data-slot="channel-card"
          className={cn(
            'relative overflow-hidden rounded-2xl border bg-card shadow-card transition-[border-color,box-shadow,background-color] duration-150',
            '[content-visibility:auto] [contain-intrinsic-block-size:auto_150px]',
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
          {/* 左侧 3px 圆角语义状态条：内缩避开圆角裁切，异常、置顶与选中常亮，健康态悬停轻亮 */}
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

          {/* 上层：身份与路由 + 实时状态与快捷控制 */}
          <div className="px-4 pt-3 pb-2.5 sm:px-5">
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5">
              {/* 左侧：勾选 + 品牌徽章 + 名称 / 协议档位 / 出口与路由（各项所见即可点） */}
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <div className="flex h-10 items-center">
                  <Checkbox
                    srLabel={t('admin:batchPick', { name: shownChannelName(c) })}
                    checked={selected}
                    onChange={onTogglePick}
                  />
                </div>
                <ChannelIdentity channel={c} egress={egress} onEdit={onEdit} />
              </div>

              {/* 右侧：状态胶囊 + 未入池 + 最近测活（点即重测）| 调度开关 + 动作组 */}
              <div className="flex w-full min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 max-sm:border-t max-sm:border-border/60 max-sm:pt-2 sm:w-auto sm:justify-end sm:gap-x-3 sm:pl-2">
                <div data-slot="channel-status" className="flex min-w-0 flex-wrap items-center gap-2">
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
                  <LastProbe probe={c.last_test} probing={testing} onProbe={onTest} />
                </div>

                <span aria-hidden className="hidden h-5 w-px bg-border/70 sm:inline-block" />

                <div className="flex min-w-0 items-center gap-2 max-sm:w-full max-sm:justify-between md:gap-2.5">
                  <Switch
                    hideLabel
                    className="[&>span:last-child]:mt-0 max-md:min-h-11 max-md:min-w-11 max-md:items-center max-md:justify-center"
                    label={t('admin:channelScheduleToggle', { name: shownChannelName(c) })}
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
            </div>

            {/* 异常凭证诊断条：露出错误原因，整条点击直达凭证与恢复操作 */}
            {hasKeyAlert && (
              <div className="mt-2 pl-7 sm:pl-[4.75rem]">
                <KeyStateDetail
                  keys={c.keys}
                  enabled={enabled}
                  onInspect={() => onEdit('keys')}
                />
              </div>
            )}
          </div>

          {/* 下层遥测仪表盘：三栏定比对齐——额度与余额 / 近 24h 健康与 TTFT / 近 30 天用量 */}
          <div className="border-t border-border/60 bg-muted/30 px-4 py-2.5 sm:px-5">
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-[minmax(0,1.55fr)_minmax(0,1.05fr)_minmax(11.5rem,0.72fr)] md:items-center md:gap-0 md:divide-x md:divide-border/60">
              {/* 区域一：额度仪表（点击直达额度上限）与上游余额（点时间即原地刷新） */}
              <div
                data-slot="channel-quota"
                className="flex min-w-0 flex-col justify-center gap-2 md:pr-5"
              >
                <div
                  title={enabled ? t('admin:channelClickLimits') : undefined}
                  onClick={(e) => {
                    if (!enabled) return
                    if ((e.target as HTMLElement).closest('button, a')) return
                    onEdit('limits')
                  }}
                  className={cn(
                    'min-w-0 empty:hidden',
                    enabled && '-mx-2 -my-1 cursor-pointer rounded-lg px-2 py-1 transition-[color,background-color,border-color] hover:bg-accent/65',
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
                            {balancing
                              ? <Loader2 aria-hidden className="h-3 w-3 animate-spin" />
                              : <Wallet aria-hidden className="h-3 w-3" />}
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

              {/* 区域二：近 24h 健康度与首字延迟（整块点开时间线抽屉） */}
              <div
                data-slot="channel-health"
                className="flex min-w-0 flex-col justify-center border-t border-border/45 pt-2.5 md:border-t-0 md:px-5 md:pt-0"
              >
                <Health24h
                  stat={rowStat}
                  hourlyStart={hourlyStart}
                  channel={{ id: c.id, name: c.name, provider: c.provider }}
                />
              </div>

              {/* 区域三：近 30 天花费与流量（点击直达该渠道请求日志） */}
              <div className="flex min-w-0 flex-col justify-center border-t border-border/45 pt-2.5 md:border-t-0 md:pl-5 md:pt-0">
                <ChannelUsage usage={rowUsage} channelId={c.id} settled={usageSettled} />
              </div>
            </div>
          </div>
        </div>
      </td>
    </tr>
  )
}

/// 上游地址只留主机名（完整地址在悬停提示与编辑抽屉里）；写不成地址的原样显示。
function hostOf(base: string): string {
  try {
    return new URL(base).host
  } catch {
    return base
  }
}

/// 模型悬停卡片：以等宽标签展示实际服务的模型名（超过 12 个折成 +N），比逗号串更易扫读。
function ModelPreviewCard({ models, title, hint }: { models: string[]; title: string; hint: string }) {
  if (models.length === 0) return <span>{hint}</span>
  const shown = models.slice(0, 12)
  const extra = models.length - shown.length
  return (
    <div className="max-w-72 space-y-2 text-left">
      <div className="border-b border-border/60 pb-1.5 text-[11px] font-medium text-muted-foreground">
        {title}
      </div>
      <div className="flex flex-wrap gap-1">
        {shown.map((m, idx) => (
          <code
            key={m}
            className="rounded bg-muted/85 px-1.5 py-0.5 font-mono text-[11px] text-foreground/90 ring-1 ring-inset ring-border/60"
          >
            {m}
            {idx < shown.length - 1 && <span className="sr-only">, </span>}
          </code>
        ))}
        {extra > 0 && (
          <span className="inline-flex items-center rounded bg-muted/55 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
            +{extra}
          </span>
        )}
      </div>
      <div className="border-t border-border/55 pt-1.5 text-[11px] text-muted-foreground">{hint}</div>
    </div>
  )
}

function PoolsPreviewCard({ pools, title, hint }: { pools: string[]; title: string; hint: string }) {
  return (
    <div className="max-w-64 space-y-2 text-left">
      <div className="flex items-center justify-between gap-3 border-b border-border/60 pb-1.5 text-[11px] font-medium text-muted-foreground">
        <span>{title}</span>
        <span className="tabular-nums">{pools.length}</span>
      </div>
      <div className="flex flex-wrap gap-1">
        {pools.map((p) => (
          <code
            key={p}
            className="rounded bg-muted/85 px-1.5 py-0.5 font-mono text-[11px] text-foreground/90 ring-1 ring-inset ring-border/60"
          >
            {p}
          </code>
        ))}
      </div>
      <div className="border-t border-border/55 pt-1.5 text-[11px] text-muted-foreground">{hint}</div>
    </div>
  )
}

/// 渠道身份与路由摘要块（所见即可点）：
/// 第一行：名称（点击编辑接入）+ #ID + 平台/档位胶囊 + 供应商控制台直达；
/// 第二行：账号或主机名 + 出口代理（点击直达出口配置）+ 所属池（点击直达池配置）+ 模型数（悬停见模型表、点击直达模型编辑）+ 优先级/成本（点击直达调度）+ 多 key 数。
function ChannelIdentity({
  channel: c,
  egress,
  onEdit,
}: {
  channel: ChannelRow
  egress?: { label: string; title: string; mono: boolean }
  onEdit: (focus?: ChannelEditFocus) => void
}) {
  const { t } = useTranslation()
  const { descriptor } = useAccountCapabilities(c.provider)
  const plans = [...new Set(c.keys.map((k) => k.account_plan).filter((v): v is string => Boolean(v)))]
  const accounts = [...new Set(c.keys.map((k) => k.account_label).filter((v): v is string => Boolean(v)))]
  const extra = accounts.filter((label) => label !== c.name)
  const consoleUrl = providerConsoleUrl(c.provider, c.api_base)
  const host = !isOAuthProvider(c.provider, descriptor) && c.api_base ? hostOf(c.api_base) : null
  const enabled = c.status === 1
  const pools = c.pools ?? []
  const allowedClients = c.settings?.allowed_clients ?? []
  const hasConnectionMeta = extra.length > 0 || host !== null || egress !== undefined

  return (
    <div className="flex min-w-0 flex-1 items-start gap-3">
      <ProviderMark
        provider={c.provider}
        size="md"
        className={cn(enabled ? 'group-hover/row:scale-[1.03]' : 'opacity-45 grayscale')}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {/* 第一行：主标题（点击直达编辑）+ 编号 + 平台档位 + 控制台外链 */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <button
            type="button"
            data-slot="channel-name"
            onClick={() => onEdit()}
            className={cn(
              '-my-0.5 min-h-6 max-w-full cursor-pointer truncate rounded-sm text-left text-[15px] leading-5 font-semibold tracking-[-0.012em] underline-offset-2 outline-none transition-[color,background-color,border-color] hover:text-primary-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
              !enabled && 'text-muted-foreground',
            )}
            title={shownChannelName(c)}
          >
            {shownChannelName(c)}
          </button>
          <span className="shrink-0 font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
            #{c.id}
          </span>
          {c.pinned && (
            <span
              data-slot="channel-pinned-badge"
              className="inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded bg-primary-soft px-1.5 text-[10.5px] font-medium text-primary-ink ring-1 ring-inset ring-primary-soft-border"
            >
              <Pin aria-hidden className="h-2.5 w-2.5 fill-current" />
              {t('admin:channelPinned')}
            </span>
          )}
          <ProviderChip provider={c.provider} plans={plans} compact className={cn(!enabled && 'opacity-75')} />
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

        {/* 第二行：账号/主机 · 出口 · 所属池 · 模型数 · 优先级 · 非 1.0 相对成本 · 多 key 数 */}
        <div
          data-slot="channel-meta"
          className={cn(
            'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted-foreground',
            !enabled && 'opacity-80',
          )}
        >
          {extra.length > 0 ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <span className="sr-only">{t('admin:channelAccount')}</span>
              <span
                data-slot="channel-account"
                className="max-w-[14rem] truncate text-foreground/80"
                title={accounts.map(maskAccount).join('\n')}
              >
                {maskAccount(extra[0])}
              </span>
              {extra.length > 1 && <span className="shrink-0 text-[11px]">+{extra.length - 1}</span>}
            </span>
          ) : (
            host !== null && (
              <span
                data-slot="channel-host"
                className="max-w-[14rem] truncate font-mono text-[11.5px] text-muted-foreground"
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
              <span className="inline-flex shrink-0 text-muted-foreground" title={t('admin:channelStatusEgress')}>
                <Globe aria-hidden className="h-3 w-3" strokeWidth={1.8} />
                <span className="sr-only">{t('admin:channelStatusEgress')}</span>
              </span>
              <span className={cn('max-w-[11rem] truncate text-[11.5px]', egress.mono && 'tabular-nums')} title={egress.title}>
                {egress.label}
              </span>
            </button>
          )}

          {hasConnectionMeta && (
            <span aria-hidden className="hidden h-3 w-px bg-border/80 sm:inline-block" />
          )}

          <span
            data-slot="channel-schedule"
            className="inline-flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1"
          >
            <span className="sr-only">{t('admin:channelColSchedule')}</span>
            {pools.length > 0 && (
              <Tooltip content={<PoolsPreviewCard pools={pools} title={t('admin:poolsTitle')} hint={t('admin:channelClickPools')} />}>
                <button
                  type="button"
                  onClick={() => onEdit('pools')}
                  className="inline-flex h-[19px] max-w-[9rem] shrink-0 cursor-pointer items-center truncate rounded-md bg-muted px-1.5 font-mono text-[11px] font-medium text-foreground/85 ring-1 ring-inset ring-border/75 outline-none transition-[color,background-color,border-color] hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                >
                  {pools.length <= 2 ? pools.join(', ') : `${pools[0]} +${pools.length - 1}`}
                </button>
              </Tooltip>
            )}
            <Tooltip
              content={
                <ModelPreviewCard
                  models={c.models}
                  title={t('admin:channelModelCount', { n: c.models.length })}
                  hint={t('admin:channelClickModels')}
                />
              }
            >
              <button
                type="button"
                onClick={() => onEdit('models')}
                className="-mx-1 shrink-0 cursor-pointer rounded px-1 font-medium whitespace-nowrap text-foreground/80 outline-none transition-[color,background-color,border-color] hover:bg-accent/80 hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                {t('admin:channelModelCount', { n: c.models.length })}
              </button>
            </Tooltip>
            <Tooltip content={t('admin:channelClickSchedule')}>
              <button
                type="button"
                onClick={() => onEdit('schedule')}
                className="-mx-1 inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded px-1 whitespace-nowrap tabular-nums outline-none transition-[color,background-color,border-color] hover:bg-accent/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              >
                <span>
                  {t('admin:priority')}{' '}
                  <span className={cn(c.priority > 0 ? 'font-semibold text-foreground' : 'font-medium text-foreground/75')}>
                    {c.priority}
                  </span>
                </span>
                {c.cost_milli !== 1000 && (
                  <span className="rounded bg-primary-soft px-1 py-px font-mono text-[11px] font-semibold text-primary-ink ring-1 ring-inset ring-primary-soft-border">
                    ×{costMilliToRatio(c.cost_milli)}
                  </span>
                )}
              </button>
            </Tooltip>
            {allowedClients.length > 0 && (
              <Tooltip content={`${allowedClients.map(formatClientLabel).join(', ')} · ${t('admin:channelClickClients')}`}>
                <button
                  type="button"
                  data-slot="channel-allowed-clients"
                  onClick={() => onEdit('clients')}
                  className="inline-flex h-[19px] max-w-[11rem] shrink-0 cursor-pointer items-center gap-1 truncate rounded-md bg-primary-soft px-1.5 text-[11px] font-medium text-primary-ink ring-1 ring-inset ring-primary-soft-border outline-none transition-[color,background-color,border-color] hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                >
                  <ShieldCheck aria-hidden className="h-3 w-3 shrink-0" />
                  <span className="truncate">
                    {allowedClients.length <= 2
                      ? allowedClients.map(formatClientLabel).join(', ')
                      : `${formatClientLabel(allowedClients[0]!)} +${allowedClients.length - 1}`}
                  </span>
                </button>
              </Tooltip>
            )}
            {c.keys.length > 1 && (
              <Tooltip content={t('admin:keyStateAllActive', { n: c.keys.length })}>
                <button
                  type="button"
                  onClick={() => onEdit('keys')}
                  className="inline-flex h-[19px] shrink-0 cursor-pointer items-center gap-1 rounded-md bg-muted/75 px-1.5 text-[11px] font-medium text-foreground/80 tabular-nums ring-1 ring-inset ring-border/65 outline-none transition-[color,background-color,border-color] hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                >
                  <KeyRound aria-hidden className="h-3 w-3 opacity-75" />
                  {c.keys.length}
                </button>
              </Tooltip>
            )}
          </span>
        </div>
      </div>
    </div>
  )
}
