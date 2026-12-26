import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import i18n from 'i18next'
import { useEffect, useRef, useState } from 'react'
import { ApiError, apiFetch, setKey } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'

export type LoginTab = 'password' | 'key' | 'register'

export interface RegistrationPolicy {
  mode: 'open' | 'invite_only' | 'closed'
  new_user_credit_micro: number
  invitee_credit_micro: number
  allowed_domains: string[]
  email_verification: boolean
  money_decimal_places?: number
}

/// 网页会话已建（密码登录、注册即登录、OAuth 回调）：兑换绑定该会话的登录 key 存起来，进门户。
/// 登录 key 随会话失效（退出 / 被踢 / 改密码），所以每次建会话都要重新兑换；`replace` 让这一跳不留历史。
export async function enterPortal(
  navigate: ReturnType<typeof useNavigate>,
  name: 'web' | 'oauth',
  replace = false,
): Promise<void> {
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
export function providerName(slug: string): string {
  const known: Record<string, string> = {
    github: 'GitHub',
    google: 'Google',
    oidc: 'OIDC',
    gitlab: 'GitLab',
    microsoft: 'Microsoft',
    discord: 'Discord',
    linuxdo: 'Linux DO',
  }
  return known[slug.toLowerCase()] ?? slug.charAt(0).toUpperCase() + slug.slice(1)
}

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

export function focusFirstField(errors: Record<string, string>) {
  const firstId = Object.keys(errors)[0]
  if (firstId) document.getElementById(firstId)?.focus()
}
