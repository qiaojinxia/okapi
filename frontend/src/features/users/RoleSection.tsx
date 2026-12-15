import { useMutation } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useConfirm } from '@/components/ui/confirm'
import { useTranslation } from 'react-i18next'
import type { RoleRow } from '@/features/roles/api'
import { BUILTIN_ROLES, roleLabel } from '@/lib/roles'
import { Button } from '@/components/ui/button'
import { FieldGroup } from '@/components/ui/drawer'
import { Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'

interface RoleSectionProps {
  userId: number
  username: string
  roles: RoleRow[]
  onDone: () => void
  onDirtyChange: (dirty: boolean) => void
}

export function RoleSection({ userId, username, roles, onDone, onDirtyChange }: RoleSectionProps) {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const [role, setRole] = useState('')
  const [adminRoleId, setAdminRoleId] = useState('')
  const dirty = role !== '' || adminRoleId !== ''
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])

  const assign = useMutation({
    mutationFn: () =>
      apiFetch(`/admin/users/${userId}/role`, {
        method: 'POST',
        body: {
          role: role === '' ? undefined : Number(role),
          admin_role_id: adminRoleId === '' ? undefined : Number(adminRoleId),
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
  const review = () => confirm({
    title: t('admin:workspaceUserRole'),
    description: t('admin:workspaceUserRoleCheck', {
      user: `${username} (#${userId})`,
      roles: [role && roleLabel(Number(role), t), custom && `${custom.display_name} (${custom.role_code})`].filter(Boolean).join(' · '),
    }),
    confirmLabel: t('admin:roleAssign'),
    onConfirm: () => assign.mutate(),
  })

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
            options={roles.map((r) => ({
              value: String(r.id),
              label: `${r.display_name} (${r.role_code})`,
            }))}
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={assign.isPending || !dirty || (adminRoleId !== '' && !custom)}
          onClick={review}
        >
          {t('admin:roleAssign')}
        </Button>
      </fieldset>
    </FieldGroup>
  )
}
