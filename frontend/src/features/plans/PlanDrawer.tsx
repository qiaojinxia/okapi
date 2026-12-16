import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Package } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { FieldGroup } from '@/components/ui/drawer'
import { GuidedSummaryCard } from '@/components/ui/guided-workspace'
import { EditorSurface, type EditorModeProps } from '@/components/ui/workspace-panel'
import { Input, Label } from '@/components/ui/input'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { apiFetch } from '@/lib/api'
import { loadAll } from '@/lib/load-all'
import { isMachineCode } from '@/lib/codes'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'

import { scaledInteger } from '@/features/settings/setting-catalog'

/// 编辑态回填所需的最小字段（与 PlansPage 的 PlanRow 兼容）。
export interface PlanInitial {
  plan_code: string
  display_name: string
  /// 0 充值模板 / 1 订阅（IMPLEMENTATION §11.28）。
  kind: 0 | 1
  grant_micro: number
  group_code: string | null
  balance_valid_days: number | null
  price_micro: number
  period: 1 | 2 | 3 | 4 | null
  window_hours: number | null
  weekly_quota_micro: number | null
  duration_days: number | null
  sort_order: number
  description: string | null
}

const PERIODS = [4, 1, 2, 3] as const
const HOUR_PRESETS = [3, 5, 12, 24] as const

function usdInput(micro: number): string {
  return String(micro / 1_000_000)
}

function toMicro(usd: string): number {
  return Math.round((Number(usd) || 0) * 1_000_000)
}

function optionalPositiveMicro(raw: string): { value: number | undefined; invalid: boolean } {
  const trimmed = raw.trim()
  if (trimmed === '') return { value: undefined, invalid: false }
  const text = /^\d+\.$/.test(trimmed) ? trimmed.slice(0, -1) : trimmed.replace(/^\.(?=\d)/, '0.')
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) return { value: undefined, invalid: true }
  const micro = scaledInteger(text, 6)
  if (micro === null || micro <= 0) return { value: undefined, invalid: true }
  return { value: micro, invalid: false }
}

function intOrUndef(raw: string): number | undefined {
  const n = Number(raw.trim())
  return raw.trim() === '' || !Number.isFinite(n) || n <= 0 ? undefined : Math.trunc(n)
}

/// 两种形态共用一张表：kind 决定"入账一次"还是"每窗重置"。切换时字段区随之替换，
/// 而不是把八个字段一起摊开——运营建充值模板时不该看到"周期"这种词。
interface PlanDrawerProps extends EditorModeProps {
  initial: PlanInitial | undefined
  writable: boolean
  onCancel: () => void
  onDone: () => void
}

