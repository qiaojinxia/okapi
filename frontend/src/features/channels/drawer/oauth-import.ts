/**
 * 「直接导入 Token」与「SessionKey 自动授权」的就地格式校验，与后端
 * `channel_credentials::normalize` 及 `session_auth::normalize_session_key` 的认法一致：
 * - 直接导入：收 access token（可带 `Bearer ` 前缀）、Claude Code `.credentials.json`、Okapi OAuth JSON；
 *   若误贴 `sk-ant-sid…` 网页 sessionKey，提示并支持一键切去「SessionKey 自动授权」。
 * - SessionKey 自动授权：收裸值 `sk-ant-sid01-…` / `sk-ant-sid02-…`、`sessionKey=…` 或完整 `Cookie:` 头。
 */
export type OAuthImportProblem =
  | 'refresh_token'
  | 'api_key'
  | 'session_key'
  | 'broken_json'
  | 'json_without_token'
  | 'spaces'
  | 'unknown'

export type SessionKeyProblem =
  | 'access_token'
  | 'refresh_token'
  | 'api_key'
  | 'spaces'
  | 'invalid_format'

const BEARER = /^bearer \s*/i
const COOKIE_HEADER = /^cookie:\s*/i
const SESSION_KEY_KV = /^sessionkey=\s*/i
const VERSIONED_SID_TAIL = /^\d{2}-[^\s;]+$/

function filled(value: unknown): boolean {
  return typeof value === 'string' && value !== ''
}

function stripCookieQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function extractSessionKey(raw: string): string {
  let text = raw.trim().replace(COOKIE_HEADER, '').trim()
  if (text.includes(';')) {
    for (const part of text.split(';')) {
      const idx = part.indexOf('=')
      if (idx === -1) continue
      if (part.slice(0, idx).trim().toLowerCase() === 'sessionkey') {
        const value = stripCookieQuotes(part.slice(idx + 1))
        if (value !== '') return value
      }
    }
    return text
  }
  if (SESSION_KEY_KV.test(text)) {
    return stripCookieQuotes(text.replace(SESSION_KEY_KV, ''))
  }
  return stripCookieQuotes(text)
}

/** `null` = 可以提交（空串另由「请填写凭证」拦）。 */
export function oauthImportProblem(
  raw: string,
  accessPrefix: string,
  sessionPrefix = 'sk-ant-sid',
): OAuthImportProblem | null {
  const text = raw.trim()
  if (text === '') return null
  if (text.startsWith('{')) {
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      return 'broken_json'
    }
    if (value === null || typeof value !== 'object') return 'json_without_token'
    const record = value as Record<string, unknown>
    if (record.kind === 'oauth') return filled(record.access_token) ? null : 'json_without_token'
    const login = record.claudeAiOauth ?? record
    return login !== null && typeof login === 'object' && filled((login as Record<string, unknown>).accessToken)
      ? null
      : 'json_without_token'
  }
  const token = text.replace(BEARER, '')
  if (token.startsWith(accessPrefix)) return /\s/.test(token) ? 'spaces' : null
  if (token.startsWith('sk-ant-ort')) return 'refresh_token'
  if (token.startsWith('sk-ant-api')) return 'api_key'
  if (token.startsWith(sessionPrefix) || extractSessionKey(text).startsWith(sessionPrefix)) return 'session_key'
  return 'unknown'
}

/** 校验 `SessionKey 自动授权` 输入；`null` = 格式合规（空串另由必填检查拦）。 */
export function sessionKeyProblem(raw: string, prefix = 'sk-ant-sid'): SessionKeyProblem | null {
  const text = raw.trim()
  if (text === '') return null
  const value = extractSessionKey(text)
  if (value.startsWith('sk-ant-oat')) return 'access_token'
  if (value.startsWith('sk-ant-ort')) return 'refresh_token'
  if (value.startsWith('sk-ant-api')) return 'api_key'
  if (!value.startsWith(prefix)) return 'invalid_format'
  if (/\s/.test(value)) return 'spaces'
  const tail = value.slice(prefix.length)
  if (prefix === 'sk-ant-sid') return VERSIONED_SID_TAIL.test(tail) ? null : 'invalid_format'
  return tail.length > 0 && !tail.includes(';') ? null : 'invalid_format'
}

export const OAUTH_IMPORT_PROBLEM_KEY = {
  refresh_token: 'admin:oauthImportRefreshToken',
  api_key: 'admin:oauthImportApiKey',
  session_key: 'admin:oauthImportSessionKey',
  broken_json: 'admin:oauthImportBrokenJson',
  json_without_token: 'admin:oauthImportJsonWithoutToken',
  spaces: 'admin:oauthImportSpaces',
  unknown: 'admin:oauthImportUnknown',
} as const satisfies Record<OAuthImportProblem, string>

export const SESSION_KEY_PROBLEM_KEY = {
  access_token: 'admin:oauthCookieGotAccessToken',
  refresh_token: 'admin:oauthCookieGotRefreshToken',
  api_key: 'admin:oauthImportApiKey',
  spaces: 'admin:oauthImportSpaces',
  invalid_format: 'admin:oauthCookieInvalidFormat',
} as const satisfies Record<SessionKeyProblem, string>
