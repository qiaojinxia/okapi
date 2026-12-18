import { useEffect, useSyncExternalStore } from 'react'
import { getLoginMode, USAGE_SCOPE_STORAGE } from '@/lib/api'
import { readLocal, rememberLocal } from '@/lib/storage'
import { useMe } from './use-auth'

/// 用量口径：按当前密钥（key）还是整个账号（user）。
export type Scope = 'key' | 'user'

const event = 'okapi:usage-scope'
function subscribe(callback: () => void) {
  window.addEventListener(event, callback)
  window.addEventListener('storage', callback)
  return () => {
    window.removeEventListener(event, callback)
    window.removeEventListener('storage', callback)
  }
}
function snapshot(): Scope | null {
  const value = readLocal(USAGE_SCOPE_STORAGE)
  return value === 'key' || value === 'user' ? value : null
}
function setScope(value: Scope) {
  rememberLocal(USAGE_SCOPE_STORAGE, value)
  window.dispatchEvent(new Event(event))
}

// 仅决定展示范围，不参与鉴权。旧登录记录通过同一账户的有效 web 会话兼容。
export function useUsageScope(requested?: Scope, temporary = false) {
  const me = useMe()
  const mode = getLoginMode()
  const accountLogin = mode === 'account' || (mode === null && me.data?.has_web_session === true)
  const saved = useSyncExternalStore(subscribe, snapshot)
  const forceKey = temporary && !!me.data && me.data.key_id > 0 && (me.data.key_limits?.restricted === true
    || (me.data.wallet_user_id ?? me.data.user_id) !== me.data.user_id)
  const scope: Scope = forceKey ? 'key' : accountLogin ? 'user' : requested ?? saved ?? 'key'
  useEffect(() => { if (requested && !accountLogin && !temporary) setScope(requested) }, [requested, accountLogin, temporary])
  const keyLabel = me.data?.key_name
    ? `${me.data.key_name} · ${me.data.key_prefix ?? `#${me.data.key_id}`}`
    : me.data ? `#${me.data.key_id}` : '—'
  return {
    scope, setScope, accountLogin: accountLogin && !forceKey, forceKey, keyLabel, preferredScope: accountLogin ? 'user' : saved,
    ready: temporary ? me.isSuccess : mode !== null || !me.isPending,
    lookupError: temporary && me.isError ? me.error : null,
    retryLookup: me.refetch,
  }
}
