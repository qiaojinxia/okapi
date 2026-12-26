import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { KeyRound, ScrollText, UserRound } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { FieldGroup } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { GuidedSummaryCard, GuidedSummaryRow } from '@/components/ui/guided-workspace'
import { PasswordInput } from '@/components/ui/password-input'
import { ErrorState, LoadingState } from '@/components/ui/state'
import { TabPanel, Tabs } from '@/components/ui/tabs'
import { EditorSurface, type EditorModeProps } from '@/components/ui/workspace-panel'
import { toast } from '@/components/ui/toast'
import { roleOptions } from '@/features/roles/api'
import { BalanceSection } from '@/features/users/BalanceSection'
import { GroupsSection } from '@/features/users/GroupsSection'
import { MultiplierSection } from '@/features/users/MultiplierSection'
import { RoleSection } from '@/features/users/RoleSection'
import { SubscriptionSection } from '@/features/users/SubscriptionSection'
import type { Overview, UserQuick, UserRow } from '@/features/users/types'
import { useMe, usePermission } from '@/hooks/use-auth'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { invalidateUser } from '@/lib/invalidate'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { roleLabel } from '@/lib/roles'

const UsageSection = lazy(() => import('@/features/users/UsageSection').then((m) => ({ default: m.UsageSection })))
const sections = ['usage', 'balance', 'subscription', 'groups', 'role', 'actions'] as const
type UserTab = (typeof sections)[number]

interface UserDrawerProps extends EditorModeProps {
  row: UserRow
  focus?: UserQuick
  onCancel: () => void
}

