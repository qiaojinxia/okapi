import { useMutation, useQueryClient } from '@tanstack/react-query'
import { UserPlus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Drawer } from '@/components/ui/drawer'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { Select } from '@/components/ui/select'
import { toast } from '@/components/ui/toast'
import { useMe } from '@/hooks/use-auth'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { roleLabel } from '@/lib/roles'

export function CreateUserDrawer({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const me = useMe().data
  const queryClient = useQueryClient()
  const isSuperAdmin = (me?.role ?? 0) >= 100

  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [role, setRole] = useState('1')
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)

  const dirty = Boolean(username.trim() || email.trim() || password || confirmPassword || role !== '1')

  const create = useMutation({
    mutationFn: () =>
      apiFetch<{ id: number; username: string; email: string; role: number }>('/admin/users', {
        method: 'POST',
        body: {
          username: username.trim(),
          email: email.trim(),
          password,
          role: Number(role),
        },
      }),
    onSuccess: () => {
      toast.success(t('admin:userCreated'))
      void queryClient.invalidateQueries({ queryKey: qk.adminUsersAll })
      onClose()
    },
    onError: (err) => setServerError(describeError(err)),
  })

  const submit = () => {
    const trimmedName = username.trim()
    const trimmedEmail = email.trim()
    if (!trimmedName) {
      setFieldError(t('auth:usernameRequired'))
      return
    }
    if (!trimmedEmail || !trimmedEmail.includes('@') || !trimmedEmail.includes('.')) {
      setFieldError(t('auth:emailRequired'))
      return
    }
    if (password.length < 8) {
      setFieldError(t('auth:passwordTooShort'))
      return
    }
    if (confirmPassword !== password) {
      setFieldError(t('auth:passwordMismatch'))
      return
    }
    setFieldError(null)
    setServerError(null)
    create.mutate()
  }

  const roleChoices = isSuperAdmin ? [1, 10] : [1]

  return (
    <Drawer
      id="create-user-drawer"
      title={t('admin:userCreateTitle')}
      description={t('admin:userCreateDesc')}
      icon={<UserPlus aria-hidden className="mt-1 size-5 text-primary-ink" />}
      dirty={dirty}
      busy={create.isPending}
      onClose={onClose}
      footer={(requestClose) => (
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" disabled={create.isPending} onClick={requestClose}>
            {t('common:cancel')}
          </Button>
          <Button type="submit" form="create-user-form" loading={create.isPending}>
            {t('admin:userCreateSubmit')}
          </Button>
        </div>
      )}
    >
      <form
        id="create-user-form"
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <Field label={t('common:username')} htmlFor="new-user-username">
          <Input
            id="new-user-username"
            autoComplete="off"
            value={username}
            onChange={(e) => {
              setFieldError(null)
              setUsername(e.target.value)
            }}
          />
        </Field>
        <Field label={t('auth:email')} htmlFor="new-user-email">
          <Input
            id="new-user-email"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(e) => {
              setFieldError(null)
              setEmail(e.target.value)
            }}
          />
        </Field>
        <Field label={t('admin:userInitialPassword')} htmlFor="new-user-password">
          <PasswordInput
            id="new-user-password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => {
              setFieldError(null)
              setPassword(e.target.value)
            }}
          />
        </Field>
        <Field label={t('auth:confirmPassword')} htmlFor="new-user-confirm-password">
          <PasswordInput
            id="new-user-confirm-password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => {
              setFieldError(null)
              setConfirmPassword(e.target.value)
            }}
          />
        </Field>
        <Field label={t('admin:usersRole')} htmlFor="new-user-role">
          <Select
            id="new-user-role"
            value={role}
            onChange={setRole}
            options={roleChoices.map((r) => ({ value: String(r), label: roleLabel(r, t) }))}
          />
        </Field>
        {(fieldError || serverError) && (
          <Alert tone="destructive">{fieldError ?? serverError}</Alert>
        )}
      </form>
    </Drawer>
  )
}
