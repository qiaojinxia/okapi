import { useMutation } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm'
import { FieldGroup } from '@/components/ui/drawer'
import { Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { toast } from '@/components/ui/toast'
import type { RoleRow } from '@/features/roles/api'
import { apiFetch } from '@/lib/api'
import { BUILTIN_ROLES, roleLabel } from '@/lib/roles'

const CLEAR_CUSTOM_ROLE = '__clear__'

interface RoleSectionProps {
  userId: number
  username: string
  currentRole: number
  roles: RoleRow[]
  onDone: () => void
  onDirtyChange: (dirty: boolean) => void
}

export function RoleSection({ userId, username, currentRole, roles, onDone, onDirtyChange }: RoleSectionProps) {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const [role, setRole] = useState('')
  const [adminRoleId, setAdminRoleId] = useState('')
  const unbinding = adminRoleId === CLEAR_CUSTOM_ROLE
  const dirty = role !== '' || adminRoleId !== ''
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])

  const assign = useMutation({
    mutationFn: () =>
      apiFetch(`/admin/users/${userId}/role`, {
        method: 'POST',
        body: {
          role: role === '' ? undefined : Number(role),
          admin_role_id: adminRoleId === '' ? undefined : unbinding ? null : Number(adminRoleId),
        },
      }),
    onSuccess: () => {
      setRole('')
      setAdminRoleId('')
      toast.success(t('common:saved'))
      onDone()
    },
  })
  const custom = roles.find(r => String(r.id) === adminRoleId)
  const effectiveRole = role === '' ? currentRole : Number(role)
  const escalatesToFullAdmin = unbinding && effectiveRole === 10
  const review = () => {
    const summary = t('admin:workspaceUserRoleCheck', {
      user: `${username} (#${userId})`,
      roles: [
        role && roleLabel(Number(role), t),
        unbinding ? t('admin:roleUnbind') : custom && `${custom.display_name} (${custom.role_code})`,
      ].filter(Boolean).join(' · '),
    })
    confirm({
      title: t('admin:workspaceUserRole'),
      description: escalatesToFullAdmin ? (
        <div className="space-y-3">
          <p>{summary}</p>
          <Alert tone="warning">{t('admin:roleUnbindFullAdminWarn')}</Alert>
        </div>
      ) : summary,
      confirmLabel: t('admin:roleAssign'),
      onConfirm: () => assign.mutate(),
    })
  }

  return (
    <FieldGroup title={t('admin:usersRole')} hint={t('admin:roleAssignHint')}>
      {dialog}
      <fieldset disabled={assign.isPending} className="flex min-w-0 flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="role">{t('admin:roleBuiltin')}</Label>
          <Select
            id="role"
            className="w-36"
            value={role}
            onChange={setRole}
            placeholder={t('admin:roleKeep')}
            options={BUILTIN_ROLES.map((r) => ({ value: String(r), label: roleLabel(r, t) }))}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="arole">{t('admin:roleCustom')}</Label>
          <Select
            id="arole"
            className="w-52"
            value={adminRoleId}
            onChange={setAdminRoleId}
            placeholder={t('admin:roleKeep')}
            options={[
              { value: CLEAR_CUSTOM_ROLE, label: t('admin:roleUnbind') },
              ...roles.map((r) => ({
                value: String(r.id),
                label: `${r.display_name} (${r.role_code})`,
              })),
            ]}
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={assign.isPending || !dirty || (adminRoleId !== '' && !unbinding && !custom)}
          onClick={review}
        >
          {t('admin:roleAssign')}
        </Button>
      </fieldset>
    </FieldGroup>
  )
}
