import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound, Pencil, Trash2, UserPlus, Users } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { CopyButton } from '@/components/ui/copy-button'
import { Drawer } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { TableSkeleton } from '@/components/ui/skeleton'
import { ErrorState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { toast } from '@/components/ui/toast'
import { WorkspacePanel } from '@/components/ui/workspace-panel'
import {
  teamRoleLabel,
  type MemberRow,
  type TeamInviteRow,
  type TeamRow,
  type UsageResp,
} from '@/features/teams/types'
import { apiFetch } from '@/lib/api'
import { microToUsd } from '@/lib/csv'
import { describeError } from '@/lib/i18n'
import { parseNonNegativeInt } from '@/lib/int32'
import { formatMoney, usdToMicro } from '@/lib/money'
import { qk } from '@/lib/query-keys'

interface TeamDetailProps {
  team: TeamRow
  active: boolean
  onClose: () => void
  onDirtyChange: (dirty: boolean) => void
  onIssuing: (pending: boolean) => void
}

export function TeamDetailCard({ team, active, onClose, onDirtyChange, onIssuing }: TeamDetailProps) {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const { confirm, dialog } = useConfirm()
  const teamId = team.team_id
  const canManage = team.role === 'owner' || team.role === 'admin'
  const [issued, setIssued] = useState<string | null>(null)
  const receipt = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (issued && active) receipt.current?.scrollIntoView({ block: 'nearest' })
  }, [issued, active])
  const [editing, setEditing] = useState<MemberRow | 'invite' | null>(null)
  const [memberDirty, setMemberDirty] = useState(false)
  const usage = useQuery({
    queryKey: qk.teamUsage(teamId),
    queryFn: () => apiFetch<UsageResp>(`/api/teams/${teamId}/usage`),
    retry: false,
    enabled: active,
  })
  const invites = useQuery({
    queryKey: qk.teamInvites(teamId),
    queryFn: () => apiFetch<{ data: TeamInviteRow[] }>(`/api/teams/${teamId}/invites`),
    retry: false,
    enabled: active && canManage,
  })
  const issueKey = useMutation({
    mutationFn: () => apiFetch<{ api_key: string }>(`/api/teams/${teamId}/keys`, { method: 'POST', body: { name: 'team' } }),
    gcTime: 0,
    onMutate: () => onIssuing(true),
    onSettled: () => onIssuing(false),
    onSuccess: result => setIssued(result.api_key),
  })
  const revokeInvite = useMutation({
    mutationFn: (inviteId: number) =>
      apiFetch<{ ok: boolean }>(`/api/teams/${teamId}/invites/${inviteId}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success(t('team:inviteRevoked'))
      void queryClient.invalidateQueries({ queryKey: qk.teamInvites(teamId) })
    },
    onError: (err) => toast.error(describeError(err)),
  })
  const unsaved = issued !== null || issueKey.isPending || memberDirty
  useLayoutEffect(() => onDirtyChange(unsaved), [onDirtyChange, unsaved])
  const close = () => {
    if (issued === null) return onClose()
    confirm({ title: t('team:keyOnceOnly'), description: t('team:keyLeave'), confirmLabel: t('team:keyClose'), onConfirm: onClose })
  }
  const members = usage.data?.members ?? []
  const pendingInvites = invites.data?.data ?? []
  const money = (n: number) => formatMoney(n, i18n.language)
  const dismissMember = () => { setMemberDirty(false); setEditing(null) }
  return (
    <WorkspacePanel id="teams-edit" labelledBy="teams-tabs-edit" dataSlot="team-workspace" title={team.name}
      icon={<Users aria-hidden className="mt-1 size-5 text-primary-ink" />} active={active}
      description={t('team:detail', { id: teamId })} onEscape={issueKey.isPending ? undefined : close}
      headerAction={canManage && <Button disabled={!usage.isSuccess} onClick={() => setEditing('invite')}>
        <UserPlus aria-hidden className="size-4" />{t('team:inviteMember')}
      </Button>}
      aside={<GuidedSummaryCard title={t('team:overview')}>
        <div className="space-y-1">
          <span className="text-xs text-muted-foreground">{t('common:balance')}</span>
          <p className="text-xl font-semibold tabular-nums">{usage.isSuccess ? money(usage.data.balance_micro) : '—'}</p>
        </div>
        <GuidedSummaryRow label={t('team:myRole')} value={teamRoleLabel(team.role, t)} />
        <GuidedSummaryRow label={t('team:members')} value={usage.isSuccess ? members.length : team.member_count} />
        <Button className="w-full" variant="outline" loading={issueKey.isPending} disabled={!usage.isSuccess || issued !== null}
          onClick={() => issueKey.mutate()}><KeyRound aria-hidden className="size-4" />{t('team:issueKey')}</Button>
      </GuidedSummaryCard>}
      footer={<Button variant="outline" disabled={issueKey.isPending} onClick={close}>{t('team:closeWorkspace')}</Button>}>
      {dialog}
      {active && issued !== null && <Alert tone="warning" title={t('team:keyOnceOnly')} className="mb-4 scroll-mt-4">
        <div ref={receipt} className="mt-2 flex items-center gap-2 rounded-md border border-border bg-card p-2">
          <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground">{issued}</code>
          <CopyButton value={issued} className="max-md:size-11" />
        </div>
        <Button className="mt-2" size="sm" variant="outline" onClick={() => { setIssued(null); issueKey.reset() }}>{t('team:keyClose')}</Button>
      </Alert>}
      <h3 className="mb-3 text-sm font-semibold">{t('team:memberUsage')}</h3>
      {usage.isError ? <ErrorState message={describeError(usage.error)} onRetry={() => void usage.refetch()} />
        : usage.isPending ? <TableSkeleton rows={3} cols={5} /> : (
          <Table stickyFirstColumn aria-label={t('team:memberUsage')}>
            <THead><Tr>
              <Th>{t('common:username')}</Th>
              <Th>{t('team:memberRole')}</Th>
              <Th numeric>{t('team:monthSpend')}</Th>
              <Th numeric>{t('team:monthlyLimit')}</Th>
              <Th numeric>{t('team:totalSpend')}</Th>
              {canManage && <Th className="text-right">{t('common:actions')}</Th>}
            </Tr></THead>
            <TBody>{members.map(m => (
              <Tr key={m.member_user_id}>
                <Td className="max-w-36 truncate font-medium" title={m.username}>{m.username}</Td>
                <Td><Badge variant={m.role === 'owner' ? 'success' : 'muted'}>{teamRoleLabel(m.role, t)}</Badge></Td>
                <Td numeric>{money(m.month_spend_micro)}</Td>
                <Td numeric>{m.monthly_spend_limit_micro === null ? t('team:noLimit') : money(m.monthly_spend_limit_micro)}</Td>
                <Td numeric>{money(m.total_spend_micro)}</Td>
                {canManage && <Td className="text-right">
                  {(m.role === 'member' || (m.role === 'admin' && team.role === 'owner')) && <IconButton icon={Pencil} label={t('team:editMember', { name: m.username })} onClick={() => setEditing(m)} />}
                </Td>}
              </Tr>
            ))}</TBody>
          </Table>
        )}
      {canManage && pendingInvites.length > 0 && (
        <div className="mt-6" data-slot="team-pending-invites">
          <h3 className="mb-3 text-sm font-semibold">{t('team:pendingInvites')}</h3>
          <Table aria-label={t('team:pendingInvites')}>
            <THead><Tr>
              <Th>{t('team:invitee')}</Th>
              <Th>{t('team:memberRole')}</Th>
              <Th numeric>{t('team:monthlyLimit')}</Th>
              <Th className="text-right">{t('common:actions')}</Th>
            </Tr></THead>
            <TBody>{pendingInvites.map((inv) => (
              <Tr key={inv.invite_id}>
                <Td className="max-w-48 truncate font-mono text-xs" title={inv.invitee_hint}>{inv.invitee_hint}</Td>
                <Td><Badge variant="muted">{teamRoleLabel(inv.role, t)}</Badge></Td>
                <Td numeric>{inv.monthly_spend_limit_micro === null ? t('team:noLimit') : money(inv.monthly_spend_limit_micro)}</Td>
                <Td className="text-right">
                  {(inv.role === 'member' || team.role === 'owner') && (
                    <IconButton
                      icon={Trash2}
                      label={t('team:revokeInvite', { target: inv.invitee_hint })}
                      onClick={() => confirm({
                        title: t('team:revokeInviteTitle'),
                        description: t('team:revokeInviteDesc', { target: inv.invitee_hint }),
                        confirmLabel: t('team:revokeInviteConfirm'),
                        onConfirm: () => revokeInvite.mutate(inv.invite_id),
                      })}
                    />
                  )}
                </Td>
              </Tr>
            ))}</TBody>
          </Table>
        </div>
      )}
      {canManage && active && editing === 'invite' && (
        <InviteMemberDrawer team={team} onClose={dismissMember} onDirtyChange={setMemberDirty} />
      )}
      {canManage && active && editing !== null && editing !== 'invite' && (
        <MemberDrawer team={team} initial={editing} onClose={dismissMember} onDirtyChange={setMemberDirty} />
      )}
    </WorkspacePanel>
  )
}

function InviteMemberDrawer({
  team,
  onClose,
  onDirtyChange,
}: {
  team: TeamRow
  onClose: () => void
  onDirtyChange: (dirty: boolean) => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [target, setTarget] = useState('')
  const [role, setRole] = useState('member')
  const [limit, setLimit] = useState('')
  const trimmed = target.trim()
  const isEmail = trimmed.includes('@')
  const parsedId = isEmail ? null : parseNonNegativeInt(trimmed)
  const targetValid = isEmail
    ? trimmed.includes('.') && trimmed.indexOf('@') > 0 && trimmed.indexOf('@') < trimmed.length - 1
    : Boolean(parsedId && parsedId > 0)
  const amount = limit.trim() === '' ? null : usdToMicro(limit)
  const invalidLimit = limit.trim() !== '' && amount === null
  const submitting = useRef(false)
  const dirty = Boolean(target || limit || role !== 'member')
  useLayoutEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])

  const invite = useMutation({
    mutationFn: () =>
      apiFetch(`/api/teams/${team.team_id}/invites`, {
        method: 'POST',
        body: {
          ...(isEmail ? { email: trimmed } : { user_id: parsedId }),
          role,
          monthly_spend_limit_micro: amount,
        },
      }),
    onSuccess: () => {
      toast.success(t('team:inviteSent'))
      void queryClient.invalidateQueries({ queryKey: qk.teamInvites(team.team_id) })
      onClose()
    },
  })

  const valid = targetValid && !invalidLimit && !invite.isPending

  return (
    <Drawer
      presentation="compact"
      dirty={dirty}
      busy={invite.isPending}
      onClose={onClose}
      title={t('team:inviteMember')}
      description={team.name}
      footer={(requestClose) => (
        <>
          <Button variant="ghost" disabled={invite.isPending} onClick={requestClose}>
            {t('common:cancel')}
          </Button>
          <Button type="submit" form="team-invite-form" loading={invite.isPending} disabled={!valid}>
            {t('team:inviteSend')}
          </Button>
        </>
      )}
    >
      <form
        id="team-invite-form"
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (!valid || submitting.current) return
          submitting.current = true
          invite.mutate(undefined, { onSettled: () => { submitting.current = false } })
        }}
      >
        <Field label={t('team:inviteTarget')} htmlFor="muid" hint={t('team:inviteTargetHint')}>
          <Input
            id="muid"
            autoComplete="off"
            placeholder={t('team:inviteTargetPlaceholder')}
            value={target}
            aria-invalid={Boolean(target) && !targetValid}
            onChange={(e) => setTarget(e.target.value)}
          />
        </Field>
        <Field label={t('team:memberRole')} htmlFor="mrole">
          <Select
            id="mrole"
            value={role}
            onChange={setRole}
            className="w-full"
            options={
              team.role === 'owner'
                ? [
                    { value: 'member', label: t('team:roleMember') },
                    { value: 'admin', label: t('team:roleAdmin') },
                  ]
                : [{ value: 'member', label: t('team:roleMember') }]
            }
          />
        </Field>
        <Field
          label={t('team:monthlyLimit')}
          htmlFor="mlimit"
          error={invalidLimit ? t('team:invalidLimit') : undefined}
        >
          <Input
            id="mlimit"
            inputMode="decimal"
            value={limit}
            placeholder={t('team:noLimit')}
            onChange={(e) => setLimit(e.target.value)}
          />
        </Field>
      </form>
    </Drawer>
  )
}

interface MemberProps {
  team: TeamRow
  initial: MemberRow
  onClose: () => void
  onDirtyChange: (dirty: boolean) => void
}

function MemberDrawer({ team, initial, onClose, onDirtyChange }: MemberProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [role, setRole] = useState(initial.role)
  const [limit, setLimit] = useState(() =>
    initial.monthly_spend_limit_micro == null ? '' : microToUsd(initial.monthly_spend_limit_micro),
  )
  const amount = limit.trim() === '' ? null : usdToMicro(limit)
  const invalid = limit.trim() !== '' && amount === null
  const submitting = useRef(false)
  const dirty = role !== initial.role || amount !== initial.monthly_spend_limit_micro || invalid
  useLayoutEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  const save = useMutation({
    mutationFn: () => apiFetch(`/api/teams/${team.team_id}/members`, {
      method: 'POST', body: { user_id: initial.member_user_id, role, monthly_spend_limit_micro: amount },
    }),
    onSuccess: () => {
      toast.success(t('common:saved'))
      void queryClient.invalidateQueries({ queryKey: qk.teamUsage(team.team_id) })
      void queryClient.invalidateQueries({ queryKey: qk.myTeams })
      onClose()
    },
  })
  const valid = !invalid && dirty && !save.isPending
  return <Drawer presentation="compact" dirty={dirty} busy={save.isPending} onClose={onClose}
    title={t('team:editMember', { name: initial.username })}
    description={team.name} footer={requestClose => <>
      <Button variant="ghost" disabled={save.isPending} onClick={requestClose}>{t('common:cancel')}</Button>
      <Button type="submit" form="team-member-form" loading={save.isPending} disabled={!valid}>{t('common:save')}</Button>
    </>}>
    <form id="team-member-form" className="flex flex-col gap-4" onSubmit={event => {
      event.preventDefault()
      if (!valid || submitting.current) return
      submitting.current = true
      save.mutate(undefined, { onSettled: () => { submitting.current = false } })
    }}>
      <Field label={t('team:memberUserId')} htmlFor="muid">
        <Input id="muid" inputMode="numeric" value={String(initial.member_user_id)} disabled />
      </Field>
      <Field label={t('team:memberRole')} htmlFor="mrole">
        <Select id="mrole" value={role} onChange={setRole} className="w-full" options={
          team.role === 'owner'
            ? [{ value: 'member', label: t('team:roleMember') }, { value: 'admin', label: t('team:roleAdmin') }]
            : [{ value: 'member', label: t('team:roleMember') }]
        } />
      </Field>
      <Field label={t('team:monthlyLimit')} htmlFor="mlimit" error={invalid ? t('team:invalidLimit') : undefined}>
        <Input id="mlimit" inputMode="decimal" value={limit} placeholder={t('team:noLimit')} onChange={e => setLimit(e.target.value)} />
      </Field>
    </form>
  </Drawer>
}
