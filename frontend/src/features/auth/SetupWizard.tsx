import { useNavigate } from '@tanstack/react-router'
import { KeyRound, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { AuthLayout } from '@/features/auth/AuthLayout'
import { apiFetch, setKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/// 首启向导：创建超管 → 一次性展示 key → 直接进控制台。
/// 两步各占一屏，顶部步骤条告诉用户"还有几步"；key 只显示一次，故给复制按钮。
export function SetupWizard() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [setupToken, setSetupToken] = useState('')
  const [apiKey, setApiKey] = useState<string | null>(null)
  const [hasWebSession, setHasWebSession] = useState(false)
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const [emailError, setEmailError] = useState<string | null>(null)
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [entering, setEntering] = useState(false)

  const submit = async () => {
    const trimmedName = username.trim()
    const trimmedEmail = email.trim()
    if (!trimmedName) {
      setUsernameError(t('auth:usernameRequired'))
      document.getElementById('username')?.focus()
      return
    }
    if (!trimmedEmail || !trimmedEmail.includes('@') || !trimmedEmail.includes('.')) {
      setEmailError(t('auth:emailRequired'))
      document.getElementById('setup-email')?.focus()
      return
    }
    if (!password) {
      setPasswordError(t('auth:passwordRequired'))
      document.getElementById('setup-password')?.focus()
      return
    }
    if (password.length < 8) {
      setPasswordError(t('auth:passwordTooShort'))
      document.getElementById('setup-password')?.focus()
      return
    }
    if (confirmPassword !== password) {
      setConfirmError(t('auth:passwordMismatch'))
      document.getElementById('setup-confirm-password')?.focus()
      return
    }
    setUsernameError(null)
    setEmailError(null)
    setPasswordError(null)
    setConfirmError(null)
    setBusy(true)
    setError(null)
    try {
      const resp = await apiFetch<{ api_key: string; has_web_session?: boolean }>('/api/setup', {
        method: 'POST',
        body: {
          username: trimmedName,
          email: trimmedEmail,
          password,
          setup_token: setupToken || undefined,
        },
      })
      setApiKey(resp.api_key)
      setHasWebSession(resp.has_web_session === true)
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  const enterConsole = async () => {
    if (!apiKey) return
    setEntering(true)
    try {
      if (hasWebSession) {
        try {
          const { api_key } = await apiFetch<{ api_key: string }>('/auth/session-key', {
            method: 'POST',
            body: { name: 'web' },
            key: '',
          })
          setKey(api_key, 'account')
        } catch {
          setKey(apiKey, 'account')
        }
      } else {
        setKey(apiKey)
      }
      await navigate({ to: '/admin' })
    } finally {
      setEntering(false)
    }
  }

  const step = apiKey ? 2 : 1
  const steps = [
    { n: 1, icon: ShieldCheck, label: t('setup:step1') },
    { n: 2, icon: KeyRound, label: t('setup:step2') },
  ]

  return (
    <AuthLayout title={t('setup:title')} subtitle={t('setup:hint')}>
      <div className="flex flex-col gap-5 rounded-xl border border-border bg-card p-6 shadow-card">
        <ol className="flex items-center gap-2 text-xs">
          {steps.map((s, i) => {
            const reached = step >= s.n
            return (
              <li key={s.n} className="flex flex-1 items-center gap-2">
                <span
                  className={cn(
                    'flex h-6 w-6 shrink-0 items-center justify-center rounded-full',
                    reached ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
                  )}
                >
                  <s.icon className="h-3.5 w-3.5" />
                </span>
                <span className={step === s.n ? 'font-medium' : 'text-muted-foreground'}>
                  {s.label}
                </span>
                {i < steps.length - 1 && <span className="mx-1 h-px flex-1 bg-border" aria-hidden />}
              </li>
            )
          })}
        </ol>

        {apiKey ? (
          <div className="flex flex-col gap-4">
            <Alert tone="warning" title={t('setup:keyNote')}>
              {t('portal:keyMintedHint')}
            </Alert>
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 p-3">
              <code className="min-w-0 flex-1 font-mono text-xs break-all">{apiKey}</code>
              <CopyButton value={apiKey} />
            </div>
            <p className="text-xs leading-5 text-muted-foreground">{t('setup:passwordReady')}</p>
            <Button size="lg" loading={entering} onClick={() => void enterConsole()}>
              {t('setup:enter')}
            </Button>
          </div>
        ) : (
          <form
            noValidate
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <Field label={t('setup:username')} htmlFor="username" error={usernameError} reserveError>
              <Input
                id="username"
                autoFocus
                autoComplete="username"
                aria-invalid={Boolean(usernameError) || undefined}
                value={username}
                onChange={(e) => {
                  setUsernameError(null)
                  setUsername(e.target.value)
                }}
              />
            </Field>
            <Field label={t('auth:email')} htmlFor="setup-email" error={emailError} reserveError>
              <Input
                id="setup-email"
                type="email"
                autoComplete="email"
                aria-invalid={Boolean(emailError) || undefined}
                value={email}
                onChange={(e) => {
                  setEmailError(null)
                  setEmail(e.target.value)
                }}
              />
            </Field>
            <Field label={t('auth:passwordMin')} htmlFor="setup-password" error={passwordError} reserveError>
              <PasswordInput
                id="setup-password"
                autoComplete="new-password"
                aria-invalid={Boolean(passwordError) || undefined}
                value={password}
                onChange={(e) => {
                  setPasswordError(null)
                  setPassword(e.target.value)
                }}
              />
            </Field>
            <Field label={t('auth:confirmPassword')} htmlFor="setup-confirm-password" error={confirmError} reserveError>
              <PasswordInput
                id="setup-confirm-password"
                autoComplete="new-password"
                aria-invalid={Boolean(confirmError) || undefined}
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmError(null)
                  setConfirmPassword(e.target.value)
                }}
              />
            </Field>
            <Field label={t('setup:token')} htmlFor="setup-token" hint={t('setup:tokenHint')}>
              <PasswordInput id="setup-token" autoComplete="off" value={setupToken} onChange={(e) => setSetupToken(e.target.value)} />
            </Field>
            {error && <Alert tone="destructive">{error}</Alert>}
            <Button type="submit" size="lg" loading={busy}>
              {t('setup:submit')}
            </Button>
          </form>
        )}
      </div>
    </AuthLayout>
  )
}
