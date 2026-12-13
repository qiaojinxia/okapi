import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CreditCard, Globe, Lock, Percent, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useConfirm } from '@/components/ui/confirm'
import { CopyButton } from '@/components/ui/copy-button'
import { TableSkeleton } from '@/components/ui/skeleton'
import { ErrorState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { usePermission } from '@/hooks/use-auth'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { invalidateSetting } from '@/lib/invalidate'
import { qk } from '@/lib/query-keys'
import { SettingEditorDrawer } from './SettingEditorDrawer'
import { containsSecret, isRecord, settingMeta } from './setting-catalog'
import type { SettingRow } from './setting-catalog'

type GatewayKey = 'payment_alipay' | 'payment_wechat' | 'payment_epay' | 'payment_stripe'

interface GatewayDescriptor {
  key: GatewayKey
  slug: 'alipay' | 'wechat' | 'epay' | 'stripe'
  required: readonly string[]
}

const GATEWAYS: readonly GatewayDescriptor[] = [
  {
    key: 'payment_alipay',
    slug: 'alipay',
    required: ['app_id', 'private_key', 'alipay_public_key'],
  },
  {
    key: 'payment_wechat',
    slug: 'wechat',
    required: ['mchid', 'appid', 'serial_no', 'api_v3_key', 'private_key', 'platform_public_key'],
  },
  {
    key: 'payment_epay',
    slug: 'epay',
    required: ['gateway_url', 'pid', 'key'],
  },
  {
    key: 'payment_stripe',
    slug: 'stripe',
    required: ['secret_key', 'webhook_secret'],
  },
]

function rowOrDefault(rows: readonly SettingRow[], key: string, fallbackValue: unknown): SettingRow {
  return (
    rows.find((row) => row.key === key) ?? {
      key,
      value: fallbackValue,
      is_secret: false,
      configured: false,
      registered: true,
      updated_at: null,
    }
  )
}

function gatewayState(row: SettingRow, required: readonly string[]): 'active' | 'incomplete' | 'unset' {
  if (!isRecord(row.value)) return 'unset'
  const hasAny = Object.values(row.value).some((v) => v !== null && v !== undefined && String(v).trim() !== '')
  if (!hasAny) return 'unset'
  const complete = required.every((field) => typeof row.value === 'object' && row.value !== null && typeof (row.value as Record<string, unknown>)[field] === 'string' && String((row.value as Record<string, unknown>)[field]).trim() !== '')
  return complete ? 'active' : 'incomplete'
}

function formatRate(value: unknown): string | null {
  if (typeof value !== 'number' || value <= 0) return null
  return String(value / 1000)
}

/// 支付与收款配置面板：集中管理支付宝、微信支付 v3、易支付、Stripe、回调基址与充值返利。
/// 复用 `SettingEditorDrawer` 进行结构化校验与脱敏密钥还原，只读管理员仅浏览状态与回调地址。
export function PaymentCard() {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const can = usePermission()
  const canWrite = can('settings.write')
  const { confirm, dialog } = useConfirm()
  const [editing, setEditing] = useState<SettingRow | null>(null)

  const settings = useQuery({
    queryKey: qk.adminSettings,
    queryFn: () => apiFetch<{ data: SettingRow[] }>('/admin/settings'),
  })

  const save = useMutation({
    mutationFn: (arg: { key: string; value: unknown; disabled?: boolean }) =>
      apiFetch('/admin/settings', { method: 'POST', body: { key: arg.key, value: arg.value } }),
    onSuccess: (_res, arg) => {
      toast.success(arg.disabled ? t('admin:paymentDisabled') : t('common:saved'))
      setEditing(null)
      void invalidateSetting(queryClient, arg.key)
    },
  })

  if (settings.isError) {
    return <ErrorState message={describeError(settings.error)} onRetry={() => void settings.refetch()} />
  }
  if (settings.isPending) {
    return <TableSkeleton rows={4} cols={2} />
  }

  const rows = settings.data?.data ?? []
  const siteUrlRow = rowOrDefault(rows, 'site_url', '')
  const affRow = rowOrDefault(rows, 'aff_percent_bp', 0)
  const rawSiteUrl = typeof siteUrlRow.value === 'string' ? siteUrlRow.value.trim().replace(/\/+$/, '') : ''
  const callbackOrigin = rawSiteUrl || window.location.origin

  const gatewayCards = GATEWAYS.map((gw) => {
    const row = rowOrDefault(rows, gw.key, null)
    const state = gatewayState(row, gw.required)
    return { ...gw, row, state }
  })
  const activeCount = gatewayCards.filter((g) => g.state === 'active').length
  const affValue = typeof affRow.value === 'number' ? affRow.value : 0

  return (
    <div className="flex min-w-0 flex-col gap-4" data-slot="payment-settings">
      {dialog}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <CardTitle className="flex items-center gap-2 text-base">
              <CreditCard aria-hidden className="h-4 w-4 text-primary" />
              <span>{t('admin:paymentGatewaysTitle')}</span>
            </CardTitle>
            <CardDescription>{t('admin:paymentGatewaysHint')}</CardDescription>
          </div>
          <Badge variant={activeCount > 0 ? 'success' : 'muted'} dot>
            {t('admin:paymentActiveCount', { n: activeCount, total: GATEWAYS.length })}
          </Badge>
        </CardHeader>

        <CardContent className="flex flex-col gap-4">
          {rawSiteUrl === '' && (
            <Alert tone="warning">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{t('admin:paymentSiteUrlMissing')}</span>
                {canWrite && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setEditing(siteUrlRow)}
                  >
                    {t('admin:paymentSiteUrlAction')}
                  </Button>
                )}
              </div>
            </Alert>
          )}

          <div className="grid gap-3 md:grid-cols-2">
            {gatewayCards.map(({ key, slug, row, state }) => {
              const meta = settingMeta(key)
              const label = t(meta.label)
              const value = isRecord(row.value) ? row.value : null
              const callbackUrl = `${callbackOrigin}/pay/callback/${slug}`
              const rate = value ? formatRate(value.usd_to_cny_milli) : null
              const alipayProduct =
                key === 'payment_alipay' && value
                  ? value.product === 'f2f'
                    ? t('admin:settingAlipayProductF2f')
                    : t('admin:settingAlipayProductPage')
                  : null
              const summaryText =
                key === 'payment_alipay' && typeof value?.app_id === 'string' && value.app_id.trim() !== ''
                  ? t('admin:settingAlipaySummary', { id: value.app_id })
                  : key === 'payment_wechat' && typeof value?.mchid === 'string' && value.mchid.trim() !== ''
                    ? t('admin:settingMerchantSummary', { id: value.mchid })
                    : key === 'payment_epay' && typeof value?.pid === 'string' && value.pid.trim() !== ''
                      ? t('admin:settingMerchantSummary', { id: value.pid })
                      : key === 'payment_stripe' && typeof value?.api_base === 'string' && value.api_base.trim() !== ''
                        ? value.api_base
                        : null

              return (
                <article
                  key={key}
                  aria-label={label}
                  data-payment-gateway={slug}
                  className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border bg-background/60 p-4"
                >
                  <div className="flex flex-col gap-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="text-sm font-semibold text-foreground">{label}</h3>
                        <p className="mt-1 text-xs leading-5 text-muted-foreground">{t(meta.description)}</p>
                      </div>
                      <Badge
                        variant={state === 'active' ? 'success' : state === 'incomplete' ? 'warning' : 'muted'}
                        dot
                        className="shrink-0"
                      >
                        {t(
                          state === 'active'
                            ? 'admin:settingSet'
                            : state === 'incomplete'
                              ? 'admin:settingIncomplete'
                              : 'admin:settingUnset',
                        )}
                      </Badge>
                    </div>

                    {(summaryText || alipayProduct || rate || containsSecret(row.value)) && (
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                        {summaryText && <span className="truncate font-mono text-foreground/85">{summaryText}</span>}
                        {alipayProduct && <Badge variant="info">{alipayProduct}</Badge>}
                        {rate && (
                          <span className="tabular-nums">{t('admin:paymentRateLabel', { rate })}</span>
                        )}
                        {containsSecret(row.value) && (
                          <span className="inline-flex items-center gap-1 text-[11px]">
                            <Lock aria-hidden className="h-3 w-3" />
                            {t('admin:settingSecretsHidden')}
                          </span>
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-2 text-xs">
                      <div className="min-w-0">
                        <span className="text-[11px] font-medium text-muted-foreground">
                          {t('admin:settingPayCallbackUrl')}
                        </span>
                        <code className="mt-0.5 block truncate font-mono text-[11px] text-foreground/90" title={callbackUrl}>
                          {callbackUrl}
                        </code>
                      </div>
                      <CopyButton value={callbackUrl} label={t('admin:settingPayCallbackUrl')} size="xs" />
                    </div>
                  </div>

                  {canWrite && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                      <code className="text-[11px] text-muted-foreground">{key}</code>
                      <div className="flex items-center gap-1.5">
                        {state !== 'unset' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={save.isPending}
                            onClick={() =>
                              confirm({
                                title: t('admin:paymentDisableTitle', { name: label }),
                                description: t('admin:paymentDisableDesc'),
                                confirmLabel: t('admin:paymentDisable'),
                                tone: 'destructive',
                                onConfirm: () => save.mutate({ key, value: null, disabled: true }),
                              })
                            }
                          >
                            <Trash2 aria-hidden className="h-3.5 w-3.5" />
                            {t('admin:paymentDisable')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant={state === 'active' ? 'outline' : 'default'}
                          aria-label={t('admin:settingConfigureName', { name: label })}
                          onClick={() => setEditing(row)}
                        >
                          {t('admin:settingConfigure')}
                        </Button>
                      </div>
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('admin:paymentExtraTitle')}</CardTitle>
          <CardDescription>{t('admin:paymentExtraHint')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          <article
            aria-label={t('admin:settingSiteUrl')}
            className="flex min-w-0 items-start justify-between gap-3 rounded-xl border border-border bg-background/60 p-4"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <Globe aria-hidden className="h-4 w-4 text-primary" />
                <span>{t('admin:settingSiteUrl')}</span>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">{t('admin:settingSiteUrlDesc')}</p>
              <div className="pt-1">
                {rawSiteUrl ? (
                  <code className="block truncate font-mono text-xs text-foreground" title={rawSiteUrl}>
                    {rawSiteUrl}
                  </code>
                ) : (
                  <Badge variant="muted">{t('admin:settingUnset')}</Badge>
                )}
              </div>
            </div>
            {canWrite && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                aria-label={t('admin:settingConfigureName', { name: t('admin:settingSiteUrl') })}
                onClick={() => setEditing(siteUrlRow)}
              >
                {t('admin:settingConfigure')}
              </Button>
            )}
          </article>

          <article
            aria-label={t('admin:settingReferral')}
            className="flex min-w-0 items-start justify-between gap-3 rounded-xl border border-border bg-background/60 p-4"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <Percent aria-hidden className="h-4 w-4 text-primary" />
                <span>{t('admin:settingReferral')}</span>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">{t('admin:settingReferralDesc')}</p>
              <div className="pt-1 text-sm font-semibold tabular-nums">
                {(affValue / 100).toLocaleString(i18n.language, { maximumFractionDigits: 2 })}%{' '}
                <span className="font-normal text-muted-foreground">{t('admin:settingRebateUnit')}</span>
              </div>
            </div>
            {canWrite && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                aria-label={t('admin:settingConfigureName', { name: t('admin:settingReferral') })}
                onClick={() => setEditing(affRow)}
              >
                {t('admin:settingConfigure')}
              </Button>
            )}
          </article>
        </CardContent>
      </Card>

      {editing && (
        <SettingEditorDrawer
          key={editing.key}
          row={editing}
          siteUrl={rawSiteUrl || undefined}
          pending={save.isPending}
          onCancel={() => setEditing(null)}
          onSave={(value) => save.mutate({ key: editing.key, value })}
        />
      )}
    </div>
  )
}
