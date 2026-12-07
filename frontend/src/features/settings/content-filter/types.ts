export const CONTENT_FILTER_KEY = 'content_filter'

export type ContentFilterAction = 'block' | 'audit'

export interface ContentFilterPolicy {
  enabled: boolean
  action: ContentFilterAction
  words: string[]
  regex_patterns: string[]
  normalize: boolean
  exempt_admins: boolean
  exempt_groups: string[]
  max_scan_kb: number
}

export interface ContentFilterHit {
  kind: 'keyword' | 'regex'
  rule: string
  matched: string
  excerpt: string
}

export interface ContentFilterTestReport {
  enabled: boolean
  action: ContentFilterAction
  matched: boolean
  scanned_bytes: number
  truncated: boolean
  normalized_preview: string
  hits: ContentFilterHit[]
}

export const DEFAULT_POLICY: ContentFilterPolicy = {
  enabled: false,
  action: 'block',
  words: [],
  regex_patterns: [],
  normalize: true,
  exempt_admins: false,
  exempt_groups: [],
  max_scan_kb: 256,
}

export const MAX_WORDS = 5000
export const MAX_REGEX_PATTERNS = 64
export const SCAN_KB_OPTIONS = [64, 128, 256, 512, 1024, 2048] as const

export function parseLines(text: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

export function normalizePolicy(raw: Partial<ContentFilterPolicy> | null | undefined): ContentFilterPolicy {
  if (!raw || typeof raw !== 'object') return DEFAULT_POLICY
  return {
    enabled: raw.enabled === true,
    action: raw.action === 'audit' ? 'audit' : 'block',
    words: Array.isArray(raw.words) ? raw.words.filter((w): w is string => typeof w === 'string') : [],
    regex_patterns: Array.isArray(raw.regex_patterns)
      ? raw.regex_patterns.filter((r): r is string => typeof r === 'string')
      : [],
    normalize: raw.normalize !== false,
    exempt_admins: raw.exempt_admins === true,
    exempt_groups: Array.isArray(raw.exempt_groups)
      ? raw.exempt_groups.filter((g): g is string => typeof g === 'string')
      : [],
    max_scan_kb:
      typeof raw.max_scan_kb === 'number' && Number.isInteger(raw.max_scan_kb) && raw.max_scan_kb >= 8 && raw.max_scan_kb <= 2048
        ? raw.max_scan_kb
        : DEFAULT_POLICY.max_scan_kb,
  }
}

export function policyEquals(a: ContentFilterPolicy, b: ContentFilterPolicy): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
