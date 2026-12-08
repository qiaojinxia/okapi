import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { commitSetting, invalidateSettingViews } from '@/lib/invalidate'
import {
  DEFAULT_MONEY_DECIMAL_PLACES,
  MAX_MONEY_DECIMAL_PLACES,
  MIN_MONEY_DECIMAL_PLACES,
  formatMoney,
  normalizeMoneyDecimalPlaces,
  setMoneyDecimalPlaces,
} from '@/lib/money'
import { useAdminSetting } from './use-setting'

export const MONEY_DECIMAL_PLACES_KEY = 'money_decimal_places'

interface DecimalPlacesSetting {
  value: number | null
}

const PREVIEW_SAMPLES = [
  { key: 'balance', labelKey: 'admin:moneyDecimalsPreviewBalance', micro: 650_117_900 },
  { key: 'spend', labelKey: 'admin:moneyDecimalsPreviewSpend', micro: 316_447 },
  { key: 'quota', labelKey: 'admin:moneyDecimalsPreviewQuota', micro: 10_000_000 },
] as const

/// 显示设置（settings.money_decimal_places）：控制全站（后台与门户）金额展示的小数位数，默认 2 位。
export function DisplayCard() {
  const { t, i18n } = useTranslation()
  const locale = i18n.language
  const queryClient = useQueryClient()
  const current = useAdminSetting<DecimalPlacesSetting>(MONEY_DECIMAL_PLACES_KEY)
  const canWrite = current.canWrite
  const stored = normalizeMoneyDecimalPlaces(current.data?.value)
  const [draft, setDraft] = useState<number | null>(null)
  const selected = draft ?? stored
  const dirty = selected !== stored

  const options = Array.from(
    { length: MAX_MONEY_DECIMAL_PLACES - MIN_MONEY_DECIMAL_PLACES + 1 },
    (_, idx) => {
      const n = MIN_MONEY_DECIMAL_PLACES + idx
      const label =
        n === 0
          ? t('admin:moneyDecimalsOptZero')
          : n === DEFAULT_MONEY_DECIMAL_PLACES
            ? t('admin:moneyDecimalsOptDefault', { n })
            : n === MAX_MONEY_DECIMAL_PLACES
              ? t('admin:moneyDecimalsOptMax', { n })
              : t('admin:moneyDecimalsOpt', { n })
      return { value: String(n), label }
    },
  )

  const save = useMutation({
    mutationFn: (value: number) =>
      apiFetch('/admin/settings', { method: 'POST', body: { key: MONEY_DECIMAL_PLACES_KEY, value } }),
    onSuccess: async (_res, value) => {
      setMoneyDecimalPlaces(value)
      await commitSetting(queryClient, MONEY_DECIMAL_PLACES_KEY, value)
      void invalidateSettingViews(queryClient, MONEY_DECIMAL_PLACES_KEY)
      toast.success(t('admin:saved'))
      setDraft(null)
    },
    onError: (err) => toast.error(describeError(err)),
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('admin:moneyDecimalsTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t('admin:moneyDecimalsDesc')}</p>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="money-decimal-places">{t('admin:moneyDecimalsLabel')}</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              id="money-decimal-places"
              className="w-full max-w-xs"
              value={String(selected)}
              disabled={!canWrite || current.isPending || save.isPending}
              options={options}
              onChange={(value) => setDraft(normalizeMoneyDecimalPlaces(Number(value)))}
            />
            <Button
              disabled={!canWrite || !dirty || save.isPending || current.isPending}
              onClick={() => save.mutate(selected)}
            >
              {t('common:save')}
            </Button>
          </div>
          {canWrite && selected !== DEFAULT_MONEY_DECIMAL_PLACES && (
            <button
              type="button"
              className="self-start rounded-sm text-xs text-primary-ink outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 disabled:opacity-50"
              disabled={save.isPending}
              onClick={() => setDraft(DEFAULT_MONEY_DECIMAL_PLACES)}
            >
              {t('admin:moneyDecimalsResetDefault', { n: DEFAULT_MONEY_DECIMAL_PLACES })}
            </button>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {t('admin:moneyDecimalsPreviewTitle')}
          </span>
          <div
            data-testid="money-decimals-preview"
            className="grid gap-2.5 sm:grid-cols-3"
          >
            {PREVIEW_SAMPLES.map((sample) => (
              <div
                key={sample.key}
                className="flex min-w-0 flex-col gap-1 rounded-xl border border-border/75 bg-muted/25 px-3.5 py-2.5"
              >
                <span className="text-xs text-muted-foreground">{t(sample.labelKey)}</span>
                <span className="font-mono text-sm font-semibold text-foreground tabular-nums">
                  {formatMoney(sample.micro, locale, selected)}
                </span>
              </div>
            ))}
          </div>
        </div>

        <p className="text-xs text-muted-foreground">{t('admin:moneyDecimalsScope')}</p>
      </CardContent>
    </Card>
  )
}
