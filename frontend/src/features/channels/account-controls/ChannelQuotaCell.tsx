import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { formatUpstreamBalance } from '@/lib/money'
import type { AccountControl } from '../types'
import { useAccountCapabilities, useAccountUsage } from './api'
import type { UsageResponse } from './api'
import { CompactMeter, QuotaMeters, useResetSpan } from './QuotaMeters'
import { numberFormat } from '@/lib/intl-cache'

/// 共享 IntersectionObserver：仅对进入视口（含上下 200px 预读区）的渠道行开启额度查询与 60s 轮询，
/// 消除长列表首屏瞬间齐发 50–96 个独立额度请求的网络与渲染风暴。
const visibilityCallbacks = new WeakMap<Element, (visible: boolean) => void>()
let sharedObserver: IntersectionObserver | null = null

function getQuotaObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          visibilityCallbacks.get(entry.target)?.(entry.isIntersecting)
        }
      },
      { rootMargin: '200px 0px' },
    )
  }
  return sharedObserver
}

function useNearViewport(enabled: boolean): { ref: React.RefObject<HTMLDivElement | null>; visible: boolean } {
  const ref = useRef<HTMLDivElement | null>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!enabled) {
      setVisible(false)
      return undefined
    }
    const el = ref.current
    const observer = getQuotaObserver()
    if (!el || !observer) {
      setVisible(true)
      return undefined
    }
    visibilityCallbacks.set(el, setVisible)
    observer.observe(el)
    return () => {
      visibilityCallbacks.delete(el)
      observer.unobserve(el)
    }
  }, [enabled])
  return { ref, visible }
}

/// 列表卡片里的额度区：订阅渠道是上游各窗口的用量条（配了百分比上限的窗口带一道刻度），
/// 设了成本 / Token 上限的渠道再加「已用 / 上限」的仪表。只有这两种情况才查询，与编辑抽屉共用同一份查询缓存。
/// 无额度能力时保留余额入口，未知采样不显示成零用量。
export const ChannelQuotaCell = memo(function ChannelQuotaCell({ channelId, provider, control, enabled = true, fallback = null, onLimits }: {
  channelId: number
  onLimits?: () => void
  provider: string
  /// 这条渠道保存的账号控制（列表行自带），上限从这里读，保存后立刻跟着变
  control?: Partial<AccountControl>
  /// 停用的渠道不查额度（后端也不再为它轮询），直接走 fallback
  enabled?: boolean
  fallback?: ReactNode
}) {
  const { t } = useTranslation()
  const { capabilities } = useAccountCapabilities(provider)
  const cost = control?.local_cost ?? undefined, tokens = control?.local_tokens ?? undefined
  const capped = Boolean(cost || tokens)
  const wantsQuota = enabled && (Boolean(capabilities?.quota) || capped)
  const { ref, visible } = useNearViewport(wantsQuota)
  // 列表里仅可视区附近的行发请求与 60s 轮询（切走自动暂停轮询，保留 React Query 缓存）
  const usage = useAccountUsage(
    channelId,
    { tokens: tokens?.period ?? 'total', cost: cost?.period ?? 'total' },
    wantsQuota && visible,
    visible ? 60_000 : undefined,
  )
  // 列表里只是附加信息：响应缺字段或格式不对时不显示，绝不影响整张表
  const quotas = enabled && capabilities?.quota && Array.isArray(usage.data?.quotas) ? usage.data.quotas : []
  const observed = quotas.find(entry => entry.quota)
  const quota = observed?.quota
  const meters = quota && Array.isArray(quota.windows) && (quota.windows.length > 0 || quota.scoped?.length || quota.allowed === false)
    ? <>
        {quotas.length > 1 && <span className="text-xs text-muted-foreground">{t('admin:channelQuotaKey', { id: observed.key_id, n: quotas.length })}</span>}
        <QuotaMeters quota={quota} limits={control?.quota_limits} compact />
      </> : null
  const caps = enabled && control && usage.data && ((cost && usage.data.cost_usage) || (tokens && usage.data.token_usage))
    ? <LocalCapMeters control={control} usage={usage.data} /> : null
  if (!wantsQuota) {
    // 非额度渠道不包容器：保留父级 `empty:hidden` 语义且零 IntersectionObserver 注册
    return <>{fallback}</>
  }
  if (!meters && !caps) {
    // 必须挂在实体布局盒上（不可用 `display: contents`，否则 IntersectionObserver 永不触发）
    return <div ref={ref} className="flex min-w-0 flex-col gap-2">
      <button type="button" disabled={!onLimits} onClick={onLimits} aria-busy={visible && usage.isPending}
        className="min-h-9 rounded-md text-left text-xs text-muted-foreground outline-none hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11">
        {t('admin:channelLimitsTitle')} · {visible && usage.isPending ? t('common:loading') : t('admin:channelQuotaUnknown')}
      </button>
      {fallback}
    </div>
  }
  return (
    <div ref={ref} className={onLimits ? 'relative flex w-full min-w-0 cursor-pointer flex-col gap-2 rounded-lg hover:bg-accent/65 focus-within:outline-2 focus-within:outline-ring' : 'flex min-w-0 flex-col gap-2'} onClick={onLimits} title={onLimits ? t('admin:channelClickLimits') : undefined}>
      {meters}
      {meters && caps && <div className="h-px bg-border/50" />}
      {caps}
      {onLimits && <button type="button" className="sr-only">{t('admin:channelClickLimits')}</button>}
    </div>
  )
})

