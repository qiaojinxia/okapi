import { useMutation } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { formatMoney, usdToMicro } from '@/lib/money'
import { newOperationKey } from '@/lib/operation-key'

/// 余额分区：充值/扣减 + 余额有效期。
///
/// 有效期用日期选择器而非手写 ISO8601——此前占位符是 2026-12-31T00:00:00Z，
/// 格式差一个字符后端就 400。选中的日期含当天：按管理员本地时间当天结束提交，
/// 门户也按本地日期显示到期日；提交 UTC 零点会在东八区当天早上就清零。
interface BalanceSectionProps {
  userId: number
  username: string
  onDone: () => void
  onDirtyChange: (dirty: boolean) => void
}

export function BalanceSection({ userId, username, onDone, onDirtyChange }: BalanceSectionProps) {
  const { t, i18n } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [expiry, setExpiry] = useState('')
  const [savedReason, setSavedReason] = useState('')
  const [savedExpiry, setSavedExpiry] = useState('')
  const dirty = amount !== '' || reason !== savedReason || expiry !== savedExpiry
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  // 金额或备注改了就是另一笔操作，换新键；成功后也换
  const [operationKey, setOperationKey] = useState(newOperationKey)

  // 界面按 USD 填，提交前换成 micro（后端一律 micro-USD 整数）；写不成金额的（`1e3`、`abc`）不放行
  const amountMicro = usdToMicro(amount, { signed: true })
  const credit = useMutation({
    mutationFn: () =>
      apiFetch<{ balance_after_micro: number }>(`/admin/users/${userId}/credit`, {
        method: 'POST',
        body: { amount_micro: amountMicro, reason },
        headers: { 'Idempotency-Key': operationKey },
      }),
    onSuccess: (r) => {
      toast.success(`${t('admin:balanceAfter')} ${formatMoney(r.balance_after_micro, i18n.language)}`)
      setAmount('')
      setSavedReason(reason)
      setOperationKey(newOperationKey())
      onDone()
    },
  })

  const setBalanceExpiry = useMutation({
    mutationFn: (expires_at: string | null) =>
      apiFetch(`/admin/users/${userId}/balance-expiry`, {
        method: 'POST',
        // null 表示取消有效期（永不过期）
        body: { expires_at },
      }),
    onSuccess: () => {
      setSavedExpiry(expiry)
      toast.success(t('common:saved'))
      onDone()
    },
  })
  const review = () => {
    if (amountMicro === null || amountMicro === 0) return
    const debit = amountMicro < 0
    const label = t(debit ? 'admin:workspaceUserDebit' : 'admin:workspaceUserCredit')
    confirm({
      title: label,
      description: t(debit ? 'admin:workspaceUserDeduct' : 'admin:workspaceUserAmount', {
        user: `${username} (#${userId})`, amount: formatMoney(Math.abs(amountMicro), i18n.language, 6),
      }),
      confirmLabel: label,
      tone: debit ? 'destructive' : 'default',
      onConfirm: () => credit.mutate(),
    })
  }

  return (
    <FieldGroup title={t('common:balance')} hint={t('admin:creditHint')}>
      {dialog}
      <fieldset disabled={credit.isPending} className="flex min-w-0 flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="amt">{t('admin:creditUsd')}</Label>
          <Input
            id="amt"
            className="w-28"
            inputMode="decimal"
            placeholder="10 / -10"
            value={amount}
            onChange={(e) => { setAmount(e.target.value); setOperationKey(newOperationKey()) }}
          />
        </div>
        <div className="flex min-w-32 flex-1 flex-col gap-1.5">
          <Label htmlFor="reason">{t('admin:creditReason')}</Label>
          <Input id="reason" value={reason} onChange={(e) => { setReason(e.target.value); setOperationKey(newOperationKey()) }} />
        </div>
        <Button size="sm" disabled={amountMicro === null || amountMicro === 0} loading={credit.isPending} onClick={review}>
          {t('admin:credit')}
        </Button>
      </fieldset>

      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="uexpiry">{t('admin:balanceExpiry')}</Label>
          <Input
            id="uexpiry"
            disabled={setBalanceExpiry.isPending}
            type="date"
            className="w-44"
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={setBalanceExpiry.isPending}
          onClick={() =>
            setBalanceExpiry.mutate(
              expiry === '' ? null : new Date(`${expiry}T23:59:59.999`).toISOString(),
            )
          }
        >
          {expiry === '' ? t('admin:clearExpiry') : t('common:save')}
        </Button>
      </div>
    </FieldGroup>
  )
}
