import { useMutation } from '@tanstack/react-query'
import { Check, KeyRound, ShieldAlert, ShieldCheck, Smartphone } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { CopyButton } from '@/components/ui/copy-button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/ui/page'
import { PasswordInput } from '@/components/ui/password-input'
import { ActiveSessionsCard } from './ActiveSessionsCard'
import { PasswordCard } from './PasswordCard'
import { RecentLoginsCard } from './RecentLoginsCard'
import { toast } from '@/components/ui/toast'
import { ApiError, apiFetch } from '@/lib/api'
import { ERROR_CODES, SESSION_AUTH_CODES } from '@/lib/contracts.gen'
import { describeError } from '@/lib/i18n'
import { cn } from '@/lib/utils'

interface EnrollResp {
  otpauth_url: string
  /// 服务端密文回执：密钥仍在服务端（信封加密），客户端只是转交回去 confirm。
  pending: string
}

/// 两步验证自助绑定。
///
/// 与 Team 层同一约束：TOTP 端点走 web session 鉴权，用 API Key 方式登录的浏览器
/// 没有 session cookie 会 401 —— 故此处把 401 降级为"请改用邮箱密码登录"提示，
/// 而不是显示一个点了没反应的按钮。
///
/// otpauth 链接以文本 + 复制按钮呈现供手动录入，不渲染二维码：二维码需引入前端库，
/// 而 §1 选型已冻结，为一个绑定流程加依赖不划算。
export function SecurityPage() {
  const { t } = useTranslation()
  const [enrolled, setEnrolled] = useState<EnrollResp | null>(null)
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [disableCode, setDisableCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [needSession, setNeedSession] = useState(false)

  const fail = (err: unknown) => {
    if (
      err instanceof ApiError &&
      err.status === 401 &&
      (SESSION_AUTH_CODES.has(err.code) || err.code === ERROR_CODES.INVALID_API_KEY)
    ) {
      setNeedSession(true)
      return
    }
    setError(describeError(err))
  }

  const enroll = useMutation({
    mutationFn: () => apiFetch<EnrollResp>('/auth/totp/enroll', { method: 'POST', body: { password } }),
    onSuccess: (r) => {
      setEnrolled(r)
      setError(null)
    },
    onError: fail,
  })

  const confirm = useMutation({
    mutationFn: () =>
      apiFetch<{ enabled: boolean }>('/auth/totp/confirm', {
        method: 'POST',
        body: { pending: enrolled?.pending, code: code.trim() },
      }),
    onSuccess: () => {
      toast.success(t('security:enabled'))
      setDone(true)
      setEnrolled(null)
      setCode('')
      setError(null)
    },
    onError: fail,
  })

  const disable = useMutation({
    mutationFn: () => apiFetch<{ enabled: boolean }>('/auth/totp/disable', { method: 'POST', body: { password, code: disableCode.trim() } }),
    onSuccess: () => {
      toast.success(t('security:disabled'))
      setDone(false); setEnrolled(null); setCode(''); setDisableCode(''); setPassword(''); setError(null)
    },
    onError: fail,
  })

  const step = done ? 3 : enrolled ? 2 : 1

  return (
    <div className="flex min-w-0 flex-col gap-3 sm:gap-4">
      <PageHeader compact title={t('security:nav')} description={t('security:desc')} />

      <div
        data-slot="security-grid"
        className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] xl:grid-cols-2"
      >
        <div className="flex min-w-0 flex-col gap-5">
        <PasswordCard />
        <Card
          data-slot="security-totp"
          role="region"
          aria-label={t('security:title')}
          tabIndex={0}
          className="min-w-0 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
        >
          <CardHeader className="border-b border-border/60 pb-4">
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-primary" />
              {t('security:title')}
            </CardTitle>
            <CardDescription className="leading-5">{t('security:hint')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-5 pt-5">
            <form className="max-w-md" onSubmit={(event) => event.preventDefault()}>
              <Field label={t('auth:password')} htmlFor="totp-password">
                <PasswordInput
                  id="totp-password"
                  name="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
            </form>

            {needSession ? (
              <Alert tone="warning">{t('security:sessionRequired')}</Alert>
            ) : done ? (
              <Alert tone="success" title={t('security:enabled')}>
                {t('security:enabledHint')}
              </Alert>
            ) : (
              <div className="flex flex-col">
                <Step
                  n={1}
                  active={step === 1}
                  done={step > 1}
                  connector
                  title={t('security:step1Title')}
                  hint={t('security:step1Hint')}
                >
                  {step === 1 && (
                    <Button loading={enroll.isPending} disabled={!password} onClick={() => enroll.mutate()}>
                      <Smartphone className="h-4 w-4" />
                      {t('security:start')}
                    </Button>
                  )}
                </Step>
                <Step
                  n={2}
                  active={step === 2}
                  done={false}
                  title={t('security:step2Title')}
                  hint={t('security:otpauthHint')}
                >
                  {enrolled !== null && (
                    <div className="flex w-full flex-col gap-4">
                      <div className="flex items-center gap-2 rounded-lg border border-border/80 bg-muted/35 px-3 py-2.5">
                        <code className="min-w-0 flex-1 font-mono text-xs break-all">
                          {enrolled.otpauth_url}
                        </code>
                        <CopyButton value={enrolled.otpauth_url} label={t('security:copyUrl')} />
                      </div>
                      <form
                        className="flex flex-wrap items-end gap-3"
                        onSubmit={(e) => {
                          e.preventDefault()
                          if (code.trim().length >= 6) confirm.mutate()
                        }}
                      >
                        <Field label={t('auth:totpCode')} htmlFor="code" error={error}>
                          <Input
                            id="code"
                            className="w-40 font-mono text-base tracking-[0.3em]"
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            autoFocus
                            maxLength={8}
                            value={code}
                            onChange={(e) => {
                              setCode(e.target.value)
                              setError(null)
                            }}
                          />
                        </Field>
                        <Button type="submit" loading={confirm.isPending} disabled={code.trim().length < 6}>
                          <KeyRound className="h-4 w-4" />
                          {t('security:confirm')}
                        </Button>
                        <Button variant="ghost" onClick={() => setEnrolled(null)}>
                          {t('common:cancel')}
                        </Button>
                      </form>
                    </div>
                  )}
                </Step>
              </div>
            )}

            {!needSession && (
              <div className="border-t border-border/60 pt-5">
                <form
                  className="flex flex-wrap items-end gap-3 rounded-xl border border-border/70 bg-muted/25 p-4"
                  aria-labelledby="totp-disable-title"
                  onSubmit={(e) => {
                    e.preventDefault()
                    disable.mutate()
                  }}
                >
                  <div className="flex w-full flex-col gap-0.5">
                    <h3 id="totp-disable-title" className="text-sm font-medium text-foreground">{t('security:disableTitle')}</h3>
                    <p className="text-xs leading-5 text-muted-foreground">{t('security:disableHint')}</p>
                  </div>
                  <Field label={t('auth:totpCode')} htmlFor="totp-disable-code">
                    <Input
                      id="totp-disable-code"
                      className="w-40 font-mono text-base tracking-[0.25em]"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={disableCode}
                      onChange={(e) => setDisableCode(e.target.value)}
                    />
                  </Field>
                  <Button
                    variant="outline"
                    type="submit"
                    loading={disable.isPending}
                    disabled={!password || disableCode.trim().length !== 6}
                  >
                    {t('security:disable')}
                  </Button>
                </form>
              </div>
            )}

            {error !== null && enrolled === null && !needSession && (
              <Alert tone="destructive">{error}</Alert>
            )}
          </CardContent>
        </Card>
        </div>

        <div data-slot="security-sidebar" className="flex min-w-0 flex-col gap-4">
          <Card className="border-border/80 bg-muted/30 shadow-none">
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-primary" />
                {t('security:whyTitle')}
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2.5 pt-1 text-[13px] leading-6 text-muted-foreground">
              <p>{t('security:why1')}</p>
              <p>{t('security:why2')}</p>
            </CardContent>
          </Card>
          <ActiveSessionsCard preview />
          <RecentLoginsCard preview />
        </div>
      </div>
    </div>
  )
}

function Step({
  n,
  active,
  done,
  connector = false,
  title,
  hint,
  children,
}: {
  n: number
  active: boolean
  done: boolean
  connector?: boolean
  title: string
  hint: string
  children?: React.ReactNode
}) {
  return (
    <div className={cn('flex gap-3.5', !active && !done && 'opacity-65')}>
      <div className="flex flex-col items-center">
        <span
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums',
            active || done
              ? 'bg-primary text-primary-foreground shadow-xs'
              : 'border border-border bg-muted/60 text-muted-foreground',
          )}
        >
          {done ? <Check aria-hidden className="h-3.5 w-3.5" /> : n}
        </span>
        {connector && <span aria-hidden className="my-1.5 w-px flex-1 bg-border/80" />}
      </div>
      <div className={cn('flex min-w-0 flex-1 flex-col items-start gap-2.5 [&>form]:w-full', connector && 'pb-5')}>
        <div className="flex flex-col gap-0.5 pt-0.5">
          <span className="text-sm font-medium text-foreground">{title}</span>
          <span className="text-xs leading-5 text-muted-foreground">{hint}</span>
        </div>
        {children}
      </div>
    </div>
  )
}
