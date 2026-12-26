import { useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { ApiError, apiFetch } from '@/lib/api'
import { formatMoney } from '@/lib/money'
import {
  type RegistrationPolicy,
  describeAuthError,
  enterPortal,
  focusFirstField,
} from './auth-session'

interface RegisterTabFormProps {
  policy: RegistrationPolicy
  busy: boolean
  error: string | null
  onBusyChange: (busy: boolean) => void
  onErrorChange: (error: string | null) => void
}

/// 注册页签：独立持有邮箱验证码倒计时与表单字段，1s 倒计时不触发外层登录页重渲染。
export function RegisterTabForm({
  policy,
  busy,
  error,
  onBusyChange,
  onErrorChange,
}: RegisterTabFormProps) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const [regForm, setRegForm] = useState({ email: '', username: '', password: '', code: '' })
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [resendAt, setResendAt] = useState<Record<string, number>>({})
  const [sending, setSending] = useState<Set<string>>(() => new Set())
  const [now, setNow] = useState(Date.now)
  const [affInput, setAffInput] = useState('')
  const affFromUrl = new URLSearchParams(window.location.search).get('aff')
  const affCode = affFromUrl ?? (affInput.trim() || null)

  const address = regForm.email.trim().toLowerCase()
  const currentAddress = useRef(address)
  const deadline = address.includes('@') ? resendAt[address] ?? 0 : 0
  const codeCooldown = Math.max(0, Math.ceil((deadline - now) / 1000))
  const codeSending = sending.has(address)

  useEffect(() => {
    currentAddress.current = address
  }, [address])

  useEffect(() => {
    if (!codeCooldown) return
    const timer = window.setTimeout(() => setNow(Date.now()), 1000)
    return () => window.clearTimeout(timer)
  }, [codeCooldown, deadline, now])

  const clearFieldError = (name: string) =>
    setFieldErrors((prev) => (name in prev ? Object.fromEntries(Object.entries(prev).filter(([k]) => k !== name)) : prev))

  const focusErrors = (errors: Record<string, string>) => {
    setFieldErrors(errors)
    focusFirstField(errors)
  }

  const domains = policy.allowed_domains
  const emailVerification = policy.email_verification
  const giftMicro =
    policy.new_user_credit_micro +
    (affCode ? policy.invitee_credit_micro : 0)

  const sendEmailCode = async () => {
    const email = regForm.email.trim()
    if (!email.includes('@')) {
      focusErrors({ 'reg-email': t('auth:emailRequired') })
      return
    }
    if (codeCooldown > 0 || codeSending || !emailVerification) return
    clearFieldError('reg-email')
    clearFieldError('reg-code')
    setSending((prev) => new Set(prev).add(address))
    onErrorChange(null)
    try {
      await apiFetch('/auth/email-code', {
        method: 'POST',
        body: { email, lang: i18n.language },
      })
      const sent = Date.now()
      setResendAt((prev) => ({ ...prev, [address]: sent + 60_000 }))
      setNow(sent)
    } catch (err) {
      if (currentAddress.current === address) {
        setFieldErrors((prev) => ({ ...prev, 'reg-email': describeAuthError(err) }))
      }
    } finally {
      setSending((prev) => {
        const next = new Set(prev)
        next.delete(address)
        return next
      })
    }
  }

  const submitRegister = async () => {
    if (busy || codeSending) return
    const nextErrors: Record<string, string> = {}
    if (!regForm.email.trim() || !regForm.email.includes('@')) nextErrors['reg-email'] = t('auth:emailRequired')
    if (emailVerification && regForm.code.trim().length === 0) nextErrors['reg-code'] = t('auth:emailCodeRequired')
    if (!regForm.username.trim()) nextErrors['reg-username'] = t('auth:usernameRequired')
    if (regForm.password.length < 8) nextErrors['reg-password'] = t('auth:passwordTooShort')
    if (policy.mode === 'invite_only' && !affCode) nextErrors['reg-aff'] = t('auth:inviteCodeRequired')
    if (Object.keys(nextErrors).length > 0) {
      focusErrors(nextErrors)
      return
    }
    setFieldErrors({})
    onBusyChange(true)
    onErrorChange(null)
    try {
      await apiFetch('/auth/register', {
        method: 'POST',
        body: {
          email: regForm.email.trim(),
          username: regForm.username.trim(),
          password: regForm.password,
          aff_code: affCode ?? undefined,
          email_code: emailVerification ? regForm.code.trim() : undefined,
        },
      })
      // 注册即登录：建会话 → 兑换绑定该会话的登录 key 进门户（key 单轨；会话结束 key 随之失效）
      await apiFetch('/auth/login', {
        method: 'POST',
        body: { email: regForm.email.trim(), password: regForm.password },
      })
      await enterPortal(navigate, 'web')
    } catch (err) {
      if (currentAddress.current !== address) return
      if (err instanceof ApiError && err.code === 'bad_request' && (err.param === 'email_code_invalid' || err.param === 'email_code')) {
        setRegForm((prev) => ({ ...prev, code: '' }))
        focusErrors({ 'reg-code': describeAuthError(err) })
      } else if (err instanceof ApiError && (err.code === 'email_domain_rejected' || err.code === 'email_taken')) {
        focusErrors({ 'reg-email': describeAuthError(err) })
      } else {
        onErrorChange(describeAuthError(err))
      }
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
        void submitRegister()
      }}
    >
      <Field
        label={t('auth:email')}
        htmlFor="reg-email"
        error={fieldErrors['reg-email']}
        hint={domains.length ? t('auth:allowedDomains', { domains: domains.join(', ') }) : undefined}
      >
        <Input
          id="reg-email"
          type="email"
          autoComplete="email"
          value={regForm.email}
          readOnly={busy}
          onChange={(e) => {
            const email = e.target.value
            const normalized = email.trim().toLowerCase()
            clearFieldError('reg-email')
            if (normalized !== address) {
              currentAddress.current = normalized
              clearFieldError('reg-code')
              setNow(Date.now())
            }
            setRegForm((prev) => ({ ...prev, email, code: normalized === address ? prev.code : '' }))
          }}
        />
      </Field>
      {emailVerification && (
        <Field
          label={t('auth:emailCode')}
          htmlFor="reg-code"
          hint={t('auth:emailCodeHint')}
          error={fieldErrors['reg-code']}
          trailing={
            <Button
              type="button"
              variant="outline"
              className="w-32 shrink-0 px-1.5 text-xs tabular-nums max-[360px]:w-28"
              loading={codeSending}
              disabled={codeCooldown > 0 || busy}
              onClick={() => void sendEmailCode()}
            >
              {codeCooldown > 0 ? t('auth:resendIn', { seconds: codeCooldown }) : t('auth:sendCode')}
            </Button>
          }
        >
          <Input
            id="reg-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            readOnly={busy}
            className="min-w-0 flex-1 px-2 font-mono tracking-[0.2em] max-[360px]:tracking-[0.08em]"
            value={regForm.code}
            onChange={(e) => {
              clearFieldError('reg-code')
              setRegForm((f) => ({ ...f, code: e.target.value }))
            }}
          />
        </Field>
      )}
      <Field label={t('auth:username')} htmlFor="reg-username" error={fieldErrors['reg-username']}>
        <Input
          id="reg-username"
          readOnly={busy}
          autoComplete="username"
          aria-invalid={Boolean(fieldErrors['reg-username']) || undefined}
          value={regForm.username}
          onChange={(e) => {
            clearFieldError('reg-username')
            setRegForm((f) => ({ ...f, username: e.target.value }))
          }}
        />
      </Field>
      <Field label={t('auth:passwordMin')} htmlFor="reg-password" error={fieldErrors['reg-password']}>
        <PasswordInput
          id="reg-password"
          readOnly={busy}
          autoComplete="new-password"
          aria-invalid={Boolean(fieldErrors['reg-password']) || undefined}
          value={regForm.password}
          onChange={(e) => {
            clearFieldError('reg-password')
            setRegForm((f) => ({ ...f, password: e.target.value }))
          }}
        />
      </Field>
      {policy.mode === 'invite_only' && !affFromUrl && (
        <Field label={t('auth:inviteCode')} htmlFor="reg-aff" hint={t('auth:inviteRequiredHint')} error={fieldErrors['reg-aff']}>
          <Input
            id="reg-aff"
            readOnly={busy}
            autoComplete="off"
            aria-invalid={Boolean(fieldErrors['reg-aff']) || undefined}
            value={affInput}
            onChange={(e) => {
              clearFieldError('reg-aff')
              setAffInput(e.target.value)
            }}
          />
        </Field>
      )}
      {(affFromUrl || giftMicro > 0) && (
        <Alert tone="success">
          {[
            affFromUrl ? t('auth:affApplied', { code: affFromUrl }) : null,
            giftMicro > 0 ? t('auth:registerGift', { amount: formatMoney(giftMicro, i18n.language) }) : null,
          ].filter(Boolean).join(' · ')}
        </Alert>
      )}
      {error && <Alert tone="destructive">{error}</Alert>}
      <Button type="submit" size="lg" disabled={codeSending} loading={busy}>
        {t('auth:tabRegister')}
      </Button>
    </form>
  )
}
