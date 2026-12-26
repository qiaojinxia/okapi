import { useMutation } from '@tanstack/react-query'
import { ExternalLink, KeyRound, LogIn } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input, Label } from '@/components/ui/input'
import { Segmented } from '@/components/ui/segmented'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { isHttpUrl } from '@/features/topup/payment'
import { describeError } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useAccountCapabilities } from './account-controls/api'
import { SESSION_KEY_PROBLEM_KEY, sessionKeyProblem } from './drawer/oauth-import'
import type { SessionKeyProblem } from './drawer/oauth-import'
import type { SessionAuthMode } from './drawer/use-channel-form'
import type { PoolMember } from '@/features/pools/types'

interface StartResp {
  authorize_url: string
  state: string
  redirect_uri: string
}

interface ExchangeResp {
  channel_id: number
  channel_key_id: number
  expires_at: number
  account_id: string | null
}

interface CreationOptions {
  api_base: string
  priority: number
  /// 省略 = 后端缺省（all 范围进 default 池，own 范围建成孤儿）
  pools?: PoolMember[]
  cost_milli?: number
  /// 出口绑定（§11.41）：换码就从这个出口出去，固定分配组当场选定代理。
  egress?: import('@/features/proxies/types').EgressBinding
}
interface OAuthLoginProps {
  creationOptions?: CreationOptions
  settings?: import('./types').ChannelSettings
  valid?: boolean
  maxConcurrency?: number
  provider: string
  /// One credential per channel; editing binds reauthorization to the existing key.
  name: string
  models: string[]
  channelId?: number
  channelKeyId?: number
  onDone: (resp: ExchangeResp) => void
}

/// 订阅 OAuth 登录（IMPLEMENTATION §11.38）的状态：两步——开授权页、贴回 code。
/// 不监听本地回调：网关多半在服务器上、浏览器在站长电脑上，贴回 code 对所有形态都成立。
///
/// 状态与界面分开：新建渠道的引导把「换取凭证并创建」放在抽屉底部的主按钮上（最后一步），
/// 编辑时的重新授权则是卡片里自己的按钮，两处共用这一份状态。
export function useOAuthLogin({ provider, name, models, channelId, channelKeyId, onDone, settings, valid = true, maxConcurrency, creationOptions }: OAuthLoginProps) {
  const { t } = useTranslation()
  const account = useAccountCapabilities(provider)
  const authorization = account.capabilities?.authorization
  const [started, setStarted] = useState<StartResp | null>(null)
  const [code, setCode] = useState('')
  // 换了协议（引导里退回第一步改选）：之前开的授权页属于另一家，state 与 code 都作废
  useEffect(() => {
    setStarted(null)
    setCode('')
  }, [provider])

  const start = useMutation({
    mutationFn: () =>
      apiFetch<StartResp>('/admin/channels/oauth/start', { method: 'POST', body: {
        provider,
        ...(channelKeyId === undefined ? {} : { channel_id: channelId, channel_key_id: channelKeyId }),
      } }),
    onSuccess: (r) => {
      setStarted(r)
      if (isHttpUrl(r.authorize_url)) {
        window.open(r.authorize_url, '_blank', 'noopener,noreferrer')
      }
    },
  })

  const exchange = useMutation({
    mutationFn: () =>
      apiFetch<ExchangeResp>('/admin/channels/oauth/exchange', {
        method: 'POST',
        body: {
          state: started?.state,
          code: code.trim(),
          ...(channelId === undefined ? { name: name.trim(), models } : { channel_id: channelId }),
          ...(channelKeyId === undefined ? {} : { channel_key_id: channelKeyId }),
          ...(channelId === undefined ? creationOptions : {}),
          ...(channelId === undefined && settings ? { settings } : {}),
          ...(channelId === undefined && maxConcurrency !== undefined ? { max_concurrency: maxConcurrency } : {}),
        },
      }),
    onSuccess: (r) => {
      toast.success(t('admin:oauthLoginDone'))
      setStarted(null)
      setCode('')
      onDone(r)
    },
  })

  const canAuthorize = valid && Boolean(authorization)
  const ready = canAuthorize && (channelId !== undefined ? channelKeyId !== undefined : name.trim() !== '' && models.length > 0)
  return {
    account,
    codeState: authorization?.code_format === 'code_state',
    /// 能不能开授权页：编辑时还得先选定要换的那把 key
    canStart: canAuthorize && (channelId === undefined || channelKeyId !== undefined),
    ready,
    started,
    code,
    setCode,
    start,
    exchange,
    canExchange: started !== null && code.trim() !== '' && ready && !exchange.isPending,
  }
}

export type OAuthLogin = ReturnType<typeof useOAuthLogin>

function StepRow({ index, title, muted = false, children }: { index: number; title: React.ReactNode; muted?: boolean; children: React.ReactNode }) {
  return (
    <li className="flex min-w-0 gap-3">
      <span
        aria-hidden
        className={cn(
          'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-medium tabular-nums',
          muted ? 'border border-border text-muted-foreground' : 'bg-primary-soft text-primary-ink',
        )}
      >
        {index}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className={cn('text-sm font-medium', muted && 'text-muted-foreground')}>{title}</div>
        {children}
      </div>
    </li>
  )
}

