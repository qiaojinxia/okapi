import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CreateResp } from '@/features/codes/types'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { useCopy } from '@/components/ui/copy-button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { Input, Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { loadAll } from '@/lib/load-all'
import { describeError } from '@/lib/i18n'
import { parseInt32, parseNonNegativeInt } from '@/lib/int32'
import { formatMoney, usdToMicro } from '@/lib/money'
import { qk } from '@/lib/query-keys'

/// 生成批次抽屉。生成后码明文只此一次可见，故结果留在抽屉里直到用户主动关闭。
export function GenerateDrawer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation()
  const [form, setForm] = useState({
    count: '10',
    amount_usd: '10',
    plan_code: '',
    bind_user_id: '',
    max_per_ip: '',
    expires_at: '',
  })
  const [result, setResult] = useState<CreateResp | null>(null)
  const [everCopied, setEverCopied] = useState(false)
  const { copied, copy } = useCopy()
  const { confirm, dialog } = useConfirm()

  const plans = useQuery({
    queryKey: qk.adminPlans,
    queryFn: async () => ({ data: await loadAll<{ plan_code: string }>('/admin/plans', (p) => p.plan_code) }),
  })

  // 写不成金额的（`1e3`、`abc`）记 0，生成按钮随之禁用
  const amountMicro = usdToMicro(form.amount_usd) ?? 0
  // 写错的限制拦下提交（null）：以前 NaN 变 undefined、字段从请求体消失，后端按"不限"生成——
  // 以为绑定到人的码实际谁都能核销
  const count = parseNonNegativeInt(form.count, 4_294_967_295)
  const bindUserId = parseNonNegativeInt(form.bind_user_id)
  const maxPerIp = parseInt32(form.max_per_ip)
  const countValid = count !== undefined && count !== null && count > 0
  const bindValid = bindUserId !== null && bindUserId !== 0
  const maxPerIpValid = maxPerIp === undefined || (maxPerIp !== null && maxPerIp > 0)

  const create = useMutation({
    mutationFn: () =>
      apiFetch<CreateResp>('/admin/redemptions', {
        method: 'POST',
        body: {
          count,
          amount_micro: amountMicro,
          plan_code: form.plan_code === '' ? undefined : form.plan_code,
          bind_user_id: bindUserId,
          max_per_ip: maxPerIp ?? undefined,
          // datetime-local 无时区，按本地时间转 UTC ISO 交给后端
          expires_at:
            form.expires_at === '' ? undefined : new Date(form.expires_at).toISOString(),
        },
      }),
    onSuccess: (data) => {
      setEverCopied(false)
      setResult(data)
      onDone()
    },
    onError: (err) => {
      setResult(null)
      toast.error(describeError(err))
    },
  })

  const copyAll = async () => {
    if (result === null) return
    const ok = await copy(result.codes.join('\n'))
    if (ok) setEverCopied(true)
  }

  const requestClose = () => {
    if (result !== null && !everCopied) {
      confirm({
        title: t('admin:redeemCloseWithoutCopyTitle'),
        description: t('admin:redeemCloseWithoutCopyDesc'),
        confirmLabel: t('admin:redeemCloseAnyway'),
        onConfirm: onClose,
      })
      return
    }
    onClose()
  }

  return (
    <>
      {dialog}
      <Drawer
        open presentation="standard" busy={create.isPending}
        onClose={requestClose}
        title={t('admin:redeemTitle')}
        description={t('admin:redeemHint')}
        footer={
          <>
            <Button variant="ghost" disabled={create.isPending} onClick={requestClose}>
              {result === null ? t('common:cancel') : t('common:close')}
            </Button>
          {result === null && (
            <Button
              disabled={create.isPending || amountMicro <= 0 || !countValid || !bindValid || !maxPerIpValid}
              onClick={() => create.mutate()}
            >
              {t('admin:redeemGenerate')}
            </Button>
          )}
        </>
      }
    >
      {result === null ? (
        <>
          <FieldGroup title={t('common:basicInfo')} hint={t('admin:redeemBasicHint')}>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="c-count">{t('admin:redeemCount')}</Label>
                <Input
                  id="c-count"
                  aria-invalid={!countValid}
                  inputMode="numeric"
                  value={form.count}
                  onChange={(e) => setForm((f) => ({ ...f, count: e.target.value }))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="c-amount">{t('admin:redeemAmount')}</Label>
                <Input
                  id="c-amount"
                  inputMode="decimal"
                  value={form.amount_usd}
                  onChange={(e) => setForm((f) => ({ ...f, amount_usd: e.target.value }))}
                />
                <span className="text-xs text-muted-foreground">
                  {t('admin:redeemFaceValue', {
                    amount: formatMoney(amountMicro, i18n.language),
                  })}
                </span>
              </div>
              <div className="col-span-2 flex flex-col gap-1.5">
                <Label htmlFor="c-plan">{t('admin:redeemPlanCode')}</Label>
                <Select
                  id="c-plan"
                  value={form.plan_code}
                  onChange={(v) => setForm((f) => ({ ...f, plan_code: v }))}
                  placeholder={t('admin:redeemNoPlan')}
                  options={(plans.data?.data ?? []).map((p) => ({
                    value: p.plan_code,
                    label: p.plan_code,
                  }))}
                />
                <span className="text-xs text-muted-foreground">
                  {t('admin:redeemPlanHint')}
                </span>
              </div>
            </div>
          </FieldGroup>

          <FieldGroup title={t('admin:redeemLimits')} hint={t('admin:redeemLimitsHint')}>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="c-bind">{t('admin:redeemBindUser')}</Label>
                <Input
                  id="c-bind"
                  aria-invalid={!bindValid}
                  inputMode="numeric"
                  value={form.bind_user_id}
                  placeholder={t('admin:redeemAnyone')}
                  onChange={(e) => setForm((f) => ({ ...f, bind_user_id: e.target.value }))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="c-ip">{t('admin:redeemMaxPerIp')}</Label>
                <Input
                  id="c-ip"
                  aria-invalid={!maxPerIpValid}
                  inputMode="numeric"
                  value={form.max_per_ip}
                  placeholder={t('team:noLimit')}
                  onChange={(e) => setForm((f) => ({ ...f, max_per_ip: e.target.value }))}
                />
              </div>
              <div className="col-span-2 flex flex-col gap-1.5">
                <Label htmlFor="c-exp">{t('admin:redeemExpiresAt')}</Label>
                <Input
                  id="c-exp"
                  type="datetime-local"
                  className="w-full max-w-60"
                  value={form.expires_at}
                  onChange={(e) => setForm((f) => ({ ...f, expires_at: e.target.value }))}
                />
              </div>
            </div>
          </FieldGroup>
        </>
      ) : (
        <FieldGroup
          title={t('admin:redeemBatch', { id: result.batch_id })}
          hint={t('admin:redeemOnceOnly')}
        >
          <Button size="sm" variant="outline" className="self-start" onClick={() => void copyAll()}>
            {copied ? t('portal:affCopied') : t('admin:redeemCopyAll')}
          </Button>
          <Textarea
            readOnly
            rows={14}
            className="font-mono text-base md:text-xs"
            value={result.codes.join('\n')}
          />
        </FieldGroup>
      )}
      </Drawer>
    </>
  )
}
