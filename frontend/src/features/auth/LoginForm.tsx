import { Link, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { KeyRound, Mail, UserPlus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import i18n from 'i18next'
import { useTranslation } from 'react-i18next'
import { ApiError, apiFetch, setKey } from '@/lib/api'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { Segmented } from '@/components/ui/segmented'
import { AuthLayout } from '@/features/auth/AuthLayout'
import { describeError } from '@/lib/i18n'
import { formatMoney, setMoneyDecimalPlaces } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

/// 网页会话已建（密码登录、注册即登录、OAuth 回调）：兑换绑定该会话的登录 key 存起来，进门户。
/// 登录 key 随会话失效（退出 / 被踢 / 改密码），所以每次建会话都要重新兑换；`replace` 让这一跳不留历史。
async function enterPortal(navigate: ReturnType<typeof useNavigate>, name: 'web' | 'oauth', replace = false): Promise<void> {
  const { api_key } = await apiFetch<{ api_key: string }>('/auth/session-key', { method: 'POST', body: { name } })
  setKey(api_key, 'account')
  await navigate({ to: '/portal', replace })
}

/// OAuth 回调着陆（?oauth=done）：会话已建，兑 key 进门户。
export function useOauthLanding(onError: (msg: string) => void) {
  const navigate = useNavigate()
  // 只在着陆那一次读，随后把 ?oauth=done 从地址栏抹掉：这个标记不是一次性的话，刷新或后退回这一条
  // 历史会再兑一遍，每次都多发一把新的会话 key
  const [landed] = useState(() => new URLSearchParams(window.location.search).get('oauth') === 'done')
  useEffect(() => {
    if (!landed) return
    const url = new URL(window.location.href)
    url.searchParams.delete('oauth')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  }, [landed])
  // setKey 会清空整个查询缓存（含这条正在跑的查询），观察者随后重建它：靠 enabled 挡住，别再兑第二次
  const started = useRef(false)
  const exchange = useQuery({
    queryKey: qk.oauthExchange,
    queryFn: async () => {
      started.current = true
      // replace：着陆这一条历史被换成门户，后退不会再回到 ?oauth=done
      await enterPortal(navigate, 'oauth', true)
      return true
    },
    enabled: landed && !started.current,
    retry: 0,
  })
  const failed = exchange.isError && landed
  const failure = failed ? describeError(exchange.error) : null
  useEffect(() => {
    if (failure !== null) onError(failure)
  }, [failure, onError])
  return landed && exchange.isPending
}

/// OAuth 提供方展示名：后端给的是小写 slug，按钮上写品牌原名。
function providerName(slug: string): string {
  const known: Record<string, string> = { github: 'GitHub', google: 'Google', oidc: 'OIDC', gitlab: 'GitLab', microsoft: 'Microsoft', discord: 'Discord', linuxdo: 'Linux DO' }
  return known[slug.toLowerCase()] ?? slug.charAt(0).toUpperCase() + slug.slice(1)
}

export type LoginTab = 'password' | 'key' | 'register'

/// 注册 / 找回密码这几条路的 400 带的是 param 而不是独立 error_code
/// （`bad_request` + `email_code_invalid`），通用 describeError 只会给出"参数有误(email_code_invalid)"；
/// 这里把用户能自己纠正的几个 param 翻成人话，其余照旧。
export function describeAuthError(err: unknown): string {
  if (err instanceof ApiError && err.code === 'bad_request') {
    switch (err.param) {
      case 'email_code':
        return i18n.t('auth:emailCodeRequired')
      case 'email_code_invalid':
        return i18n.t('auth:emailCodeInvalid')
      case 'reset_token_invalid':
        return i18n.t('auth:resetTokenInvalid')
      case 'email_verification_disabled':
        return i18n.t('auth:emailVerificationOff')
      default:
        break
    }
  }
  return describeError(err)
}

/// 登录 / 注册 / API Key 三种入口共用一张卡。
///
/// 三种方式用分段选择器切换（此前是三个实心按钮，看起来像三个动作而不是三个选项）；
/// 每种方式是一个真正的 `<form>`：回车提交、浏览器自动填充与密码管理器都能正常工作。
export function LoginForm() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const [tab, setTab] = useState<LoginTab>('password')
  const [key, setKeyInput] = useState('')
  const [form, setForm] = useState({ email: '', password: '', totp: '' })
  const [regForm, setRegForm] = useState({ email: '', username: '', password: '', code: '' })
  const [totpNeeded, setTotpNeeded] = useState(false)
  const [totpPrompt, setTotpPrompt] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const clearFieldError = (name: string) =>
    setFieldErrors((prev) => (name in prev ? Object.fromEntries(Object.entries(prev).filter(([k]) => k !== name)) : prev))
  const focusFirstError = (errors: Record<string, string>) => {
    setFieldErrors(errors)
    const firstId = Object.keys(errors)[0]
    if (firstId) document.getElementById(firstId)?.focus()
  }
  const address = regForm.email.trim().toLowerCase()
  const [resendAt, setResendAt] = useState<Record<string, number>>({})
  const [sending, setSending] = useState<Set<string>>(() => new Set())
  const [now, setNow] = useState(Date.now)
  const currentAddress = useRef(address)
  const deadline = address.includes('@') ? resendAt[address] ?? 0 : 0
  const codeCooldown = Math.max(0, Math.ceil((deadline - now) / 1000))
  const codeSending = sending.has(address)
  useEffect(() => {
    if (!codeCooldown) return
    const timer = window.setTimeout(() => setNow(Date.now()), 1000)
    return () => window.clearTimeout(timer)
  }, [codeCooldown, deadline, now])
  // 邀请链接落地（/?aff=code）：注册请求隐式携带；邀请制下没带链接的人可手填
  const affFromUrl = new URLSearchParams(window.location.search).get('aff')
  const [affInput, setAffInput] = useState('')
  const affCode = affFromUrl ?? (affInput.trim() || null)

  // 注册策略（§11.16）：关闭时不摆一个必然失败的表单；邀请制把邀请码变必填；有赠送写出来
  const regPolicy = useQuery({
    queryKey: qk.registrationPolicy,
    queryFn: async () => {
      const data = await apiFetch<{
        mode: 'open' | 'invite_only' | 'closed'
        new_user_credit_micro: number
        invitee_credit_micro: number
        allowed_domains: string[]
        email_verification: boolean
        money_decimal_places?: number
      }>('/api/registration')
      if (typeof data.money_decimal_places === 'number') {
        setMoneyDecimalPlaces(data.money_decimal_places)
      }
      return data
    },
    retry: 0,
    staleTime: 60_000,
  })
  const regMode = regPolicy.isSuccess ? regPolicy.data.mode : undefined
  const canRegister = regMode === 'open' || regMode === 'invite_only'
  const domains = regPolicy.data?.allowed_domains ?? []
  const emailVerification = regPolicy.data?.email_verification ?? false
  const giftMicro =
    (regPolicy.data?.new_user_credit_micro ?? 0) +
    (affCode ? (regPolicy.data?.invitee_credit_micro ?? 0) : 0)

  const oauthPending = useOauthLanding(setError)
  const providers = useQuery({
    queryKey: qk.oauthProviders,
    queryFn: () => apiFetch<{ providers: string[] }>('/auth/oauth-providers'),
    retry: 0,
  })

  const switchTab = (next: LoginTab) => {
    if (busy) return
    currentAddress.current = next === 'register' ? address : ''
    setTab(next)
    setError(null)
    setFieldErrors({})
  }

  const submitKey = async () => {
    if (!key.trim()) {
      focusFirstError({ key: t('auth:apiKeyRequired') })
      return
    }
    setFieldErrors({})
    setBusy(true)
    setError(null)
    try {
      await apiFetch('/api/me', { key: key.trim() })
      setKey(key.trim())
      await navigate({ to: '/portal' })
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  const sendEmailCode = async () => {
    const email = regForm.email.trim()
    if (!email.includes('@')) {
      focusFirstError({ 'reg-email': t('auth:emailRequired') })
      return
    }
    if (codeCooldown > 0 || codeSending || !emailVerification) return
    clearFieldError('reg-email')
    clearFieldError('reg-code')
    setSending(prev => new Set(prev).add(address))
    setError(null)
    try {
      await apiFetch('/auth/email-code', {
        method: 'POST',
        body: { email, lang: i18n.language },
      })
      const sent = Date.now()
      setResendAt(prev => ({ ...prev, [address]: sent + 60_000 }))
      setNow(sent)
    } catch (err) {
      if (currentAddress.current === address) {
        setFieldErrors(prev => ({ ...prev, 'reg-email': describeAuthError(err) }))
      }
    } finally {
      setSending(prev => {
        const next = new Set(prev)
        next.delete(address)
        return next
      })
    }
  }

  const submitRegister = async () => {
    if (!canRegister || busy || codeSending) return
    const nextErrors: Record<string, string> = {}
    if (!regForm.email.trim() || !regForm.email.includes('@')) nextErrors['reg-email'] = t('auth:emailRequired')
    if (emailVerification && regForm.code.trim().length === 0) nextErrors['reg-code'] = t('auth:emailCodeRequired')
    if (!regForm.username.trim()) nextErrors['reg-username'] = t('auth:usernameRequired')
    if (regForm.password.length < 8) nextErrors['reg-password'] = t('auth:passwordTooShort')
    if (regMode === 'invite_only' && !affCode) nextErrors['reg-aff'] = t('auth:inviteCodeRequired')
    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(nextErrors)
      return
    }
    setFieldErrors({})
    setBusy(true)
    setError(null)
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
        setRegForm(prev => ({ ...prev, code: '' }))
        focusFirstError({ 'reg-code': describeAuthError(err) })
      } else if (err instanceof ApiError && (err.code === 'email_domain_rejected' || err.code === 'email_taken')) {
        focusFirstError({ 'reg-email': describeAuthError(err) })
      } else setError(describeAuthError(err))
    } finally {
      setBusy(false)
    }
  }

  const submitPassword = async () => {
    const nextErrors: Record<string, string> = {}
    if (!form.email.trim() || !form.email.includes('@')) nextErrors.email = t('auth:emailRequired')
    if (!form.password) nextErrors.password = t('auth:passwordRequired')
    if (totpNeeded && !form.totp.trim()) nextErrors.totp = t('auth:totpCodeRequired')
    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(nextErrors)
      return
    }
    setFieldErrors({})
    setBusy(true)
    setError(null)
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
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  const heading = {
    password: [t('auth:welcomeBack'), t('auth:signInSubtitle')],
    key: [t('auth:welcomeBack'), t('auth:keySubtitle')],
    register: [t('auth:createAccount'), t('auth:registerSubtitle')],
  }[tab]

  const oauth = providers.data?.providers ?? []

  return (
    <AuthLayout
      title={heading[0]}
      subtitle={tab === 'register' && !canRegister ? undefined : heading[1]}
      mobileFooter={
        <Link to="/pricing" className="inline-flex min-h-8 items-center rounded-sm underline-offset-4 hover:text-foreground hover:underline outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
          {t('pricing:title')}
        </Link>
      }
    >
      <div className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-6 shadow-card">
        <Segmented
          className="w-full [&>button]:flex-1 [&>button]:gap-1 [&>button]:px-2 [&>button]:text-xs sm:[&>button]:gap-1.5 sm:[&>button]:px-3 sm:[&>button]:text-sm"
          ariaLabel={t('common:login')}
          value={tab}
          onChange={switchTab}
          options={[
            { value: 'password', label: t('auth:tabPassword'), icon: Mail },
            { value: 'key', label: t('auth:tabKey'), icon: KeyRound },
            ...(canRegister
              ? [{ value: 'register' as const, label: t('auth:tabRegister'), icon: UserPlus }]
              : []),
          ]}
        />

        {tab === 'register' && canRegister && (
          <form
            noValidate
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              void submitRegister()
            }}
          >
            <Field label={t('auth:email')} htmlFor="reg-email" error={fieldErrors['reg-email']}
              hint={domains.length ? t('auth:allowedDomains', { domains: domains.join(', ') }) : undefined}>
              <Input id="reg-email" type="email" autoComplete="email" value={regForm.email} readOnly={busy}
                onChange={(e) => {
                  const email = e.target.value
                  const normalized = email.trim().toLowerCase()
                  clearFieldError('reg-email')
                  if (normalized !== address) {
                    currentAddress.current = normalized
                    clearFieldError('reg-code')
                    setNow(Date.now())
                  }
                  setRegForm(prev => ({ ...prev, email, code: normalized === address ? prev.code : '' }))
                }}
              />
            </Field>
            {emailVerification && (
              <Field label={t('auth:emailCode')} htmlFor="reg-code" hint={t('auth:emailCodeHint')} error={fieldErrors['reg-code']}
                trailing={<Button type="button" variant="outline" className="w-32 shrink-0 px-1.5 text-xs tabular-nums max-[360px]:w-28"
                  loading={codeSending} disabled={codeCooldown > 0 || busy} onClick={() => void sendEmailCode()}>
                  {codeCooldown > 0 ? t('auth:resendIn', { seconds: codeCooldown }) : t('auth:sendCode')}
                </Button>}>
                <Input id="reg-code" inputMode="numeric" autoComplete="one-time-code" readOnly={busy}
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
            {regMode === 'invite_only' && !affFromUrl && (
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
        )}

        {tab === 'key' && (
          <form
            noValidate
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              void submitKey()
            }}
          >
            <Field label={t('common:apiKey')} htmlFor="key" error={fieldErrors.key}>
              <PasswordInput
                id="key"
                autoComplete="off"
                aria-invalid={Boolean(fieldErrors.key) || undefined}
                value={key}
                placeholder={t('common:apiKeyPlaceholder')}
                className="font-mono"
                onChange={(e) => {
                  clearFieldError('key')
                  setKeyInput(e.target.value)
                }}
              />
            </Field>
            {error && <Alert tone="destructive">{error}</Alert>}
            <Button type="submit" size="lg" loading={busy}>
              {t('common:login')}
            </Button>
          </form>
        )}

        {tab === 'password' && (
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
                  setForm((f) => ({ ...f, email: e.target.value }))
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
                    setError(null)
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
        )}

        {oauth.length > 0 && tab !== 'key' && (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              {t('auth:orContinueWith')}
              <span className="h-px flex-1 bg-border" />
            </div>
            <div className={cn('grid gap-2', oauth.length > 1 && 'sm:grid-cols-2')}>
              {oauth.map((p) => (
                <Button
                  key={p}
                  variant="outline"
                  onClick={() => {
                    window.location.href = `/auth/oauth/${encodeURIComponent(p)}`
                  }}
                >
                  {t('auth:oauthWith', { provider: providerName(p) })}
                </Button>
              ))}
            </div>
          </div>
        )}

        {regPolicy.isPending && <span role="status" className="text-xs text-muted-foreground">{t('auth:registrationLoading')}</span>}
        {regPolicy.isError && <Alert tone="warning" action={<Button type="button" size="sm" variant="outline" onClick={() => void regPolicy.refetch()}>{t('common:retry')}</Button>}>
          {t('auth:registrationFailed')}
        </Alert>}
        {regMode === 'closed' && <p className="text-xs leading-5 text-muted-foreground">{t('auth:registrationClosed')}</p>}
        <div data-slot="auth-help" className="flex items-center justify-between gap-4 text-xs text-muted-foreground">
          {(canRegister || tab === 'register') && (
            <button
              type="button"
              className="min-h-8 min-w-0 rounded-sm text-left leading-5 underline-offset-4 hover:text-foreground hover:underline outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
              onClick={() => switchTab(tab === 'register' ? 'password' : 'register')}
            >
              {t(tab === 'register' ? 'auth:switchToLogin' : 'auth:switchToRegister')}
            </button>
          )}
          {tab === 'password' && (
            <Link
              to="/forgot-password"
              search={{ email: form.email.trim() || undefined }}
              className="ml-auto inline-flex min-h-8 shrink-0 items-center rounded-sm leading-5 underline-offset-4 hover:text-foreground hover:underline outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
            >
              {t('auth:forgotPassword')}
            </Link>
          )}
        </div>
      </div>
    </AuthLayout>
  )
}
