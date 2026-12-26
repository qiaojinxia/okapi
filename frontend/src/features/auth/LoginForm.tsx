import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { KeyRound, Mail, UserPlus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/segmented'
import { AuthLayout } from '@/features/auth/AuthLayout'
import { apiFetch } from '@/lib/api'
import { setMoneyDecimalPlaces } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import {
  type LoginTab,
  type RegistrationPolicy,
  describeAuthError,
  providerName,
  useOauthLanding,
} from './auth-session'
import { KeyTabForm } from './KeyTabForm'
import { PasswordTabForm } from './PasswordTabForm'
import { RegisterTabForm } from './RegisterTabForm'

export { describeAuthError, useOauthLanding }
export type { LoginTab }

/// 登录 / 注册 / API Key 三种入口共用一张卡。
///
/// 三种方式用分段选择器切换（此前是三个实心按钮，看起来像三个动作而不是三个选项）；
/// 每种方式是一个真正的 `<form>`：回车提交、浏览器自动填充与密码管理器都能正常工作。
export function LoginForm() {
  const { t } = useTranslation()
  const [tab, setTab] = useState<LoginTab>('password')
  const [passwordEmail, setPasswordEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // 注册策略（§11.16）：关闭时不摆一个必然失败的表单；邀请制把邀请码变必填；有赠送写出来
  const regPolicy = useQuery({
    queryKey: qk.registrationPolicy,
    queryFn: async () => {
      const data = await apiFetch<RegistrationPolicy>('/api/registration')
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

  const oauthPending = useOauthLanding(setError)
  const providers = useQuery({
    queryKey: qk.oauthProviders,
    queryFn: () => apiFetch<{ providers: string[] }>('/auth/oauth-providers'),
    retry: 0,
  })

  const switchTab = (next: LoginTab) => {
    if (busy) return
    setTab(next)
    setError(null)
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

        {tab === 'register' && canRegister && regPolicy.data && (
          <RegisterTabForm
            policy={regPolicy.data}
            busy={busy}
            error={error}
            onBusyChange={setBusy}
            onErrorChange={setError}
          />
        )}

        {tab === 'key' && (
          <KeyTabForm
            busy={busy}
            error={error}
            onBusyChange={setBusy}
            onErrorChange={setError}
          />
        )}

        {tab === 'password' && (
          <PasswordTabForm
            busy={busy}
            oauthPending={oauthPending}
            error={error}
            onBusyChange={setBusy}
            onErrorChange={setError}
            onEmailChange={setPasswordEmail}
          />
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
        {regPolicy.isError && (
          <Alert tone="warning" action={<Button type="button" size="sm" variant="outline" onClick={() => void regPolicy.refetch()}>{t('common:retry')}</Button>}>
            {t('auth:registrationFailed')}
          </Alert>
        )}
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
              search={{ email: passwordEmail.trim() || undefined }}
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
