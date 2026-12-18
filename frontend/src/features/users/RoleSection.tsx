import { useMutation } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useConfirm } from '@/components/ui/confirm'
import { FieldGroup } from '@/components/ui/drawer'
import { Label } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { toast } from '@/components/ui/toast'
import type { RoleRow } from '@/features/roles/api'
import { apiFetch } from '@/lib/api'
import { BUILTIN_ROLES, roleLabel } from '@/lib/roles'

interface RoleSectionProps {
  userId: number
  username: string
  currentRole: number
  currentRoleIds: number[]
  roles: RoleRow[]
  onDone: () => void
  onDirtyChange: (dirty: boolean) => void
}

function normalizeIds(ids: number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b)
}

export function RoleSection({ userId, username, currentRole, currentRoleIds, roles, onDone, onDirtyChange }: RoleSectionProps) {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  const initialIds = useMemo(() => normalizeIds(currentRoleIds), [currentRoleIds])
  const initialKey = initialIds.join(',')
  const [role, setRole] = useState('')
  const [selectedIds, setSelectedIds] = useState<number[] | null>(null)
  const activeIds = selectedIds ?? initialIds
  const activeKey = activeIds.join(',')
  const rolesDirty = selectedIds !== null && activeKey !== initialKey
  const dirty = role !== '' || rolesDirty
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  useEffect(() => {
    setRole('')
    setSelectedIds(null)
  }, [userId, initialKey])

  const assign = useMutation({
    mutationFn: () =>
      apiFetch(`/admin/users/${userId}/role`, {
        method: 'POST',
        body: {
          role: role === '' ? undefined : Number(role),
          admin_role_ids: rolesDirty ? activeIds : undefined,
        },
      }),
    onSuccess: () => {
      setRole('')
      setSelectedIds(null)
      toast.success(t('common:saved'))
      onDone()
    },
  })

  const toggleRole = (id: number) => {
    const base = selectedIds ?? initialIds
    const next = base.includes(id) ? base.filter(item => item !== id) : [...base, id]
    setSelectedIds(normalizeIds(next))
  }
  const unbindAll = () => setSelectedIds([])

  const effectiveRole = role === '' ? currentRole : Number(role)
  const escalatesToFullAdmin = rolesDirty && activeIds.length === 0 && initialIds.length > 0 && effectiveRole === 10
  const selectedNames = activeIds.map(id => {
    const found = roles.find(r => r.id === id)
    return found ? `${found.display_name} (${found.role_code})` : `#${id}`
  })
  const review = () => {
    const parts = [
      role && roleLabel(Number(role), t),
      rolesDirty && (selectedNames.length === 0 ? t('admin:roleUnbind') : selectedNames.join(', ')),
    ].filter(Boolean)
    const summary = t('admin:workspaceUserRoleCheck', {
      user: `${username} (#${userId})`,
      roles: parts.join(' · '),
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
      <fieldset disabled={assign.isPending} className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="role">{t('admin:roleBuiltin')}</Label>
            <Select
              id="role"
              className="w-40"
              value={role}
              onChange={setRole}
              placeholder={t('admin:roleKeep')}
              options={BUILTIN_ROLES.map((r) => ({ value: String(r), label: roleLabel(r, t) }))}
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={assign.isPending || !dirty}
            onClick={review}
          >
            {t('admin:roleAssign')}
          </Button>
        </div>
        {(roles.length > 0 || activeIds.length > 0) && (
          <div className="space-y-2" data-slot="user-role-list">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">{t('admin:roleCustom')}</span>
              {activeIds.length > 0 && (
                <Button type="button" size="xs" variant="ghost" onClick={unbindAll}>
                  {t('admin:roleUnbindAll')}
                </Button>
              )}
            </div>
            <div className="grid gap-x-3 gap-y-1 sm:grid-cols-2">
              {roles.map(r => (
                <Checkbox
                  key={r.id}
                  label={`${r.display_name} (${r.role_code})`}
                  checked={activeIds.includes(r.id)}
                  onChange={() => toggleRole(r.id)}
                  className="min-h-10 min-w-0 break-all"
                />
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{t('admin:roleCustomMultiHint')}</p>
          </div>
        )}
      </fieldset>
    </FieldGroup>
  )
}
