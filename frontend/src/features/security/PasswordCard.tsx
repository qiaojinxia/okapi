import { useMutation, useQueryClient } from '@tanstack/react-query'
import { KeyRound, LockKeyhole } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { toast } from '@/components/ui/toast'
import { isPinnedPortalKey, useMe } from '@/hooks/use-auth'
import { apiFetch, getLoginMode, setKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { invalidateSessions } from '@/lib/invalidate'

/// 账号密码管理卡片：
/// - 受限/委派密钥：不可绑定或修改主账号密码；
/// - 未设置密码（旧版密钥登录管理员 / 纯 OAuth 账号）：引导首次绑定邮箱与密码，绑定后自动升级为账号会话；
/// - 已有密码且处于非密钥登录会话：提供自助改密（需校验原密码，保留当前会话并踢掉其他设备）；
/// - 已有密码但当前为 API Key 登录：提示改用邮箱密码登录后再修改密码。
export function PasswordCard() {
  const { t } = useTranslation()
  const me = useMe()
  const queryClient = useQueryClient()

  const [email, setEmail] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)

  const boundEmail = me.data?.email ?? ''
  const needsBind = me.data?.has_password === false
  const pinned = isPinnedPortalKey(me.data)
  const hasWebSession = me.data?.has_web_session === true && getLoginMode() !== 'key'

  const bind = useMutation({
    mutationFn: async () => {
      const targetEmail = boundEmail || email.trim()
      const resp = await apiFetch<{ ok: boolean; email: string; has_web_session?: boolean }>(
        '/auth/password/bind',
        {
          method: 'POST',
          body: {
            email: boundEmail ? undefined : targetEmail,
            password: newPassword,
          },
        },
      )
      if (getLoginMode() !== 'account' && resp.has_web_session) {
        try {
          const { api_key } = await apiFetch<{ api_key: string }>('/auth/session-key', {
            method: 'POST',
            body: { name: 'web' },
            key: '',
          })
          setKey(api_key, 'account')
        } catch {
          // 保留现有登录凭证，Cookie 已生效
        }
      }
      return resp
    },
    onSuccess: () => {
      toast.success(t('security:bindDone'))
      setEmail('')
      setNewPassword('')
      setConfirmPassword('')
      setFieldError(null)
      setServerError(null)
      void invalidateSessions(queryClient)
    },
    onError: (err) => setServerError(describeError(err)),
  })

  const change = useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean; revoked_other_sessions?: number }>('/auth/password/change', {
        method: 'POST',
        body: {
          current_password: currentPassword,
          new_password: newPassword,
        },
      }),
    onSuccess: () => {
      toast.success(t('security:changeDone'))
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setFieldError(null)
      setServerError(null)
      void invalidateSessions(queryClient)
    },
    onError: (err) => setServerError(describeError(err)),
  })

  if (!me.data) return null

  const submitBind = () => {
    const targetEmail = boundEmail || email.trim()
    if (!targetEmail || !targetEmail.includes('@') || !targetEmail.includes('.')) {
      setFieldError(t('auth:emailRequired'))
      return
    }
    if (newPassword.length < 8) {
      setFieldError(t('auth:passwordTooShort'))
      return
    }
    if (confirmPassword !== newPassword) {
      setFieldError(t('auth:passwordMismatch'))
      return
    }
    setFieldError(null)
    setServerError(null)
    bind.mutate()
  }

  const submitChange = () => {
    if (!currentPassword) {
      setFieldError(t('security:currentPasswordRequired'))
      return
    }
    if (newPassword.length < 8) {
      setFieldError(t('auth:passwordTooShort'))
      return
    }
    if (newPassword === currentPassword) {
      setFieldError(t('errors:password_unchanged'))
      return
    }
    if (confirmPassword !== newPassword) {
      setFieldError(t('auth:passwordMismatch'))
      return
    }
    setFieldError(null)
    setServerError(null)
    change.mutate()
  }

  return (
    <Card data-slot="security-password" className="min-w-0">
      <CardHeader className="border-b border-border/60 pb-4">
        <CardTitle className="flex items-center gap-2">
          {needsBind ? (
            <KeyRound className="h-4 w-4 text-primary" />
          ) : (
            <LockKeyhole className="h-4 w-4 text-primary" />
          )}
          {needsBind ? t('security:bindTitle') : t('security:passwordTitle')}
        </CardTitle>
        <CardDescription className="leading-5">
          {needsBind ? t('security:bindDesc') : t('security:passwordDesc')}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 pt-5">
        {pinned ? (
          <Alert tone="warning">{t('security:passwordKeyRestricted')}</Alert>
        ) : needsBind ? (
          <form
            noValidate
            className="flex max-w-md flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              submitBind()
            }}
          >
            <Field label={t('auth:email')} htmlFor="bind-email">
              <Input
                id="bind-email"
                type="email"
                autoComplete="email"
                disabled={Boolean(boundEmail)}
                value={boundEmail || email}
                onChange={(e) => {
                  setFieldError(null)
                  setEmail(e.target.value)
                }}
              />
            </Field>
            <Field label={t('auth:passwordMin')} htmlFor="bind-password">
              <PasswordInput
                id="bind-password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => {
                  setFieldError(null)
                  setNewPassword(e.target.value)
                }}
              />
            </Field>
            <Field label={t('auth:confirmPassword')} htmlFor="bind-confirm">
              <PasswordInput
                id="bind-confirm"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => {
                  setFieldError(null)
                  setConfirmPassword(e.target.value)
                }}
              />
            </Field>
            {(fieldError || serverError) && (
              <Alert tone="destructive">{fieldError ?? serverError}</Alert>
            )}
            <div>
              <Button type="submit" loading={bind.isPending}>
                {t('security:bindSubmit')}
              </Button>
            </div>
          </form>
        ) : !hasWebSession ? (
          <Alert tone="warning">{t('security:passwordSessionRequired')}</Alert>
        ) : (
          <form
            noValidate
            className="flex max-w-md flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              submitChange()
            }}
          >
            <Field label={t('security:currentPassword')} htmlFor="change-current-password">
              <PasswordInput
                id="change-current-password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => {
                  setFieldError(null)
                  setCurrentPassword(e.target.value)
                }}
              />
            </Field>
            <Field label={t('security:newPassword')} htmlFor="change-new-password">
              <PasswordInput
                id="change-new-password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => {
                  setFieldError(null)
                  setNewPassword(e.target.value)
                }}
              />
            </Field>
            <Field label={t('auth:confirmPassword')} htmlFor="change-confirm-password">
              <PasswordInput
                id="change-confirm-password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => {
                  setFieldError(null)
                  setConfirmPassword(e.target.value)
                }}
              />
            </Field>
            {(fieldError || serverError) && (
              <Alert tone="destructive">{fieldError ?? serverError}</Alert>
            )}
            <div>
              <Button type="submit" loading={change.isPending}>
                {t('security:changeSubmit')}
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  )
}