/// 登录的两步：① 开授权页登录 ② 把 code 贴回来。第二步在开过授权页之前是灰的——
/// 整个流程一眼看得到，但顺序不会走错。
export function OAuthLoginSteps({ login, codeId, action }: { login: OAuthLogin; codeId: string; action?: React.ReactNode }) {
  const { t } = useTranslation()
  const { account, started, code, setCode, start, codeState } = login
  return (
    <div data-slot="oauth-login" className="flex min-w-0 flex-col gap-4">
      {account.isError && <div className="flex items-center gap-2"><p role="alert" className="text-xs text-destructive-ink">{describeError(account.error)}</p><Button size="sm" variant="outline" onClick={() => void account.refetch()}>{t('common:retry')}</Button></div>}
      <ol className="flex min-w-0 flex-col gap-5">
        <StepRow index={1} title={t('admin:oauthStepOpen')}>
          <p className="text-xs leading-5 text-muted-foreground">{t('admin:oauthAuthorizationHint')}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button type="button" variant={started ? 'outline' : 'default'} loading={start.isPending} disabled={!login.canStart} onClick={() => start.mutate()}>
              <LogIn className="h-4 w-4" />
              {started ? t('admin:oauthReopen') : t('admin:oauthStart')}
            </Button>
            {started && isHttpUrl(started.authorize_url) && (
              <a href={started.authorize_url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 rounded-sm text-xs text-primary-ink outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70">
                <ExternalLink className="h-3.5 w-3.5" />
                {t('admin:oauthOpenLink')}
              </a>
            )}
          </div>
        </StepRow>
        <StepRow index={2} muted={!started} title={<Label htmlFor={codeId} className={cn('text-sm', !started && 'text-muted-foreground')}>{t('admin:oauthPasteCode')}</Label>}>
          <Input
            id={codeId}
            className="font-mono text-base md:text-xs"
            value={code}
            disabled={!started}
            placeholder={started ? (codeState ? 'code#state' : `${started.redirect_uri}?code=…`) : t('admin:oauthPasteAfterOpen')}
            onChange={(e) => setCode(e.target.value)}
          />
          {started && (
            <p className="text-xs leading-5 text-muted-foreground">
              {t(codeState ? 'admin:oauthPasteCodeState' : 'admin:oauthPasteCallback', { uri: started.redirect_uri })}
            </p>
          )}
          {action}
        </StepRow>
      </ol>
      <p className="rounded-lg border border-warning-subtle-border bg-warning-subtle px-3 py-2 text-xs leading-5 text-warning-ink">{t('admin:oauthExperimental')}</p>
    </div>
  )
}

/// 编辑渠道时的重新授权：同样两步，换码按钮就在卡片里（它只更新这一把 key，不是整张表单的保存）。
export function OAuthLoginCard(props: OAuthLoginProps) {
  const { t } = useTranslation()
  const login = useOAuthLogin(props)
  const uniqueId = useId()
  const codeId = props.channelKeyId === undefined ? 'oauth-code' : uniqueId
  return (
    <OAuthLoginSteps
      login={login}
      codeId={codeId}
      action={login.started && (
        <Button type="button" className="self-start" disabled={!login.canExchange} loading={login.exchange.isPending} onClick={() => login.exchange.mutate()}>
          {t('admin:oauthReauthorizeSave')}
        </Button>
      )}
    />
  )
}

/// 签发模式选择：默认标准 OAuth（带 refresh_token、支持后台续期与主动额度探测），可选 Setup Token（1 年长效纯推理）。
export function SessionAuthModeField({
  mode,
  onChange,
  supportsSetupToken,
  idPrefix,
}: {
  mode: SessionAuthMode
  onChange: (next: SessionAuthMode) => void
  supportsSetupToken: boolean
  idPrefix?: string
}) {
  const { t } = useTranslation()
  if (!supportsSetupToken) return null
  return (
    <div className="flex flex-col gap-1.5" data-slot="oauth-cookie-mode">
      <span className="text-xs font-medium text-foreground" id={idPrefix ? `${idPrefix}-mode-label` : undefined}>
        {t('admin:oauthCookieModeLabel')}
      </span>
      <Segmented<SessionAuthMode>
        size="sm"
        ariaLabel={t('admin:oauthCookieModeLabel')}
        value={mode}
        onChange={onChange}
        options={[
          { value: 'oauth', label: t('admin:oauthCookieModeOauth') },
          { value: 'setup_token', label: t('admin:oauthCookieModeSetupToken') },
        ]}
      />
      <p className="text-xs leading-5 text-muted-foreground">
        {t(mode === 'setup_token' ? 'admin:oauthCookieModeSetupTokenHint' : 'admin:oauthCookieModeOauthHint')}
      </p>
    </div>
  )
}

/// 受控的 SessionKey 输入与签发模式选择：新建渠道与编辑重授权共用同一份字段渲染。
export function SessionKeyFields({
  inputId,
  sessionKey,
  onSessionKeyChange,
  problem,
  mode,
  onModeChange,
  supportsSetupToken,
  prefix,
}: {
  inputId: string
  sessionKey: string
  onSessionKeyChange: (next: string) => void
  problem: SessionKeyProblem | null
  mode: SessionAuthMode
  onModeChange: (next: SessionAuthMode) => void
  supportsSetupToken: boolean
  prefix?: string
}) {
  const { t } = useTranslation()
  const placeholder = prefix === undefined || prefix === 'sk-ant-sid' ? 'sk-ant-sid02-…' : `${prefix}…`
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={inputId}>{t('admin:oauthCookieSessionKeyLabel')}</Label>
        <Input
          id={inputId}
          type="password"
          autoComplete="off"
          className="font-mono text-base md:text-xs"
          value={sessionKey}
          placeholder={placeholder}
          aria-invalid={problem !== null || undefined}
          aria-describedby={problem !== null ? `${inputId}-problem` : undefined}
          onChange={(e) => onSessionKeyChange(e.target.value)}
        />
        {problem !== null && (
          <p id={`${inputId}-problem`} role="alert" className="text-xs text-destructive-ink">
            {t(SESSION_KEY_PROBLEM_KEY[problem])}
          </p>
        )}
      </div>
      <SessionAuthModeField
        mode={mode}
        onChange={onModeChange}
        supportsSetupToken={supportsSetupToken}
        idPrefix={inputId}
      />
      <p className="text-xs leading-5 text-muted-foreground">{t('admin:oauthCookieOnceNote')}</p>
    </>
  )
}