/// 成本 / Token 上限的仪表：每项独占一行竖向排列，避免「已用 / 上限」与恢复倒计时被裁断。
function LocalCapMeters({ control, usage }: { control?: Partial<AccountControl>; usage: UsageResponse }) {
  const { t, i18n } = useTranslation()
  const resetSpan = useResetSpan()
  const compact = (n: number) => numberFormat(i18n.language, { notation: 'compact', maximumFractionDigits: 1 }).format(n)
  const rows = [
    control?.local_cost && usage.cost_usage ? {
      key: 'cost', name: t('admin:channelCapCost'), period: control.local_cost.period ?? 'total',
      used: usage.cost_usage.cost_micro, cap: control.local_cost.cap_micro, ends: usage.cost_usage.window_end,
      // 和同一格里的上游余额一个写法：窄符号、两位小数，仪表行里清晰易读
      text: (n: number) => formatUpstreamBalance(n, 'USD', i18n.language, true),
    } : null,
    control?.local_tokens && usage.token_usage ? {
      key: 'tokens', name: t('admin:channelCapTokens'), period: control.local_tokens.period ?? 'total',
      used: usage.token_usage.tokens, cap: control.local_tokens.cap, ends: usage.token_usage.window_end,
      text: compact,
    } : null,
  ].filter((row) => row !== null)
  if (rows.length === 0) return null
  return (
    <div data-slot="cap-meters" className="flex w-full min-w-0 flex-col gap-2.5">
      {rows.map((row) => {
        const reached = row.used >= row.cap
        const percent = reached ? 100 : Math.max(0, Math.floor(row.used / row.cap * 100))
        const label = `${row.name} · ${t(`admin:channelPeriodShort_${row.period}`)}`
        const amount = `${row.text(row.used)} / ${row.text(row.cap)}`
        const reset = reached && row.ends ? resetSpan(Date.parse(row.ends) / 1000) : null
        return (
          <CompactMeter
            key={row.key}
            slot="cap-meter"
            layout="stacked"
            label={label}
            title={label}
            meterLabel={t('admin:channelCapMeterLabel', { name: label })}
            percent={percent}
            footerTitle={reset ? `${amount} · ${reset.full}` : amount}
            footer={
              <span className={reached ? 'truncate font-medium text-destructive-ink' : 'truncate'}>
                {!reached ? amount : reset ? t('admin:channelCapReachedUntil', { span: reset.span }) : t('admin:channelCapReached')}
              </span>
            }
          />
        )
      })}
    </div>
  )
}