export function PlanDrawer({ initial, writable, onCancel, onDone, ...surface }: PlanDrawerProps) {
  const { t, i18n } = useTranslation()
  const editing = initial !== undefined
  const [kind, setKind] = useState<0 | 1>(initial?.kind ?? 0)
  const [form, setForm] = useState({
    plan_code: initial?.plan_code ?? '',
    display_name: initial?.display_name ?? '',
    grant_usd: initial ? usdInput(initial.grant_micro) : '10',
    group_code: initial?.group_code ?? '',
    balance_valid_days: initial?.balance_valid_days == null ? '' : String(initial.balance_valid_days),
    price_usd: initial && initial.price_micro > 0 ? usdInput(initial.price_micro) : '',
    period: (initial?.period ?? 3) as 1 | 2 | 3 | 4,
    window_hours: initial?.window_hours == null ? '5' : String(initial.window_hours),
    weekly_quota_usd:
      initial?.weekly_quota_micro != null ? usdInput(initial.weekly_quota_micro) : '',
    duration_days: initial?.duration_days == null ? '30' : String(initial.duration_days),
    sort_order: String(initial?.sort_order ?? 0),
    description: initial?.description ?? '',
  })

  // 分组从后端拉，避免手输不存在的 group_code（后端会 400，但太晚）
  const priceOnly = surface.quick && kind === 1
  const groups = useQuery({
    enabled: !priceOnly,
    queryKey: qk.adminGroups,
    queryFn: async () => ({ data: await loadAll<{ group_code: string }>('/admin/groups', (g) => g.group_code) }),
  })

  const grantMicro = toMicro(form.grant_usd)
  const priceMicro = form.price_usd.trim() === '' ? 0 : toMicro(form.price_usd)
  const priceInvalid = !Number.isFinite(Number(form.price_usd)) || !Number.isSafeInteger(priceMicro) || priceMicro < 0 ||
    (priceMicro === 0 && Number(form.price_usd) !== 0)
  const durationDays = intOrUndef(form.duration_days)
  const windowHoursRaw = intOrUndef(form.window_hours)
  const windowHours =
    form.period === 4 && windowHoursRaw !== undefined && windowHoursRaw >= 1 && windowHoursRaw <= 168
      ? windowHoursRaw
      : undefined
  const weeklyCap =
    form.period === 2
      ? { value: undefined, invalid: false }
      : optionalPositiveMicro(form.weekly_quota_usd)
  const subscriptionInvalid =
    kind === 1 &&
    (durationDays === undefined ||
      priceInvalid ||
      (form.period === 4 && windowHours === undefined) ||
      weeklyCap.invalid)
  // 编辑时 code 锁定，只在新建时按机器标识规则校验（后端 ensure_code，最长 64）
  const codeInvalid = !editing && form.plan_code.trim() !== '' && !isMachineCode(form.plan_code, 64)

  const upsert = useMutation({
    mutationFn: () =>
      apiFetch<{ plan_id: number }>('/admin/plans', {
        method: 'POST',
        body: {
          plan_code: form.plan_code.trim(),
          display_name: form.display_name.trim(),
          kind,
          grant_micro: grantMicro,
          group_code: form.group_code === '' ? undefined : form.group_code,
          balance_valid_days: kind === 0 ? intOrUndef(form.balance_valid_days) : undefined,
          price_micro: kind === 1 ? priceMicro : 0,
          period: kind === 1 ? form.period : undefined,
          window_hours: kind === 1 && form.period === 4 ? windowHours : undefined,
          weekly_quota_micro: kind === 1 && form.period !== 2 ? weeklyCap.value : undefined,
          duration_days: kind === 1 ? durationDays : undefined,
          sort_order: Math.trunc(Number(form.sort_order) || 0),
          description: form.description.trim() === '' ? undefined : form.description.trim(),
        },
      }),
    onSuccess: () => {
      onDone()
      surface.onClose()
    },
  })

  const money = (micro: number) => formatMoney(micro, i18n.language)
  const periodLabel = (p: 1 | 2 | 3 | 4) => t(`admin:planPeriod_${p}`)
  const periodSummaryLabel =
    form.period === 4 && windowHours !== undefined
      ? t('admin:planPeriodHours', { hours: windowHours })
      : periodLabel(form.period)
  const snapshot = JSON.stringify([kind, form])
  const [original] = useState(snapshot)
  const dirty = snapshot !== original
  const amount = grantMicro > 0 ? money(grantMicro) : '—'
  const days = kind === 1 ? durationDays : intOrUndef(form.balance_valid_days)
  const quota = kind === 0 ? amount
    : form.period !== 4 ? t(`portal:planPerPeriod_${form.period}`, { amount })
    : windowHours === undefined ? '—' : t('portal:planPerPeriod_4', { amount, hours: windowHours })
  const priceField = (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor="p-price">{t('admin:planPrice')}</Label>
      <Input id="p-price" className={priceOnly ? 'w-full' : 'w-28'} inputMode="decimal"
        value={form.price_usd} aria-invalid={priceInvalid || undefined}
        placeholder={t('admin:planPriceNotForSale')}
        onChange={e => setForm(f => ({ ...f, price_usd: e.target.value }))} />
      {priceInvalid && <p className="max-w-44 text-xs text-destructive-ink">{t('admin:regAmountInvalid')}</p>}
    </div>
  )
  const preview = (
    <GuidedSummaryCard title={t('admin:workspacePlanPreview')} className="min-w-0 [overflow-wrap:anywhere]">
      <div className="space-y-1">
        <h4 className="text-base font-semibold">{form.display_name.trim() || form.plan_code.trim() || t(`admin:planKind_${kind}`)}</h4>
        {form.display_name.trim() && form.plan_code.trim() && <p className="font-mono text-xs text-muted-foreground">{form.plan_code.trim()}</p>}
      </div>
      <div className="space-y-1">
        <p className="text-xl font-semibold tracking-tight tabular-nums">{quota}</p>
        <p className="text-xs text-muted-foreground">
          {days !== undefined ? t('portal:planValidFor', { days }) : kind === 0 ? t('team:noLimit') : '—'}
        </p>
      </div>
      {(form.group_code || (kind === 1 && weeklyCap.value !== undefined)) && (
        <div className="flex flex-wrap gap-1.5">
          {kind === 1 && weeklyCap.value !== undefined && <Badge variant="muted" className="whitespace-normal">
            {t('portal:planWeeklyCap', { amount: money(weeklyCap.value) })}
          </Badge>}
          {form.group_code && <Badge variant="info" className="whitespace-normal">{t('portal:planWithGroup', { group: form.group_code })}</Badge>}
        </div>
      )}
      {kind === 1 && form.description.trim() && <p className="text-sm leading-5 text-muted-foreground">{form.description.trim()}</p>}
      <div className="border-t border-border pt-3">
        {kind === 1 && priceMicro > 0 && !priceInvalid
          ? <p className="text-lg font-semibold text-primary-ink tabular-nums">{money(priceMicro)}</p>
          : <p className="text-sm text-muted-foreground">{kind === 1 && priceInvalid ? '—' : t('portal:planNotForSale')}</p>}
      </div>
    </GuidedSummaryCard>
  )

  return (
    <EditorSurface
      {...surface}
      id="plans-edit" labelledBy={editing ? 'plans-tabs-edit' : 'plans-tabs-create'} dataSlot="plan-workspace"
      title={editing ? t('admin:planEdit', { code: initial.plan_code }) : t('admin:planCreate')}
      icon={<Package aria-hidden className="mt-1 size-5 text-primary-ink" />}
      dirty={dirty} busy={upsert.isPending} onEscape={onCancel}
      quickPresentation={priceOnly ? 'compact' : 'standard'}
      quickLabel={priceOnly ? t('admin:workspaceQuickPrice') : t('admin:workspaceQuick')}
      expandLabel={t('admin:workspaceFull')}
      description={t(dirty ? 'admin:workspaceDraft' : 'admin:planDrawerDesc')}
      hint={!writable ? t('common:readOnlyHint') : dirty ? t('admin:regUnsaved') : undefined}
      aside={preview}
      footer={
        <>
          <Button variant="ghost" disabled={upsert.isPending} onClick={onCancel}>
            {t('common:cancel')}
          </Button>
          <Button
            loading={upsert.isPending}
            disabled={!writable || upsert.isPending || form.plan_code.trim() === '' || codeInvalid || grantMicro <= 0 || subscriptionInvalid}
            onClick={() => upsert.mutate()}
          >
            {t('common:save')}
          </Button>
        </>
      }
    >
      <div className="form-sections @container/plan [overflow-wrap:anywhere] [&_select]:min-w-0">
      {priceOnly ? <>
        {priceField}
        <p className="text-xs leading-5 text-muted-foreground">{t('admin:planSaleHint')}</p>
        {preview}
      </> : <>
      <FieldGroup title={t('common:basicInfo')}>
        {!surface.quick && <div className="flex min-w-0 flex-col gap-1.5">
          <Label>{t('admin:planKind')}</Label>
          <Segmented
            className="w-full [&>button]:flex-1 @max-[22rem]/plan:grid @max-[22rem]/plan:grid-cols-2 @max-[22rem]/plan:[&>button]:px-1 @max-[22rem]/plan:[&>button]:text-xs @max-[22rem]/plan:[&>button]:whitespace-normal"
            ariaLabel={t('admin:planKind')}
            value={kind}
            onChange={setKind}
            options={[
              { value: 0, label: t('admin:planKind_0') },
              { value: 1, label: t('admin:planKind_1') },
            ]}
          />
          <p className="text-xs text-muted-foreground">
            {kind === 1 ? t('admin:planKindSubHint') : t('admin:planKindTopupHint')}
          </p>
        </div>}
        <div className="grid min-w-0 gap-3 @min-[24rem]/plan:grid-cols-2 [&>div]:min-w-0">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="p-code">{t('admin:planCode')}</Label>
            <Input
              id="p-code"
              className="font-mono text-base md:text-sm"
              value={form.plan_code}
              placeholder="starter"
              disabled={editing}
              maxLength={64}
              aria-invalid={codeInvalid || undefined}
              onChange={(e) => setForm((f) => ({ ...f, plan_code: e.target.value }))}
            />
            {codeInvalid && <p role="alert" className="text-xs text-destructive-ink">{t('admin:codeFormatInvalid', { max: 64 })}</p>}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="p-name">{t('portal:planName')}</Label>
            <Input
              id="p-name"
              value={form.display_name}
              onChange={(e) => setForm((f) => ({ ...f, display_name: e.target.value }))}
            />
          </div>
        </div>
      </FieldGroup>

      {kind === 0 ? (
        <FieldGroup title={t('admin:planGrant')} hint={t('admin:planGrantHint')}>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="p-grant">{t('admin:planGrant')}</Label>
              <Input
                id="p-grant"
                className="w-28"
                inputMode="decimal"
                value={form.grant_usd}
                onChange={(e) => setForm((f) => ({ ...f, grant_usd: e.target.value }))}
              />
            </div>
            <span className="pb-2 text-xs text-muted-foreground">
              {t('admin:redeemFaceValue', { amount: money(grantMicro) })}
            </span>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="p-group">{t('admin:planGroup')}</Label>
              <Select
                id="p-group"
                className="w-44"
                value={form.group_code}
                onChange={(v) => setForm((f) => ({ ...f, group_code: v }))}
                placeholder={t('admin:planGroupKeep')}
                options={(groups.data?.data ?? []).map((g) => ({
                  value: g.group_code,
                  label: g.group_code,
                }))}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="p-days">{t('admin:planValidDays')}</Label>
              <Input
                id="p-days"
                className="w-28"
                inputMode="numeric"
                value={form.balance_valid_days}
                placeholder={t('team:noLimit')}
                onChange={(e) => setForm((f) => ({ ...f, balance_valid_days: e.target.value }))}
              />
            </div>
          </div>
        </FieldGroup>
      ) : (
        <>
          <FieldGroup title={t('portal:planQuota')} hint={t('admin:planQuotaHint')}>
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="p-quota">{t('portal:planQuota')}</Label>
                <Input
                  id="p-quota"
                  className="w-28"
                  inputMode="decimal"
                  value={form.grant_usd}
                  onChange={(e) => setForm((f) => ({ ...f, grant_usd: e.target.value }))}
                />
              </div>
              <div className="flex min-w-0 max-w-full flex-col gap-1.5">
                <Label>{t('admin:planPeriod')}</Label>
                <Segmented
                  ariaLabel={t('admin:planPeriod')}
                  className="@max-[22rem]/plan:grid @max-[22rem]/plan:grid-cols-2 @max-[22rem]/plan:[&>button]:px-1 @max-[22rem]/plan:[&>button]:text-xs"
                  value={form.period}
                  onChange={(period) => setForm((f) => ({ ...f, period }))}
                  options={PERIODS.map((p) => ({ value: p, label: periodLabel(p) }))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="p-duration">{t('admin:planDuration')}</Label>
                <Input
                  id="p-duration"
                  className="w-28"
                  inputMode="numeric"
                  value={form.duration_days}
                  onChange={(e) => setForm((f) => ({ ...f, duration_days: e.target.value }))}
                />
              </div>
            </div>
            {form.period === 4 && (
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="p-window-hours">{t('admin:planWindowHours')}</Label>
                  <Input
                    id="p-window-hours"
                    className="w-28"
                    inputMode="numeric"
                    value={form.window_hours}
                    aria-invalid={windowHours === undefined || undefined}
                    onChange={(e) => setForm((f) => ({ ...f, window_hours: e.target.value }))}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5 pb-0.5">
                  {HOUR_PRESETS.map((h) => (
                    <Button
                      key={h}
                      type="button"
                      size="sm"
                      variant={windowHours === h ? 'secondary' : 'outline'}
                      onClick={() => setForm((f) => ({ ...f, window_hours: String(h) }))}
                    >
                      {t('admin:planWindowHoursPreset', { hours: h })}
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {form.period !== 2 && (
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="p-weekly-cap">{t('admin:planWeeklyCap')}</Label>
                  <Input
                    id="p-weekly-cap"
                    className="w-36"
                    inputMode="decimal"
                    value={form.weekly_quota_usd}
                    placeholder={t('admin:planWeeklyCapUnset')}
                    aria-invalid={weeklyCap.invalid || undefined}
                    onChange={(e) => setForm((f) => ({ ...f, weekly_quota_usd: e.target.value }))}
                  />
                </div>
                <p className="min-w-0 grow basis-48 pb-2 text-xs text-muted-foreground">
                  {t('admin:planWeeklyCapHint')}
                </p>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              {durationDays === undefined
                ? t('admin:planDurationRequired')
                : form.period === 4 && windowHours === undefined
                  ? t('admin:planWindowHoursRequired')
                  : weeklyCap.invalid
                    ? t('admin:planWeeklyCapInvalid')
                    : weeklyCap.value !== undefined
                      ? t('admin:planSubSummaryWithWeekly', {
                          quota: money(grantMicro),
                          period: periodSummaryLabel,
                          weekly: money(weeklyCap.value),
                          days: durationDays,
                        })
                      : t('admin:planSubSummary', {
                          quota: money(grantMicro),
                          period: periodSummaryLabel,
                          days: durationDays,
                        })}
            </p>
          </FieldGroup>

          <FieldGroup title={t('admin:planSale')} hint={t('admin:planSaleHint')}>
            <div className="flex flex-wrap items-end gap-3">
              {priceField}
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="p-group">{t('admin:planSubGroup')}</Label>
                <Select
                  id="p-group"
                  className="w-44"
                  value={form.group_code}
                  onChange={(v) => setForm((f) => ({ ...f, group_code: v }))}
                  placeholder={t('admin:planGroupKeep')}
                  options={(groups.data?.data ?? []).map((g) => ({
                    value: g.group_code,
                    label: g.group_code,
                  }))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="p-sort">{t('admin:planSortOrder')}</Label>
                <Input
                  id="p-sort"
                  className="w-20"
                  inputMode="numeric"
                  value={form.sort_order}
                  onChange={(e) => setForm((f) => ({ ...f, sort_order: e.target.value }))}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="p-desc">{t('admin:planDescription')}</Label>
              <Textarea
                id="p-desc"
                rows={2}
                value={form.description}
                placeholder={t('admin:planDescriptionHint')}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              />
            </div>
          </FieldGroup>
        </>
      )}
      </>}
      </div>
    </EditorSurface>
  )
}
