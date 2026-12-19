import { useMutation, useQuery } from '@tanstack/react-query'
import { Plus, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { EditorSurface, type EditorModeProps } from '@/components/ui/workspace-panel'
import { ErrorState } from '@/components/ui/state'
import { describeError } from '@/lib/i18n'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { apiFetch } from '@/lib/api'
import { proxyGroupOptions, proxyOptions } from './options'
import type { ProxyGroupMember, ProxyGroupMode, ProxyGroupRow, ReconcileReport } from './types'
import { GROUP_MODES, GROUP_MODE_HINT, GROUP_MODE_LABEL } from './types'

const CODE_PATTERN = /^[A-Za-z0-9_.-]{1,32}$/

interface MemberDraft {
  proxy_id: number
  priority: string
  weight: string
}

function parseMember(draft: MemberDraft) {
  const priority = Number(draft.priority.trim() || '0')
  const weight = Number(draft.weight.trim() || '1')
  return {
    proxy_id: draft.proxy_id,
    priority: Number.isInteger(priority) && priority >= -1000 && priority <= 1000 ? priority : null,
    weight: Number.isInteger(weight) && weight >= 1 && weight <= 1_000_000 ? weight : null,
  }
}

function validMember(member: ReturnType<typeof parseMember>): member is ProxyGroupMember {
  return member.priority !== null && member.weight !== null
}

/// 代理组抽屉：新建与编辑共用（成员整组替换）。
///
/// 固定分配组：每把 key（账号）分到一个代理并记住，之后一直走它；代理熔断或停用时这把 key
/// 等它恢复而不换 IP，只有把代理移出组 / 删掉才改分。轮换组：每次请求按 priority 分层、
/// 层内按 weight 抽一个健康成员。priority / weight 只在轮换组里决定流量；固定分配组里
/// 分配看已分配数与容量，priority 只做同等条件下的次序。
interface GroupProps extends EditorModeProps {
  group: ProxyGroupRow | undefined
  onBusyChange: (busy: boolean) => void
  onCancel: () => void
  onDone: (report?: ReconcileReport) => void
}

export function GroupDrawer({ group, onDone, onCancel, onBusyChange, ...surface }: GroupProps) {
  const { t } = useTranslation()
  const isEdit = group !== undefined
  const [code, setCode] = useState(group?.code ?? '')
  const [name, setName] = useState(group?.name ?? '')
  const [mode, setMode] = useState<ProxyGroupMode>(group?.mode ?? 'pinned')
  const [description, setDescription] = useState(group?.description ?? '')
  const [members, setMembers] = useState<MemberDraft[]>(
    (group?.members ?? []).map((m) => ({
      proxy_id: m.proxy_id,
      priority: String(m.priority),
      weight: String(m.weight),
    })),
  )
  const [adding, setAdding] = useState('')
  const proxies = useQuery(proxyOptions())
  const available = (proxies.data ?? []).filter((p) => !members.some((m) => m.proxy_id === p.id))
  const parsed = members.map(parseMember)
  const membersValid = parsed.every(validMember)
  const codeValid = CODE_PATTERN.test(code.trim())
  const catalog = useQuery({ ...proxyGroupOptions(), enabled: !isEdit, staleTime: 0 })
  const duplicate = !isEdit && catalog.data?.some(g => g.code === code.trim())
  const snapshot = JSON.stringify([code, name, mode, description, members])
  const [original] = useState(snapshot)
  const dirty = original !== snapshot
  const invalid = !dirty || !codeValid || !membersValid || !!duplicate || !proxies.isSuccess ||
    (!isEdit && (!catalog.isSuccess || catalog.isFetching))
  const save = useMutation({
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    mutationFn: () =>
      apiFetch<{ assignment?: ReconcileReport }>('/admin/proxy-groups', {
        method: 'POST',
        body: {
          code: code.trim(),
          name: name.trim() === '' ? undefined : name.trim(),
          mode,
          description: description.trim() === '' ? undefined : description.trim(),
          members: parsed.filter(validMember),
        },
      }),
    onSuccess: (r) => {
      onDone(r.assignment)
      surface.onClose()
    },
  })

  const patch = (index: number, field: 'priority' | 'weight', value: string) =>
    setMembers((list) => list.map((m, i) => (i === index ? { ...m, [field]: value } : m)))

  return (
    <EditorSurface {...surface} id="proxy-group-edit" labelledBy="proxy-tabs-edit" dataSlot="proxy-group-workspace"
      dirty={dirty} busy={save.isPending} onEscape={onCancel}
      expandLabel={t('admin:workspaceFull')} quickLabel={t('admin:proxyGroupMembers')}
      quickTitle={group && t('admin:workspaceProxyMembers', { name: group.name })}
      title={isEdit ? t('admin:proxyGroupEdit', { name: group.name }) : t('admin:proxyGroupCreate')}
      description={t('admin:proxyGroupDrawerDesc')}
      hint={dirty ? t('admin:regUnsaved') : undefined}
      aside={<GuidedSummaryCard title={t('admin:workspaceProxyEffect')} className="[overflow-wrap:anywhere]">
        <GuidedSummaryRow label={t('admin:proxyGroupCode')} value={code || '—'} mono />
        <GuidedSummaryRow label={t('admin:proxyGroupMode')} value={t(GROUP_MODE_LABEL[mode])} />
        <GuidedSummaryRow label={t('admin:proxyGroupMembers')} value={group && group.members.length !== members.length ? `${group.members.length} → ${members.length}` : members.length} />
        {group && <p className="text-xs text-muted-foreground">{t('admin:proxyUsageChannels', { n: group.channel_count })}</p>}
        <ul className="space-y-2 border-t border-border pt-3 text-xs empty:hidden">
          {members.map((m, i) => <li key={m.proxy_id} className="flex flex-wrap justify-between gap-1">
            <span>{proxies.data?.find(p => p.id === m.proxy_id)?.name ?? `#${m.proxy_id}`}</span>
            {validMember(parsed[i]) ? (
              <span className="text-muted-foreground tabular-nums">{t('admin:priority')} {parsed[i].priority}{mode === 'rotate' && ` · ${t('admin:keyWeight')} ${parsed[i].weight}`}</span>
            ) : <span className="text-destructive-ink">{t('admin:channelNeedsFix')}</span>}
          </li>)}
        </ul>
        {group && group.unassigned_keys > 0 && <p className="text-xs text-warning-ink">{t('admin:proxyGroupUnassigned', { n: group.unassigned_keys })}</p>}
      </GuidedSummaryCard>}
      footer={<>
        <Button variant="ghost" disabled={save.isPending} onClick={onCancel}>{t('common:cancel')}</Button>
        <Button loading={save.isPending} disabled={invalid} onClick={() => save.mutate()}>{t('common:save')}</Button>
      </>}
    >
      <div className="form-sections @container/members [overflow-wrap:anywhere] max-md:[&_input]:h-11 max-md:[&_select]:h-11">
      {!surface.quick && <>
      <FieldGroup title={t('common:basicInfo')} className="gap-3">
        {!isEdit && catalog.isError && <ErrorState message={describeError(catalog.error)} onRetry={() => void catalog.refetch()} />}
        <div className="grid gap-3 @min-[26rem]/members:grid-cols-2">
          <Field
            label={t('admin:proxyGroupCode')}
            htmlFor="pg-code"
            hint={isEdit ? undefined : t('admin:proxyGroupCodeHint')}
            error={duplicate ? t('admin:workspaceProxyDuplicate') : code !== '' && !codeValid ? t('errors:bad_request', { param: 'code' }) : undefined}
          >
            <Input
              id="pg-code"
              className="font-mono text-base md:text-sm"
              value={code}
              maxLength={32}
              readOnly={isEdit}
              placeholder="hk-static"
              onChange={(e) => setCode(e.target.value)}
            />
          </Field>
          <Field label={t('admin:proxyName')} htmlFor="pg-name">
            <Input id="pg-name" value={name} maxLength={128} placeholder={code} onChange={(e) => setName(e.target.value)} />
          </Field>
        </div>
        <Field label={t('common:description')} htmlFor="pg-desc">
          <Input id="pg-desc" value={description} maxLength={255} onChange={(e) => setDescription(e.target.value)} />
        </Field>
      </FieldGroup>

      <FieldGroup title={t('admin:proxyGroupMode')} hint={t(GROUP_MODE_HINT[mode])} className="gap-3">
        <Select
          id="pg-mode"
          className="w-full sm:max-w-56"
          value={mode}
          onChange={(v) => setMode(v as ProxyGroupMode)}
          options={GROUP_MODES.map((m) => ({ value: m, label: t(GROUP_MODE_LABEL[m]) }))}
        />
        {isEdit && mode !== group.mode && (
          <p role="note" className="text-xs text-warning-ink">
            {t(mode === 'rotate' ? 'admin:proxyGroupToRotateWarn' : 'admin:proxyGroupToPinnedWarn')}
          </p>
        )}
      </FieldGroup>

      </>}
      <FieldGroup title={t('admin:proxyGroupMembers')} hint={t('admin:proxyGroupMembersHint')} className="gap-3">
        {proxies.isError && <ErrorState message={describeError(proxies.error)} onRetry={() => void proxies.refetch()} />}
        {members.length === 0 ? (
          <p className="text-xs text-warning-ink">{t('admin:egressGroupEmptyWarn')}</p>
        ) : (
          <ul className="divide-y divide-border">
            {members.map((m, i) => {
              const proxy = proxies.data?.find((p) => p.id === m.proxy_id)
              const { priority, weight } = parsed[i]
              return (
                <li key={m.proxy_id} className="grid min-w-0 grid-cols-[repeat(2,minmax(0,1fr))_auto] items-start gap-3 py-3 first:pt-0 last:pb-0 @min-[34rem]/members:grid-cols-[minmax(0,1fr)_7rem_7rem_auto]">
                  <div className="flex min-w-0 flex-col gap-0.5 @max-[34rem]/members:col-span-full @min-[34rem]/members:pt-2.5">
                    <span className="text-sm font-medium text-foreground">{proxy?.name ?? `#${m.proxy_id}`}</span>
                    <span className="font-mono text-xs text-muted-foreground">{proxy?.url_masked ?? ''}</span>
                  </div>
                  <Field label={t('admin:priority')} htmlFor={`pg-pri-${m.proxy_id}`}
                    error={priority === null ? t('admin:proxyMemberPriorityInvalid') : undefined}>
                    <Input
                      id={`pg-pri-${m.proxy_id}`}
                      className="min-w-0 px-2 tabular-nums"
                      inputMode="numeric"
                      value={m.priority}
                      onChange={(e) => patch(i, 'priority', e.target.value)}
                    />
                  </Field>
                  <Field label={t('admin:keyWeight')} htmlFor={`pg-w-${m.proxy_id}`}
                    error={weight === null ? t('admin:proxyMemberWeightInvalid') : undefined}>
                    <Input
                      id={`pg-w-${m.proxy_id}`}
                      className="min-w-0 px-2 tabular-nums"
                      inputMode="numeric"
                      value={m.weight}
                      onChange={(e) => patch(i, 'weight', e.target.value)}
                    />
                  </Field>
                  <IconButton
                    icon={X}
                    label={t('common:delete')}
                    variant="destructive"
                    className="mt-5.5 md:size-9"
                    onClick={() => setMembers((list) => list.filter((_, j) => j !== i))}
                  />
                </li>
              )
            })}
          </ul>
        )}
        <div className="grid min-w-0 grid-cols-1 items-center gap-3 @min-[19rem]/members:grid-cols-[minmax(0,1fr)_auto]">
          <Select
            id="pg-add"
            aria-label={t('admin:proxyGroupAddMember')}
            className="min-w-0 [&_select]:min-w-0"
            value={adding}
            placeholder={t('admin:proxyGroupAddMember')}
            onChange={setAdding}
            options={available.map((p) => ({ value: String(p.id), label: `${p.name} · ${p.url_masked}` }))}
          />
          <Button
            variant="outline"
            className="max-md:h-11"
            disabled={!available.some(p => String(p.id) === adding)}
            onClick={() => {
              setMembers((list) => [...list, { proxy_id: Number(adding), priority: '0', weight: '1' }])
              setAdding('')
            }}
          >
            <Plus className="h-4 w-4" />
            {t('admin:proxyGroupAddMember')}
          </Button>
        </div>
      </FieldGroup>
      </div>
    </EditorSurface>
  )
}
