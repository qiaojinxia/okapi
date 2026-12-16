import { useMutation, useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { GroupListRow } from '@/features/groups/types'
import { Button } from '@/components/ui/button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { IconButton } from '@/components/ui/icon-button'
import { Input, Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/components/ui/toast'
import { PoolReach } from '@/features/pools/PoolReach'
import { DEFAULT_POOL } from '@/features/pools/types'
import { poolOptions } from '@/features/pools/pool-options'
import { apiFetch } from '@/lib/api'
import { isMachineCode } from '@/lib/codes'

/// 与后端 `admin::groups::MAX_GROUP_POOLS` 一致。
const MAX_GROUP_POOLS = 8

export function GroupDrawer({
  group,
  onClose,
  onDone,
}: {
  group: GroupListRow | undefined
  onClose: () => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  // 分组必有池：新建缺省 [default]（新渠道也缺省进 default，两端对齐后"建完就能用"）
  const [form, setForm] = useState({
    group_code: group?.group_code ?? '',
    group_ratio: group?.group_ratio ?? '1',
    description: group?.description ?? '',
    pools: group?.pools !== undefined && group.pools.length > 0 ? [...group.pools] : [DEFAULT_POOL],
    self_select: group?.self_select ?? false,
    // 限额以文本保存：空串 = 不限，提交时才转数字，避免输入过程被强制成 0
    rpm_limit: group?.rpm_limit === null || group?.rpm_limit === undefined ? '' : String(group.rpm_limit),
    rph_limit: group?.rph_limit === null || group?.rph_limit === undefined ? '' : String(group.rph_limit),
  })
  const [baseline] = useState(() => JSON.stringify(form))
  const dirty = JSON.stringify(form) !== baseline
  const limitValue = (text: string) => (text.trim() === '' ? null : Number(text.trim()))
  const limitInvalid = (text: string) =>
    text.trim() !== '' && (!Number.isInteger(Number(text.trim())) || Number(text.trim()) < 0)

  const upsert = useMutation({
    mutationFn: () =>
      apiFetch<{ requires_publish?: boolean; epoch?: number | null }>('/admin/groups', {
        method: 'POST',
        body: {
          group_code: form.group_code.trim(),
          group_ratio: form.group_ratio.trim(),
          description: form.description.trim(),
          pools: form.pools,
          self_select: form.self_select,
          rpm_limit: limitValue(form.rpm_limit),
          rph_limit: limitValue(form.rph_limit),
        },
      }),
    onSuccess: (r) => {
      if (r.requires_publish) toast.warning(t('admin:groupRequiresPublish'))
      else toast.success(t('admin:groupSavedLive'))
      onDone()
      onClose()
    },
  })

  // 只在新建时校验格式：已有分组的 code 只读，不该因规则收紧就不让改别的字段
  const codeInvalid = group === undefined && form.group_code.trim() !== '' && !isMachineCode(form.group_code)
  return (
    <Drawer
      presentation="standard" dirty={dirty} busy={upsert.isPending}
      onClose={onClose}
      title={group ? t('admin:groupEdit', { name: group.group_code }) : t('admin:groupCreate')}
      description={t('admin:groupDrawerDesc')}
      footer={requestClose =>
        <>
          <Button variant="ghost" disabled={upsert.isPending} onClick={requestClose}>
            {t('common:cancel')}
          </Button>
          <Button
            disabled={
              form.group_code.trim() === '' ||
              codeInvalid ||
              limitInvalid(form.rpm_limit) ||
              limitInvalid(form.rph_limit) ||
              upsert.isPending
            }
            onClick={() => upsert.mutate()}
          >
            {t('common:save')}
          </Button>
        </>
      }
    >
      <FieldGroup title={t('common:basicInfo')} hint={t('admin:groupCodeHint')}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="g-code">{t('admin:groupCode')}</Label>
          <Input
            id="g-code"
            className="font-mono text-base md:text-sm"
            value={form.group_code}
            readOnly={group !== undefined}
            placeholder="vip"
            maxLength={32}
            aria-invalid={codeInvalid || undefined}
            onChange={(e) => setForm((f) => ({ ...f, group_code: e.target.value }))}
          />
          {codeInvalid && <p role="alert" className="text-xs text-destructive-ink">{t('admin:codeFormatInvalid', { max: 32 })}</p>}
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="g-ratio">{t('admin:groupRatio')}</Label>
          <Input
            id="g-ratio"
            className="w-28"
            inputMode="decimal"
            value={form.group_ratio}
            onChange={(e) => setForm((f) => ({ ...f, group_ratio: e.target.value }))}
          />
          <p className="text-xs text-muted-foreground">{t('admin:groupRatioHint')}</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="g-desc">{t('admin:groupDesc')}</Label>
          <Input
            id="g-desc"
            value={form.description}
            onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
          />
        </div>
      </FieldGroup>

      <FieldGroup title={t('admin:groupPool')} hint={t('admin:groupPoolHint')}>
        <GroupPoolList value={form.pools} onChange={(pools) => setForm((f) => ({ ...f, pools }))} />
      </FieldGroup>

      <FieldGroup title={t('admin:groupSelfSelect')} hint={t('admin:groupSelfSelectHint')}>
        <Switch
          label={t('admin:groupSelfSelectLabel')}
          checked={form.self_select}
          onChange={(v) => setForm((f) => ({ ...f, self_select: v }))}
        />
      </FieldGroup>

      <FieldGroup title={t('admin:groupRateLimit')} hint={t('admin:groupRateLimitHint')}>
        <div className="flex flex-wrap gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="g-rpm">{t('admin:groupRpm')}</Label>
            <Input
              id="g-rpm"
              className="w-36"
              inputMode="numeric"
              value={form.rpm_limit}
              placeholder={t('admin:groupRateUnlimited')}
              aria-invalid={limitInvalid(form.rpm_limit) || undefined}
              onChange={(e) => setForm((f) => ({ ...f, rpm_limit: e.target.value }))}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="g-rph">{t('admin:groupRph')}</Label>
            <Input
              id="g-rph"
              className="w-36"
              inputMode="numeric"
              value={form.rph_limit}
              placeholder={t('admin:groupRateUnlimited')}
              aria-invalid={limitInvalid(form.rph_limit) || undefined}
              onChange={(e) => setForm((f) => ({ ...f, rph_limit: e.target.value }))}
            />
          </div>
        </div>
      </FieldGroup>
    </Drawer>
  )
}

/// 分组的有序池列表：从已有池里添加、上下移动、移除，至少留一个。
///
/// 顺序就是语义：每个模型取列表里第一个登记了它的池为主池（用该池的调度策略），
/// 排在其后的池依次兜底；用上移 / 下移显式排序。
function GroupPoolList({ value, onChange }: { value: string[]; onChange: (next: string[]) => void }) {
  const { t } = useTranslation()
  // 池清单从后端取：手输池代码会因不存在而被拒绝，且提示不直观
  const pools = useQuery(poolOptions())
  const label = (code: string) => (code === DEFAULT_POOL ? t('admin:poolDefaultOption') : code)
  const full = value.length >= MAX_GROUP_POOLS
  const available = (pools.data?.data ?? []).filter((p) => !value.includes(p.pool_code))
  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= value.length) return
    const next = [...value]
    ;[next[index], next[target]] = [next[target], next[index]]
    onChange(next)
  }

  return (
    <>
      <ol aria-label={t('admin:groupPoolsOrdered')} className="flex min-w-0 flex-col gap-2">
        {value.map((code, index) => (
          <li key={code} className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded bg-muted text-xs font-medium tabular-nums text-muted-foreground">
                {index + 1}
              </span>
              <span className="min-w-0 flex-1 break-all font-mono text-xs font-medium">{label(code)}</span>
              <div className="flex shrink-0 items-center gap-0.5">
                <IconButton
                  icon={ArrowUp}
                  label={t('admin:groupPoolMoveUp', { code })}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                />
                <IconButton
                  icon={ArrowDown}
                  label={t('admin:groupPoolMoveDown', { code })}
                  disabled={index === value.length - 1}
                  onClick={() => move(index, 1)}
                />
                <IconButton
                  icon={X}
                  label={t('admin:groupPoolRemove', { code })}
                  tooltip={value.length === 1 ? t('admin:groupPoolKeepOne') : undefined}
                  disabled={value.length === 1}
                  onClick={() => onChange(value.filter((c) => c !== code))}
                />
              </div>
            </div>
            {/* 每个池就地看它给得出什么：分组 → 池 → 渠道 → 模型 三跳一处看全 */}
            <PoolReach poolCode={code} className="border-0 bg-muted/40 p-2" />
          </li>
        ))}
      </ol>
      <Select
        id="g-pool-add"
        className="w-56"
        aria-label={t('admin:groupPoolAdd')}
        value=""
        disabled={full || available.length === 0}
        onChange={(next) => {
          if (next !== '' && !value.includes(next) && !full) onChange([...value, next])
        }}
        placeholder={full ? t('admin:groupPoolMax', { n: MAX_GROUP_POOLS }) : t('admin:groupPoolAdd')}
        options={available.map((p) => ({ value: p.pool_code, label: label(p.pool_code) }))}
      />
    </>
  )
}
