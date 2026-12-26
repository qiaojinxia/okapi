import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { ApiError, apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { enterPortal, focusFirstField } from './auth-session'

interface PasswordTabFormProps {
  busy: boolean
  oauthPending: boolean
  error: string | null
  onBusyChange: (busy: boolean) => void
  onErrorChange: (error: string | null) => void
  onEmailChange: (email: string) => void
}

export function PasswordTabForm({
  busy,
  oauthPending,
  error,
  onBusyChange,
  onErrorChange,
  onEmailChange,
}: PasswordTabFormProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [form, setForm] = useState({ email: '', password: '', totp: '' })
  const [totpNeeded, setTotpNeeded] = useState(false)
  const [totpPrompt, setTotpPrompt] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  const clearFieldError = (name: string) =>
    setFieldErrors((prev) => (name in prev ? Object.fromEntries(Object.entries(prev).filter(([k]) => k !== name)) : prev))

  const submitPassword = async () => {
    const nextErrors: Record<string, string> = {}
    if (!form.email.trim() || !form.email.includes('@')) nextErrors.email = t('auth:emailRequired')
    if (!form.password) nextErrors.password = t('auth:passwordRequired')
    if (totpNeeded && !form.totp.trim()) nextErrors.totp = t('auth:totpCodeRequired')
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      focusFirstField(nextErrors)
      return
    }
    setFieldErrors({})
    onBusyChange(true)
    onErrorChange(null)
    try {
      await apiFetch('/auth/login', {
        method: 'POST',
        body: {
          email: form.email.trim(),
          password: form.password,
          totp_code: totpNeeded && form.totp ? form.totp : undefined,
        },
      })
      await enterPortal(navigate, 'web')
    } catch (err) {
      // 首次要求两步验证码不是错误：展开验证码输入框并用字段提示说明，不弹红色告警
      if (err instanceof ApiError && err.code === 'totp_required' && !totpNeeded) {
        setTotpNeeded(true)
        setTotpPrompt(describeError(err))
        return
      }
      onErrorChange(describeError(err))
    } finally {
      onBusyChange(false)
    }
  }

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        void submitPassword()
      }}
    >
      <Field label={t('auth:email')} htmlFor="email" error={fieldErrors.email}>
        <Input
          id="email"
          type="email"
          autoComplete="email"
          aria-invalid={Boolean(fieldErrors.email) || undefined}
          value={form.email}
          onChange={(e) => {
            clearFieldError('email')
            const email = e.target.value
            setForm((f) => ({ ...f, email }))
            onEmailChange(email)
          }}
        />
      </Field>
      <Field label={t('auth:password')} htmlFor="password" error={fieldErrors.password}>
        <PasswordInput
          id="password"
          autoComplete="current-password"
          aria-invalid={Boolean(fieldErrors.password) || undefined}
          value={form.password}
          onChange={(e) => {
            clearFieldError('password')
            setForm((f) => ({ ...f, password: e.target.value }))
          }}
        />
      </Field>
      {totpNeeded && (
        <Field label={t('auth:totpCode')} htmlFor="totp" hint={t('auth:totpHint')} error={fieldErrors.totp}>
          <Input
            id="totp"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            maxLength={8}
            aria-invalid={Boolean(fieldErrors.totp) || undefined}
            className="font-mono tracking-[0.3em]"
            value={form.totp}
            onChange={(e) => {
              clearFieldError('totp')
              onErrorChange(null)
              setForm((f) => ({ ...f, totp: e.target.value }))
            }}
          />
        </Field>
      )}
      {totpNeeded && totpPrompt !== null && !error && <Alert tone="info">{totpPrompt}</Alert>}
      {error && <Alert tone="destructive">{error}</Alert>}
      <Button type="submit" size="lg" loading={busy || oauthPending}>
        {t('common:login')}
      </Button>
    </form>
  )
}