/// 编辑渠道 / 凭证健康块里用 `sessionKey` 重新授权指定 key（一次性换出 OAuth / Setup Token，sessionKey 不落库）。
export function OAuthCookieAuthCard({
  provider,
  channelId,
  channelKeyId,
  initialSessionKey,
  valid = true,
  onDone,
}: {
  provider: string
  channelId: number
  channelKeyId: number | undefined
  initialSessionKey?: string
  valid?: boolean
  onDone: (resp: ExchangeResp) => void
}) {
  const { t } = useTranslation()
  const { capabilities } = useAccountCapabilities(provider)
  const sessionAuth = capabilities?.session_auth
  const supportsSetupToken = Boolean(sessionAuth?.supports_setup_token)
  const [sessionKey, setSessionKey] = useState(initialSessionKey ?? '')
  const [mode, setMode] = useState<SessionAuthMode>('oauth')
  const effectiveMode: SessionAuthMode = supportsSetupToken ? mode : 'oauth'
  const inputId = useId()
  const problem = sessionKeyProblem(sessionKey, sessionAuth?.session_key_prefix)

  const authorize = useMutation({
    meta: { inlineError: true },
    mutationFn: () =>
      apiFetch<ExchangeResp>('/admin/channels/oauth/cookie-auth', {
        method: 'POST',
        body: {
          provider,
          session_key: sessionKey.trim(),
          mode: effectiveMode,
          channel_id: channelId,
          channel_key_id: channelKeyId,
        },
      }),
    onSuccess: (r) => {
      toast.success(t('admin:oauthLoginDone'))
      setSessionKey('')
      onDone(r)
    },
  })

  // 切换协议或目标 Key 时复位输入、模式与上把 Key 的错误提示
  const targetKey = `${provider}:${channelKeyId ?? ''}`
  const prevTarget = useRef(targetKey)
  const resetAuthorize = authorize.reset
  useEffect(() => {
    if (prevTarget.current === targetKey) return
    prevTarget.current = targetKey
    setSessionKey('')
    setMode('oauth')
    resetAuthorize()
  }, [targetKey, resetAuthorize])

  const canSubmit = valid
    && Boolean(sessionAuth)
    && channelKeyId !== undefined
    && sessionKey.trim() !== ''
    && problem === null
    && !authorize.isPending

  return (
    <div data-slot="oauth-cookie-auth" className="flex min-w-0 flex-col gap-3">
      <SessionKeyFields
        inputId={inputId}
        sessionKey={sessionKey}
        onSessionKeyChange={setSessionKey}
        problem={problem}
        mode={effectiveMode}
        onModeChange={setMode}
        supportsSetupToken={supportsSetupToken}
        prefix={sessionAuth?.session_key_prefix}
      />
      {authorize.isError && (
        <p role="alert" className="text-xs text-destructive-ink">
          {describeError(authorize.error)}
        </p>
      )}
      <Button
        type="button"
        className="self-start"
        disabled={!canSubmit}
        loading={authorize.isPending}
        onClick={() => authorize.mutate()}
      >
        <KeyRound className="h-4 w-4" />
        {t('admin:oauthCookieReauthorizeSave')}
      </Button>
    </div>
  )
}
