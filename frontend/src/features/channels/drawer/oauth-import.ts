/**
 * 「直接导入 Token」时贴进来的是什么。与后端 `channel_credentials::normalize` 的认法一致：
 * access token（可带 `Bearer ` 前缀）、Claude Code 的 `.credentials.json`（整份或里面的 `claudeAiOauth` 对象）、
 * Okapi 导出的 OAuth 凭证 JSON 都收；常见的贴错在提交前就说清楚，而不是等后端回一句「参数有误」。
 * claude.ai 网页登录的 sessionKey（`sk-ant-sid…`）不是 API 凭证：换 token 要过 claude.ai 的 Cloudflare 人机验证，
 * 网关不做，只指给浏览器授权或 `claude setup-token`。
 */
export type OAuthImportProblem =
  | 'refresh_token'
  | 'api_key'
  | 'session_key'
  | 'broken_json'
  | 'json_without_token'
  | 'spaces'
  | 'unknown'

const BEARER = /^bearer \s*/i

function filled(value: unknown): boolean {
  return typeof value === 'string' && value !== ''
}

/** `null` = 可以提交（空串另由「请填写凭证」拦）。 */
export function oauthImportProblem(raw: string, accessPrefix: string): OAuthImportProblem | null {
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
  if (token.startsWith('sk-ant-sid')) return 'session_key'
  return 'unknown'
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
