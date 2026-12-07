import { Link, useNavigate } from '@tanstack/react-router'
import { MailCheck } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { AuthLayout } from '@/features/auth/AuthLayout'
import { describeAuthError } from '@/features/auth/LoginForm'
import { ApiError, apiFetch } from '@/lib/api'
import { cn } from '@/lib/utils'

/// 找回密码第一步：填邮箱 → 后端寄重置链接（IMPLEMENTATION §11.27）。
/// 后端无论邮箱是否存在都回 ok（防枚举），所以成功态文案只能说"如果这个邮箱有账号就会收到信"。
export function ForgotPasswordForm({ initialEmail }: { initialEmail?: string }) {
  const { t, i18n } = useTranslation()
  const [email, setEmail] = useState(initialEmail ?? '')
  const [sent, setSent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [emailError, setEmailError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (!email.trim() || !email.includes('@')) {
      setEmailError(t('auth:emailRequired'))
      document.getElementById('forgot-email')?.focus()
      return
    }
    setEmailError(null)
    setBusy(true)
    setError(null)
    try {
      await apiFetch('/auth/password/forgot', {
        method: 'POST',
        body: { email: email.trim(), lang: i18n.language },
      })
      setSent(true)
    } catch (err) {
      setError(describeAuthError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthLayout title={t('auth:forgotTitle')} subtitle={t('auth:forgotSubtitle')} footer={<BackToLogin />}>
      <div className="flex flex-col gap-5 rounded-xl border border-border bg-card p-6 shadow-card">
        {sent ? (
          <>
            <Alert tone="success">
              <span className="flex items-start gap-2">
                <MailCheck aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                {t('auth:forgotSent', { email: email.trim() })}
              </span>
            </Alert>
            <div className="flex flex-col gap-2 sm:flex-row-reverse">
              <Link to="/" className={cn(buttonVariants({ size: 'lg' }), 'sm:flex-1')}>
                {t('auth:backToLogin')}
              </Link>
              <Button type="button" variant="ghost" size="lg" className="sm:flex-1" onClick={() => setSent(false)}>
                {t('auth:tryAnotherEmail')}
              </Button>
            </div>
          </>
        ) : (
          <form
            noValidate
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <Field label={t('auth:email')} htmlFor="forgot-email" error={emailError} reserveError>
              <Input
                id="forgot-email"
                type="email"
                autoComplete="email"
                autoFocus
                aria-invalid={Boolean(emailError) || undefined}
                value={email}
                onChange={(e) => {
                  setEmailError(null)
                  setEmail(e.target.value)
                }}
              />
            </Field>
            {error && <Alert tone="destructive">{error}</Alert>}
            <Button type="submit" size="lg" loading={busy}>
              {t('auth:sendResetLink')}
            </Button>
          </form>
        )}
      </div>
    </AuthLayout>
  )
}

/// 找回密码第二步：邮件链接 `/reset-password?token=…` 落地，设新密码。
/// token 一次性、30 分钟有效；错 / 过期后端回 400 reset_token_invalid，提示重新申请。
export function ResetPasswordForm({ token }: { token: string }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tokenInvalid, setTokenInvalid] = useState(false)
  const mismatch = confirm.length > 0 && confirm !== password

  const submit = async () => {
    if (password.length < 8) {
      setPasswordError(t('auth:passwordTooShort'))
      document.getElementById('reset-password')?.focus()
      return
    }
    if (confirm !== password) {
      setConfirmError(t('auth:passwordMismatch'))
      document.getElementById('reset-confirm')?.focus()
      return
    }
    setPasswordError(null)
    setConfirmError(null)
    setBusy(true)
    setError(null)
    try {
      await apiFetch('/auth/password/reset', { method: 'POST', body: { token, password } })
      setDone(true)
    } catch (err) {
      setTokenInvalid(err instanceof ApiError && err.code === 'bad_request' && err.param === 'reset_token_invalid')
      setError(describeAuthError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthLayout title={t('auth:resetTitle')} subtitle={t('auth:resetSubtitle')} footer={<BackToLogin />}>
      <div className="flex flex-col gap-5 rounded-xl border border-border bg-card p-6 shadow-card">
        {token.length === 0 ? (
          <>
            <Alert tone="warning">{t('auth:resetTokenInvalid')}</Alert>
            <Link to="/forgot-password" className={buttonVariants({ size: 'lg' })}>
              {t('auth:requestNewLink')}
            </Link>
          </>
        ) : done ? (
          <>
            <Alert tone="success">{t('auth:resetDone')}</Alert>
            <Button size="lg" onClick={() => void navigate({ to: '/' })}>
              {t('auth:backToLogin')}
            </Button>
          </>
        ) : (
          <form
            noValidate
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <Field label={t('auth:passwordMin')} htmlFor="reset-password" error={passwordError} reserveError>
              <PasswordInput
                id="reset-password"
                autoComplete="new-password"
                autoFocus
                aria-invalid={Boolean(passwordError) || undefined}
                value={password}
                onChange={(e) => {
                  setPasswordError(null)
                  setPassword(e.target.value)
                }}
              />
            </Field>
            <Field
              label={t('auth:confirmPassword')}
              htmlFor="reset-confirm"
              error={confirmError ?? (mismatch ? t('auth:passwordMismatch') : null)}
              reserveError
            >
              <PasswordInput
                id="reset-confirm"
                autoComplete="new-password"
                aria-invalid={Boolean(confirmError || mismatch) || undefined}
                value={confirm}
                onChange={(e) => {
                  setConfirmError(null)
                  setConfirm(e.target.value)
                }}
              />
            </Field>
            {error && <Alert tone="destructive">{error}</Alert>}
            {tokenInvalid ? (
              <Link to="/forgot-password" className={buttonVariants({ size: 'lg' })}>
                {t('auth:requestNewLink')}
              </Link>
            ) : (
              <Button type="submit" size="lg" loading={busy}>
                {t('auth:resetSubmit')}
              </Button>
            )}
          </form>
        )}
      </div>
    </AuthLayout>
  )
}

function BackToLogin() {
  const { t } = useTranslation()
  return (
    <Link to="/" className="inline-flex min-h-8 items-center rounded-sm underline-offset-4 outline-none transition-[color] hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
      {t('auth:backToLogin')}
    </Link>
  )
}
