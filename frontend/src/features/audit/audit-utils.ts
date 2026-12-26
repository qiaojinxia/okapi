import dayjs from 'dayjs'
import type { TFunction } from 'i18next'
import type { Paged } from '@/hooks/use-paged-query'
import type { AuditSearch } from '@/routes/admin.audit'

export const DEFAULT_HOURS = 168
export const HOURS = [24, 168, 720, 2160] as const

export const BUILTIN_ACTION_PREFIXES = [
  'channel.',
  'pricing.',
  'user.',
  'apikey.',
  'role.',
  'billing.',
  'settings.',
  'auth.',
  'mcp.',
  'plan.',
  'redemption.',
  'payment.',
  'subscription.',
  'team.',
  'proxy.',
  'proxy_group.',
  'margin_breaker.',
  'conversation_archive.',
  'content_filter.',
  'notification.',
  'system.',
  'audit.',
  'api.',
] as const

export interface AuditRow {
  id: number
  actor: string
  actor_info: { kind: string; id: number | null; label: string | null } | null
  action: string
  target: string | null
  detail: Record<string, unknown> | null
  ip: string | null
  user_agent: string | null
  trace_id: string | null
  actor_key_id: number | null
  created_at: string
}

/// 一页审计记录；`total` 是过滤后的总条数（画页码）。
export type AuditResp = Paged<AuditRow>

export interface AuditDraft {
  actor: string
  action: string
  target: string
  ip: string
  q: string
  trace_id: string
  hours: number
  from: string
  to: string
}

export const EMPTY_AUDIT_DRAFT: AuditDraft = {
  actor: '',
  action: '',
  target: '',
  ip: '',
  q: '',
  trace_id: '',
  hours: DEFAULT_HOURS,
  from: '',
  to: '',
}

export function isoToLocalInput(iso?: string): string {
  if (!iso) return ''
  const d = dayjs(iso)
  return d.isValid() ? d.format('YYYY-MM-DDTHH:mm') : ''
}

export function localInputToIso(local: string): string | undefined {
  const s = local.trim()
  if (!s) return undefined
  const d = dayjs(s)
  return d.isValid() ? d.toISOString() : undefined
}

export function fromSearch(s: AuditSearch): AuditDraft {
  return {
    actor: s.actor ?? '',
    action: s.action ?? '',
    target: s.target ?? '',
    ip: s.ip ?? '',
    q: s.q ?? '',
    trace_id: s.trace_id ?? '',
    hours: s.hours ?? DEFAULT_HOURS,
    from: isoToLocalInput(s.from),
    to: isoToLocalInput(s.to),
  }
}

export function toSearch(d: AuditDraft): AuditSearch {
  const from = localInputToIso(d.from)
  const to = localInputToIso(d.to)
  return {
    actor: d.actor.trim() || undefined,
    action: d.action.trim() || undefined,
    target: d.target.trim() || undefined,
    ip: d.ip.trim() || undefined,
    q: d.q.trim() || undefined,
    trace_id: d.trace_id.trim() || undefined,
    from,
    to,
    hours: from || d.hours === DEFAULT_HOURS ? undefined : d.hours,
  }
}

export function buildFilterParams(s: AuditSearch, extra?: Record<string, string>): string {
  const p = new URLSearchParams()
  if (s.from) p.set('from', s.from)
  else p.set('hours', String(s.hours ?? DEFAULT_HOURS))
  if (s.to) p.set('to', s.to)
  if (s.actor) p.set('actor', s.actor)
  if (s.action) p.set('action', s.action)
  if (s.target) p.set('target', s.target)
  if (s.ip) p.set('ip', s.ip)
  if (s.q) p.set('q', s.q)
  if (s.trace_id) p.set('trace_id', s.trace_id)
  if (extra) {
    for (const [k, v] of Object.entries(extra)) p.set(k, v)
  }
  return p.toString()
}

/// 动作着色：删除 / 丢弃 / 停用 / 拒绝 / 封禁为高危红，失败 / 熔断 / 复制 / 退款为警示黄。
export function actionTone(action: string): 'destructive' | 'warning' | 'muted' | 'default' {
  const verb = action.split('.').pop() ?? ''
  if (/^(delete|discard|revoke|ban|block)|denied/.test(verb)) return 'destructive'
  if (/failed|disable|refund|flush|trip|copy|stop|^audit$/.test(verb)) return 'warning'
  if (/^(create|upsert|publish|credit|set_|rotate|enable|settled|claim|setup)/.test(verb)) return 'default'
  return 'muted'
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function formatJsonValue(v: unknown, pretty = false): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'object') return JSON.stringify(v, null, pretty ? 2 : undefined)
  return String(v)
}

export function stableEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

/// detail 按键展示；列表跳过技术上下文与已独立展示的 diff/快照字段。
export function detailEntries(
  detail: Record<string, unknown> | null,
  pretty = false,
  skipKeys?: Set<string>,
): [string, string][] {
  if (!detail) return []
  return Object.entries(detail)
    .filter(([k, v]) => !skipKeys?.has(k) && v !== null && v !== undefined && v !== '')
    .map(([k, v]) => [k, formatJsonValue(v, pretty)])
}

export function rowIp(r: AuditRow): string | null {
  return r.ip ?? (typeof r.detail?.ip === 'string' ? r.detail.ip : null)
}

export function rowUa(r: AuditRow): string | null {
  return r.user_agent ?? (typeof r.detail?.ua === 'string' ? r.detail.ua : null)
}

export function formatActorLabel(r: AuditRow, t: TFunction): string {
  if (r.actor === 'anon') return t('admin:auditActorAnon')
  const label = r.actor_info?.label
  return label ? `${label}` : r.actor
}

export function formatActorKind(r: AuditRow, t: TFunction): string {
  switch (r.actor_info?.kind) {
    case 'admin':
      return t('admin:auditKindAdmin')
    case 'mcp':
      return t('admin:auditKindMcp')
    case 'user':
      return t('admin:auditKindUser')
    case 'system':
      return t('admin:auditKindSystem')
    case 'worker':
      return t('admin:auditKindWorker')
    default:
      return ''
  }
}

const SKIP_SUMMARY_KEYS = new Set(['ip', 'ua', 'before', 'after', 'value'])
const SKIP_FALLBACK_KEYS = new Set(['ip', 'ua'])

export function summarizeDetail(r: AuditRow, t: TFunction): string {
  const d = r.detail
  if (!d) return '—'
  if (isPlainObject(d.before) && isPlainObject(d.after)) {
    const keys = Object.keys(d.after)
    if (keys.length > 0) {
      const preview = keys.slice(0, 3).join(', ')
      const extra = keys.length > 3 ? ` +${keys.length - 3}` : ''
      return t('admin:auditDiffChanged', { fields: `${preview}${extra}` })
    }
  }
  const entries = detailEntries(d, false, SKIP_SUMMARY_KEYS)
  if (entries.length === 0) {
    const fallback = detailEntries(d, false, SKIP_FALLBACK_KEYS)
    if (fallback.length === 0) return '—'
    return `${fallback.slice(0, 2).map(([k, v]) => `${k}=${v}`).join(' · ')}${fallback.length > 2 ? ` · +${fallback.length - 2}` : ''}`
  }
  return `${entries.slice(0, 2).map(([k, v]) => `${k}=${v}`).join(' · ')}${entries.length > 2 ? ` · +${entries.length - 2}` : ''}`
}
