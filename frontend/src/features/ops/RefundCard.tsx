import dayjs from 'dayjs'
import { useMutation } from '@tanstack/react-query'
import { Undo2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { ErrorState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Label } from '@/components/ui/input'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatMoney } from '@/lib/money'
import { useConfirm } from '@/components/ui/confirm'

interface RecordPreview {
  request_id: string
  user_id: number
  username: string | null
  model: string
  status: number
  amount_micro: number
  prompt_tokens: number
  completion_tokens: number
  error_code: string | null
  created_at: string
  refundable: boolean
}

interface RefundResp {
  outcome: 'refunded' | 'already_refunded'
  refunded_micro?: number
  balance_after_micro?: number
}

/// 按日志退款（§5.3）：**先查后退**两步——此前是对着一个 UUID 盲按退款，
/// 管理员看不到退的是谁的哪笔、多少钱。现在先查出账单摘要核对无误再退，
/// 且三种结局分开说：已退款（幂等，非错误）/ 未扣费不可退 / id 不存在。
export function RefundCard() {
  const { t, i18n } = useTranslation()
  const [requestId, setRequestId] = useState('')
  const latestId = useRef('')
  const [reason, setReason] = useState('')
  const [preview, setPreview] = useState<RecordPreview | null>(null)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const { confirm, dialog } = useConfirm()

  const lookup = useMutation({
    mutationFn: (id: string) =>
      apiFetch<RecordPreview>(`/admin/billing/record/${id}`),
    onSuccess: (r, id) => {
      if (id !== latestId.current || r.request_id.toLowerCase() !== id.toLowerCase()) return
      setLookupError(null)
      setPreview(r)
    },
    onError: (err, id) => {
      if (id !== latestId.current) return
      setPreview(null)
      setLookupError(describeError(err))
    },
  })

  const refund = useMutation({
    mutationFn: (operation: { request_id: string; reason: string }) =>
      apiFetch<RefundResp>('/admin/billing/refund', {
        method: 'POST',
        body: operation,
      }),
    onSuccess: (r, operation) => {
      if (r.outcome === 'refunded') {
        toast.success(
          t('admin:refundDone', {
            amount: formatMoney(r.refunded_micro ?? 0, i18n.language),
            balance: formatMoney(r.balance_after_micro ?? 0, i18n.language),
          }),
        )
      } else {
        toast.info(t('admin:refundAlready'))
      }
      // 本地同步预览状态，免得管理员以为"没退成"再点一次
      setPreview((p) => (p === null || p.request_id !== operation.request_id ? p : { ...p, status: 30, refundable: false }))
    },
    onError: (err) => toast.error(describeError(err)),
  })

  const statusBadge = (p: RecordPreview) => {
    if (p.status === 20) return <Badge variant="success">{t('admin:refundStatusOk')}</Badge>
    if (p.status === 30) return <Badge variant="muted">{t('admin:refundStatusDone')}</Badge>
    return <Badge variant="warning">{t('admin:refundStatusNotBilled')}</Badge>
  }

  return (
    <Card className="max-w-3xl">
      <CardHeader className="border-b border-border/60 pb-4">
        <CardTitle className="flex items-center gap-2">
          <Undo2 className="h-4 w-4 text-primary" />
          {t('admin:refundTitle')}
        </CardTitle>
        <CardDescription>{t('admin:refundHint')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 pt-5">
        {dialog}
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (!lookup.isPending && requestId.trim() !== '') lookup.mutate(requestId.trim())
          }}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:max-w-sm">
            <Label htmlFor="rid">{t('admin:refundRequestId')}</Label>
            <Input
              id="rid"
              className="w-full font-mono text-base md:text-xs"
              value={requestId}
              placeholder="00000000-0000-0000-0000-000000000000"
              onChange={(e) => {
                latestId.current = e.target.value.trim()
                setRequestId(e.target.value)
                setPreview(null)
                setLookupError(null)
              }}
            />
          </div>
          <Button
            type="submit"
            variant="outline"
            loading={lookup.isPending}
            disabled={lookup.isPending || requestId.trim() === ''}
          >
            {t('admin:refundLookup')}
          </Button>
        </form>

        {preview !== null && (
          <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-muted/25 p-4">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {statusBadge(preview)}
              <Badge variant="muted">
                {preview.username ?? '?'} #{preview.user_id}
              </Badge>
              <span className="font-mono text-xs">{preview.model}</span>
              <span className="font-medium">
                {formatMoney(preview.amount_micro, i18n.language)}
              </span>
              <span className="text-xs text-muted-foreground">
                {dayjs(preview.created_at).format('YYYY-MM-DD HH:mm:ss')}
              </span>
              <span className="text-xs text-muted-foreground">
                {t('admin:refundTokens', {
                  p: preview.prompt_tokens,
                  c: preview.completion_tokens,
                })}
              </span>
              {preview.error_code !== null && (
                <Badge variant="destructive">{preview.error_code}</Badge>
              )}
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex flex-1 flex-col gap-1.5">
                <Label htmlFor="rreason">{t('admin:refundReason')}</Label>
                <Input id="rreason" value={reason} onChange={(e) => setReason(e.target.value)} />
              </div>
              <Button
                loading={refund.isPending}
                disabled={refund.isPending || !preview.refundable}
                onClick={() =>
                  confirm({
                    title: t('admin:refundTitle'),
                    description: t('admin:refundConfirm', {
                      user: preview.username ?? `#${preview.user_id}`,
                      amount: formatMoney(preview.amount_micro, i18n.language),
                    }),
                    confirmLabel: t('admin:refund'),
                    onConfirm: () => refund.mutate({ request_id: preview.request_id, reason: reason.trim() }),
                  })
                }
              >
                {t('admin:refund')}
              </Button>
            </div>
            {!preview.refundable && preview.status !== 30 && (
              <p className="text-xs text-muted-foreground">{t('admin:refundNotBilledHint')}</p>
            )}
          </div>
        )}

        {lookupError !== null && <ErrorState message={lookupError} />}
      </CardContent>
    </Card>
  )
}
