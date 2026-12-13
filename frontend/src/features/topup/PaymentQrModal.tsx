import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, ExternalLink, RefreshCw, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { ModalDialog } from '@/components/ui/dialog'
import { QrCode } from '@/components/ui/qr-code'
import { toast } from '@/components/ui/toast'
import { isHttpUrl } from '@/features/topup/payment'
import { apiFetch } from '@/lib/api'
import { qk } from '@/lib/query-keys'

export interface QrOrderSession {
  order_no: string
  gateway: string
  qr_code: string
  pay_amount?: string
  currency?: string
}

interface OrderRow {
  order_no: string
  status: number
}

/// 官方微信 Native / 支付宝当面付扫码支付弹层：展示纯矢量二维码并轮询 `/api/me/orders` 自动确认到账。
export function PaymentQrModal({
  order,
  kind = 'topup',
  onClose,
}: {
  order: QrOrderSession | null
  kind?: 'topup' | 'subscription'
  onClose: () => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const settledRef = useRef<string | null>(null)

  const poll = useQuery({
    queryKey: qk.myOrderPoll(order?.order_no ?? ''),
    enabled: order !== null,
    queryFn: async () => {
      const res = await apiFetch<{ data: OrderRow[] }>('/api/me/orders?limit=20')
      const matched = res.data.find((row) => row.order_no === order?.order_no)
      return matched?.status ?? 0
    },
    refetchInterval: (query) => (query.state.data === 1 ? false : 2500),
  })

  const paid = poll.data === 1

  useEffect(() => {
    if (!paid || order === null || settledRef.current === order.order_no) return
    settledRef.current = order.order_no
    toast.success(t(kind === 'subscription' ? 'portal:payQrSubSuccess' : 'portal:payQrPaidSuccess'))
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.me }),
      queryClient.invalidateQueries({ queryKey: qk.mySubscription }),
      queryClient.invalidateQueries({ queryKey: qk.myLedger }),
      queryClient.invalidateQueries({ queryKey: qk.myOrders }),
    ])
  }, [paid, order, kind, queryClient, t])

  const title =
    order?.gateway === 'wechat'
      ? t('portal:payQrWechatTitle')
      : t('portal:payQrAlipayTitle')
  const scanHint =
    order?.gateway === 'wechat'
      ? t('portal:payQrWechatHint')
      : t('portal:payQrAlipayHint')
  const amountText =
    order?.pay_amount !== undefined
      ? order.currency === 'CNY'
        ? `¥${order.pay_amount}`
        : `${order.pay_amount} ${order.currency ?? ''}`.trim()
      : null

  return (
    <ModalDialog
      open={order !== null}
      onClose={onClose}
      ariaLabel={title}
      dataSlot="payment-qr-modal"
      className="max-w-sm"
    >
      {order !== null && (
        <div className="flex flex-col gap-4 p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-foreground">{title}</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">{scanHint}</p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('common:close')}
              onClick={onClose}
            >
              <X aria-hidden className="h-4 w-4" />
            </Button>
          </div>

          {amountText !== null && (
            <div className="flex items-baseline justify-between rounded-lg border border-border/70 bg-muted/35 px-3.5 py-2.5">
              <span className="text-xs text-muted-foreground">{t('portal:payQrPayable')}</span>
              <span className="text-xl font-semibold text-foreground tabular-nums">{amountText}</span>
            </div>
          )}

          {paid ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-success-subtle-border bg-success-subtle px-4 py-8 text-center">
              <CheckCircle2 aria-hidden className="h-10 w-10 text-success-ink" />
              <p className="text-sm font-semibold text-foreground">
                {t(kind === 'subscription' ? 'portal:payQrSubSuccess' : 'portal:payQrPaidSuccess')}
              </p>
              <p className="font-mono text-xs text-muted-foreground">{order.order_no}</p>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3">
              <div className="overflow-hidden rounded-xl border border-border bg-card p-2 shadow-xs">
                <QrCode
                  value={order.qr_code}
                  label={title}
                  size={208}
                  className="block rounded-lg"
                />
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="inline-block h-2 w-2 rounded-full bg-primary motion-safe:animate-pulse" aria-hidden />
                <span>{t('portal:payQrWaiting')}</span>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs">
            <span className="shrink-0 text-muted-foreground">{t('portal:payQrOrderNo')}</span>
            <span className="min-w-0 truncate font-mono text-foreground" title={order.order_no}>
              {order.order_no}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-1.5">
              <CopyButton value={order.qr_code} label={t('portal:payQrCopyLink')} />
              {!paid && isHttpUrl(order.qr_code) && (
                <a
                  href={order.qr_code}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium text-foreground transition-[color,background-color,border-color] hover:bg-muted/60"
                >
                  <ExternalLink aria-hidden className="h-3.5 w-3.5" />
                  {t('portal:payQrOpenLink')}
                </a>
              )}
            </div>
            {paid ? (
              <Button onClick={onClose}>{t('common:close')}</Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                loading={poll.isFetching}
                onClick={() => void poll.refetch()}
              >
                <RefreshCw aria-hidden className="h-3.5 w-3.5" />
                {t('portal:payQrCheckNow')}
              </Button>
            )}
          </div>
        </div>
      )}
    </ModalDialog>
  )
}
