// API client：Bearer key 鉴权；后端只回 error_code + param（i18n 红线），
// 文案渲染在 errors 命名空间完成。

import { KEY_REVOKED_CODES, SESSION_AUTH_CODES } from '@/lib/contracts.gen'
import { readLocal, rememberLocal } from '@/lib/storage'

const KEY_STORAGE = 'okapi.key'
const LOGIN_STORAGE = 'okapi.login-mode'
export const USAGE_SCOPE_STORAGE = 'okapi.usage-scope'

const authResets = new Set<() => void>()
let authEpoch = 0
export function registerAuthReset(reset: () => void): () => void {
  authResets.add(reset)
  return () => authResets.delete(reset)
}
function resetAuthContext() {
  authEpoch += 1
  for (const reset of authResets) reset()
}
if (typeof window !== 'undefined') window.addEventListener('storage', (event) => {
  if (event.key === KEY_STORAGE) resetAuthContext()
})

const authExpiredHandlers = new Set<() => void>()
/// 存着的登录 key 失效时回调（401 invalid_api_key / key_disabled：在别的设备上被删除、被停用或过期）。
/// 外壳据此清掉本地 key 回登录页，而不是让每个页面各报一遍「API Key 无效」。
export function registerAuthExpired(handler: () => void): () => void {
  authExpiredHandlers.add(handler)
  return () => authExpiredHandlers.delete(handler)
}
let verifyingKey: Promise<unknown> | null = null

export function getLoginMode(): 'account' | 'key' | null {
  const value = readLocal(LOGIN_STORAGE)
  return value === 'account' || value === 'key' ? value : null
}

export function getKey(): string | null {
  return readLocal(KEY_STORAGE)
}

/// 当前浏览器是否持有本地 API Key 或纯 HttpOnly 会话登录态。
export function hasStoredSession(): boolean {
  return getKey() !== null || getLoginMode() === 'account'
}

export function setKey(key: string, mode: 'account' | 'key' = 'key'): void {
  resetAuthContext()
  localStorage.setItem(KEY_STORAGE, key)
  localStorage.setItem(LOGIN_STORAGE, mode)
  localStorage.removeItem(USAGE_SCOPE_STORAGE)
}

export function clearKey(): void {
  resetAuthContext()
  // 退出时存储不可用：本来就没存进去，清不掉也无妨，别让退出按钮抛错
  rememberLocal(KEY_STORAGE, null)
  rememberLocal(LOGIN_STORAGE, null)
  rememberLocal(USAGE_SCOPE_STORAGE, null)
}

export class ApiError extends Error {
  readonly code: string
  readonly param: string | undefined
  readonly status: number

  constructor(status: number, code: string, param?: string) {
    super(code)
    this.status = status
    this.code = code
    this.param = param
  }
}

interface ErrorEnvelope {
  error?: { code?: string; param?: string; type?: string; message?: string }
}

/// 统计类 GET 声明接受服务端短缓存（30 s 新鲜 + 过期后秒回旧值并后台刷新），URL 契约不变；
/// 手动刷新改传 `fresh`（`Cache-Control: no-cache`）回源。
export const PREFER_CACHED: Readonly<Record<string, string>> = { 'X-Okapi-Prefer-Cached': '1' }

/// 轮询间隔守卫：后端明确返回 501（可选能力未启用，如未接 ClickHouse）或 403（无权）时
/// 立即停止定时轮询，避免后台持续请求失败接口。
export function pollWhileAvailable(ms: number) {
  return (query: { state: { error: unknown } }): number | false => {
    const error = query.state.error
    if (error instanceof ApiError && (error.status === 501 || error.status === 403)) return false
    return ms
  }
}

export interface ApiFetchInit {
  method?: string
  body?: unknown
  key?: string
  fresh?: boolean
  signal?: AbortSignal
  redirect?: RequestRedirect
  /// 额外的请求头（如试用台的 X-Okapi-Playground-Key）；鉴权与 Content-Type 仍由这里设置、不可覆盖。
  headers?: Record<string, string>
}

/// 底层同源请求：统一注入 Bearer/Cookie 凭证、JSON 序列化、错误信封解析与 401 吊销探测；
/// 供文本（Prometheus）、CSV 导出与非 JSON 端点复用，避免各处手写 `fetch()` 导致鉴权漂移。
export async function apiFetchRaw(path: string, init?: ApiFetchInit): Promise<Response> {
  const key = init?.key ?? getKey()
  const headers: Record<string, string> = { ...init?.headers }
  if (key) headers.Authorization = `Bearer ${key}`
  if (init?.body !== undefined) headers['Content-Type'] = 'application/json'
  if (init?.fresh) headers['Cache-Control'] = 'no-cache'

  const resp = await fetch(path, {
    method: init?.method ?? 'GET',
    credentials: 'same-origin',
    redirect: init?.redirect,
    headers,
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init?.signal,
  })
  if (!resp.ok) {
    let code = `http_${resp.status}`
    let param: string | undefined
    try {
      const body = (await resp.json()) as ErrorEnvelope
      code = body.error?.code ?? body.error?.type ?? code
      param = body.error?.param
    } catch {
      // 非 JSON 错误体：保留 http_<status>
    }
    // 1) 纯 HttpOnly Cookie 登录态（无本地 key）收到 session_expired 时直接回调回登录页；
    // 2) 存着的登录 key 失效时（401 invalid_api_key / key_disabled），验证 /api/me 后回调；
    //    显式传 key 的探测（粘贴 key 登录）与纯会话错误不触发 key 吊销探测。
    const cookieOnlyExpired =
      resp.status === 401 &&
      code === 'session_expired' &&
      init?.key === undefined &&
      key === null &&
      getLoginMode() === 'account'
    if (cookieOnlyExpired) {
      for (const handler of authExpiredHandlers) handler()
    } else if (
      resp.status === 401 &&
      !SESSION_AUTH_CODES.has(code) &&
      KEY_REVOKED_CODES.has(code) &&
      init?.key === undefined &&
      key !== null &&
      key === getKey()
    ) {
      if (path.split('?')[0] === '/api/me') {
        for (const handler of authExpiredHandlers) handler()
      } else if (verifyingKey === null && authExpiredHandlers.size > 0) {
        verifyingKey = apiFetch('/api/me').catch(() => undefined).finally(() => { verifyingKey = null })
      }
    }
    throw new ApiError(resp.status, code, param)
  }
  return resp
}

export async function apiFetch<T>(path: string, init?: ApiFetchInit): Promise<T> {
  const epoch = authEpoch
  const resp = await apiFetchRaw(path, init)
  // 成功但没有响应体（204 / 空 200）：没有 JSON 可解，交给调用方一个 undefined，别炸成 SyntaxError
  const text = await resp.text()
  const result = (text.trim() === '' ? undefined : JSON.parse(text)) as T
  if (epoch !== authEpoch) throw new ApiError(401, 'auth_context_changed')
  return result
}