export function UserDrawer({ row, focus, onCancel, ...surface }: UserDrawerProps) {
  const { t, i18n } = useTranslation()
  const { quick, active, onClose } = surface
  const userId = row.id
  const me = useMe().data
  const can = usePermission()
  const canAssist = can('user.assist')
  const canAssign = can('role.manage') && (me?.role ?? 0) >= 100
  const canCredit = can('user.balance_adjust')
  const canPrice = can('pricing.write')
  const queryClient = useQueryClient()
  const { confirm, dialog } = useConfirm()
  const [selected, setSelected] = useState<UserTab>(focus === 'multiplier' ? 'balance' : focus ?? 'usage')
  const [creditDirty, setCreditDirty] = useState(false)
  const [priceDirty, setPriceDirty] = useState(false)
  const [roleDirty, setRoleDirty] = useState(false)
  const [groupsDirty, setGroupsDirty] = useState(false)
  const [subDirty, setSubDirty] = useState(false)
  const [resetPassword, setResetPassword] = useState('')
  const [resetPasswordConfirm, setResetPasswordConfirm] = useState('')
  const [resetPasswordError, setResetPasswordError] = useState<string | null>(null)
  const actionsDirty = Boolean(resetPassword || resetPasswordConfirm)
  const overview = useQuery({
    queryKey: qk.userOverview(userId),
    queryFn: () => apiFetch<Overview>(`/admin/users/${userId}/overview`),
    enabled: canAssist && (active || quick),
  })
  const ov = canAssist ? overview.data : undefined
  const user = ov?.user ?? row
  const banned = user.status === 2
  const allowed = {
    usage: canAssist,
    balance: canCredit || canPrice,
    subscription: can('user.read'),
    groups: canAssist && can('pricing.read') && can('user.manage') && (me?.user_id === userId || user.role < (me?.role ?? 0)),
    role: canAssign && me?.user_id !== userId,
    actions: can('user.manage') && me?.user_id !== userId && user.role < 100 && user.role < (me?.role ?? 0),
  }
  const labels = {
    usage: t('admin:userUsageTab'), balance: canCredit && canPrice ? t('admin:userBalanceAndPrice') : canCredit ? t('common:balance') : t('admin:usersMultiplier'),
    subscription: t('admin:userSubscriptionTab'), groups: t('admin:userGroupsTab'),
    role: t('admin:usersRole'), actions: t('admin:userActions'),
  }
  const changed = { usage: false, balance: creditDirty || priceDirty, role: roleDirty, groups: groupsDirty, subscription: subDirty, actions: actionsDirty }
  const tabs = sections.filter(id => allowed[id])
  const tab = allowed[selected] ? selected : tabs[0]
  const unsaved = tabs.filter(id => changed[id]).map(id => labels[id])
  const dirty = unsaved.length > 0
  const roles = useQuery({ ...roleOptions(), enabled: canAssign && active && tab === 'role' })
  const invalidate = () => invalidateUser(queryClient, userId)
  const manage = useMutation({
    mutationFn: (action: 'ban' | 'unban' | 'promote' | 'demote' | 'delete') =>
      apiFetch(`/admin/users/${userId}/manage`, { method: 'POST', body: { action } }),
    onSuccess: (_data, action) => {
      toast.success(t(action === 'delete' ? 'common:deleted' : 'common:saved'))
      if (action === 'delete') onClose()
      return invalidate()
    },
  })
  const resetPw = useMutation({
    mutationFn: (password: string) =>
      apiFetch(`/admin/users/${userId}/password`, { method: 'POST', body: { password } }),
    onSuccess: () => {
      toast.success(t('admin:resetPasswordDone'))
      setResetPassword('')
      setResetPasswordConfirm('')
      setResetPasswordError(null)
    },
    onError: (err) => setResetPasswordError(describeError(err)),
  })
  const submitResetPassword = () => {
    if (resetPassword.length < 8) {
      setResetPasswordError(t('auth:passwordTooShort'))
      return
    }
    if (resetPasswordConfirm !== resetPassword) {
      setResetPasswordError(t('auth:passwordMismatch'))
      return
    }
    setResetPasswordError(null)
    confirm({
      title: t('admin:resetPasswordTitle'),
      description: `${title} · ${t('admin:resetPasswordConfirmDesc')}`,
      confirmLabel: t('admin:resetPasswordSubmit'),
      onConfirm: () => resetPw.mutate(resetPassword),
    })
  }
  const title = `${t('admin:usersSelected', { id: userId })} · ${user.username}`
  const price = user.price_multiplier
  const profile = (
    <GuidedSummaryCard title={t('admin:userProfile')} className={quick ? 'mb-4 gap-2.5' : undefined}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">{t('common:balance')}</p>
          <p className="text-xl font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere]">{formatMoney(user.balance_micro, i18n.language)}</p>
        </div>
        <Badge dot variant={banned ? 'destructive' : 'success'}>{banned ? t('common:disabled') : t('common:enabled')}</Badge>
      </div>
      <GuidedSummaryRow label={t('admin:usersRole')} value={roleLabel(user.role, t)} />
      <GuidedSummaryRow label={t('admin:usersMultiplier')} value={price == null ? '—' : `×${price}`} mono />
      {canAssist && overview.isError ? (
        <ErrorState message={describeError(overview.error)} onRetry={() => void overview.refetch()} />
      ) : canAssist && !ov ? <LoadingState /> : ov && ov.groups.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {ov.groups.map(({ code }) => can('pricing.read') ? (
            <Link key={code} to="/admin/groups" className="rounded-full outline-none focus-visible:outline-2 focus-visible:outline-ring">
              <Badge variant="muted" className="hover:text-primary-ink">{t('portal:group')} {code}</Badge>
            </Link>
          ) : <Badge key={code} variant="muted">{t('portal:group')} {code}</Badge>)}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/80 pt-3 text-xs text-primary-ink [&>a]:inline-flex [&>a]:items-center [&>a]:gap-1.5 [&>a]:rounded-sm [&>a]:outline-ring [&>a:hover]:underline">
        <Link to="/admin/keys" search={{ user_id: userId }}><KeyRound aria-hidden className="size-3.5" />{t('portal:keys')} {ov?.keys.length}</Link>
        {can('billing.read') && <Link to="/admin/logs" search={{ user_id: userId, hours: 168 }}>
          <ScrollText aria-hidden className="size-3.5" />{t('admin:userViewLogs')}
        </Link>}
      </div>
    </GuidedSummaryCard>
  )
  const panel = (id: UserTab) => ({ id: `user-panel-${id}`, labelledBy: quick ? 'user-quick-label' : `user-sections-${id}`, active: tab === id })
  return (
    <EditorSurface
      {...surface} id="users-edit" labelledBy="users-tabs-edit" dataSlot="user-workspace"
      icon={<UserRound aria-hidden className="mt-1 size-5 text-primary-ink" />}
      quickPresentation={focus === 'usage' ? 'side' : focus === 'multiplier' ? 'compact' : 'standard'}
      title={title} description={t('admin:userDrawerDesc')} quickLabel={focus === 'usage' ? t('admin:userUsageTab') : t('admin:workspaceQuick')}
      className="[&_footer]:max-sm:gap-1 [&_footer_[data-slot=step-hint]]:max-sm:min-w-0 [&_footer_[data-slot=step-hint]]:max-sm:flex-1"
      dirty={dirty} busy={manage.isPending || resetPw.isPending} expandLabel={t('admin:workspaceUserFull')} onEscape={onCancel}
      hint={dirty ? t('admin:workspaceUserDraft', { sections: unsaved.join(' · ') }) : undefined}
      aside={profile}
      footer={<Button variant="outline" disabled={manage.isPending || resetPw.isPending} onClick={onCancel}>{t(quick ? 'common:close' : 'admin:workspaceClose')}</Button>}
    >
      {dialog}
      {quick && <span className="sr-only" id="user-quick-label">{focus === 'multiplier' ? t('admin:userMultiplier') : labels[tab]}</span>}
      {quick ? profile : <Tabs id="user-sections" ariaLabel={title} active={tab} onChange={id => setSelected(id as UserTab)}
        className="mb-4 w-full [&_[role=tablist]]:w-full [&_[role=tab]]:flex-1 [&_[role=tab]]:justify-center @max-[52rem]/workspace:[&_[role=tablist]]:grid @max-[52rem]/workspace:[&_[role=tablist]]:grid-cols-3 @max-[52rem]/workspace:[&_[role=tab]]:px-1 @max-[52rem]/workspace:[&_[role=tab]]:text-xs @max-[52rem]/workspace:[&_[role=tab]_span]:whitespace-normal"
        items={tabs.map(id => ({ id, label: labels[id], panelId: `user-panel-${id}`, dirty: changed[id] }))} />}
      {allowed.usage && <TabPanel {...panel('usage')}>
        {tab === 'usage' && (active || quick) && <Suspense fallback={<LoadingState />}><UsageSection userId={userId} /></Suspense>}
      </TabPanel>}
      {allowed.balance && <TabPanel {...panel('balance')} className="form-sections">
        {canCredit && (!quick || focus === 'balance') && <BalanceSection userId={userId} username={user.username} onDone={invalidate} onDirtyChange={setCreditDirty} />}
        {canPrice && (!quick || focus === 'multiplier') && (canAssist && !ov
          ? overview.isPending && <LoadingState />
          : <MultiplierSection userId={userId} current={price} onDone={invalidate} onDirtyChange={setPriceDirty} />)}
      </TabPanel>}
      {allowed.subscription && <TabPanel {...panel('subscription')} className="form-sections">
        <SubscriptionSection userId={userId} onDone={invalidate} onDirtyChange={setSubDirty} />
      </TabPanel>}
      {allowed.groups && <TabPanel {...panel('groups')} className="form-sections">
        <GroupsSection userId={userId} ready={ov !== undefined && !overview.isError}
          current={ov?.groups.map(g => g.code) ?? []} onDone={invalidate} onDirtyChange={setGroupsDirty} />
      </TabPanel>}
      {allowed.role && <TabPanel {...panel('role')} className="form-sections">
        {roles.isError && <ErrorState message={describeError(roles.error)} onRetry={() => void roles.refetch()} />}
        <RoleSection
          userId={userId}
          username={user.username}
          currentRole={user.role}
          currentRoleIds={ov?.user.admin_role_ids ?? row.admin_role_ids ?? (row.admin_role_id != null ? [row.admin_role_id] : [])}
          roles={roles.data?.data ?? []}
          onDone={invalidate}
          onDirtyChange={setRoleDirty}
        />
      </TabPanel>}
      {allowed.actions && <TabPanel {...panel('actions')} className="form-sections">
        <FieldGroup title={t('admin:userActions')} hint={t('admin:banHint')}>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => banned ? manage.mutate('unban') : confirm({
              title: t('admin:ban'), description: `${title} · ${t('common:confirmUserAction', { action: t('admin:ban') })}`,
              confirmLabel: t('admin:ban'), onConfirm: () => manage.mutate('ban'),
            })}>{banned ? t('admin:unban') : t('admin:ban')}</Button>
            {canAssign && (['promote', 'demote'] as const).map(action => (
              <Button key={action} variant="outline" onClick={() => confirm({
                title: t(`admin:${action}`), description: `${title} · ${t(`admin:${action}ConfirmDesc`)}`,
                confirmLabel: t(`admin:${action}`), onConfirm: () => manage.mutate(action),
              })}>{t(`admin:${action}`)}</Button>
            ))}
          </div>
          <div className="mt-2 border-t border-border pt-4">
            <Button variant="destructive" onClick={() => confirm({
              title: t('admin:softDelete'),
              description: [title, t('common:confirmUserAction', { action: t('admin:softDelete') }), dirty && t('common:unsavedLeaveDesc')].filter(Boolean).join(' · '),
              onConfirm: () => manage.mutate('delete'),
            })}>{t('admin:softDelete')}</Button>
          </div>
        </FieldGroup>
        <FieldGroup title={t('admin:resetPasswordTitle')} hint={t('admin:resetPasswordHint')}>
          {row.email ? (
            <form
              noValidate
              className="flex max-w-md flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault()
                submitResetPassword()
              }}
            >
              <Field label={t('admin:resetPasswordNew')} htmlFor="admin-reset-password">
                <PasswordInput
                  id="admin-reset-password"
                  autoComplete="new-password"
                  value={resetPassword}
                  onChange={(e) => {
                    setResetPasswordError(null)
                    setResetPassword(e.target.value)
                  }}
                />
              </Field>
              <Field label={t('auth:confirmPassword')} htmlFor="admin-reset-password-confirm" error={resetPasswordError}>
                <PasswordInput
                  id="admin-reset-password-confirm"
                  autoComplete="new-password"
                  value={resetPasswordConfirm}
                  onChange={(e) => {
                    setResetPasswordError(null)
                    setResetPasswordConfirm(e.target.value)
                  }}
                />
              </Field>
              <div>
                <Button type="submit" variant="outline" loading={resetPw.isPending}>
                  {t('admin:resetPasswordSubmit')}
                </Button>
              </div>
            </form>
          ) : (
            <Alert tone="info">{t('admin:resetPasswordNoEmail')}</Alert>
          )}
        </FieldGroup>
      </TabPanel>}
    </EditorSurface>
  )
}
