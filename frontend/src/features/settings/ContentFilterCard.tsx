import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ArrowUpRight,
  CheckCircle2,
  FlaskConical,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Upload,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/input'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { TagInput } from '@/components/ui/tag-input'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import { usePermission } from '@/hooks/use-auth'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { commitSetting, invalidateSettingViews } from '@/lib/invalidate'
import { qk } from '@/lib/query-keys'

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

const DEFAULT_POLICY: ContentFilterPolicy = {
  enabled: false,
  action: 'block',
  words: [],
  regex_patterns: [],
  normalize: true,
  exempt_admins: false,
  exempt_groups: [],
  max_scan_kb: 256,
}

const MAX_WORDS = 5000
const MAX_REGEX_PATTERNS = 64
const SCAN_KB_OPTIONS = [64, 128, 256, 512, 1024, 2048] as const

function parseLines(text: string): string[] {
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

function normalizePolicy(raw: Partial<ContentFilterPolicy> | null | undefined): ContentFilterPolicy {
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

function policyEquals(a: ContentFilterPolicy, b: ContentFilterPolicy): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/// 内容合规 / 敏感词过滤配置页（settings.content_filter）与在线试测台。
export function ContentFilterCard() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const can = usePermission()
  const canWrite = can('settings.write')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const settingQuery = useQuery({
    queryKey: qk.setting(CONTENT_FILTER_KEY),
    queryFn: () => apiFetch<{ value: Partial<ContentFilterPolicy> | null }>(`/admin/settings/${CONTENT_FILTER_KEY}`),
  })

  const groupsQuery = useQuery({
    queryKey: qk.adminGroupOptions,
    queryFn: () => apiFetch<{ data: { group_code: string; description?: string | null }[] }>('/admin/groups'),
    enabled: can('pricing.read'),
    staleTime: 60_000,
  })

  const saved = useMemo(() => normalizePolicy(settingQuery.data?.value), [settingQuery.data])

  const [enabled, setEnabled] = useState(DEFAULT_POLICY.enabled)
  const [action, setAction] = useState<ContentFilterAction>(DEFAULT_POLICY.action)
  const [normalize, setNormalize] = useState(DEFAULT_POLICY.normalize)
  const [exemptAdmins, setExemptAdmins] = useState(DEFAULT_POLICY.exempt_admins)
  const [exemptGroups, setExemptGroups] = useState<string[]>(DEFAULT_POLICY.exempt_groups)
  const [maxScanKb, setMaxScanKb] = useState(DEFAULT_POLICY.max_scan_kb)
  const [wordsText, setWordsText] = useState('')
  const [regexText, setRegexText] = useState('')

  const [sampleText, setSampleText] = useState('')
  const [testResult, setTestResult] = useState<ContentFilterTestReport | null>(null)

  const applySaved = (policy: ContentFilterPolicy) => {
    setEnabled(policy.enabled)
    setAction(policy.action)
    setNormalize(policy.normalize)
    setExemptAdmins(policy.exempt_admins)
    setExemptGroups(policy.exempt_groups)
    setMaxScanKb(policy.max_scan_kb)
    setWordsText(policy.words.join('\n'))
    setRegexText(policy.regex_patterns.join('\n'))
  }

  useEffect(() => {
    if (settingQuery.data !== undefined) {
      applySaved(saved)
    }
  }, [settingQuery.data, saved])

  const parsedWords = useMemo(() => parseLines(wordsText), [wordsText])
  const parsedRegexes = useMemo(() => parseLines(regexText), [regexText])

  const draftPolicy: ContentFilterPolicy = useMemo(
    () => ({
      enabled,
      action,
      words: parsedWords,
      regex_patterns: parsedRegexes,
      normalize,
      exempt_admins: exemptAdmins,
      exempt_groups: exemptGroups,
      max_scan_kb: maxScanKb,
    }),
    [enabled, action, parsedWords, parsedRegexes, normalize, exemptAdmins, exemptGroups, maxScanKb],
  )

  const dirty = settingQuery.data !== undefined && !policyEquals(draftPolicy, saved)
  const wordsOverLimit = parsedWords.length > MAX_WORDS
  const regexOverLimit = parsedRegexes.length > MAX_REGEX_PATTERNS

  const groupSuggestions = useMemo(
    () =>
      (groupsQuery.data?.data ?? []).map((g) => ({
        value: g.group_code,
        label: g.description ? `${g.group_code} · ${g.description}` : g.group_code,
      })),
    [groupsQuery.data],
  )

  const save = useMutation({
    mutationFn: (payload: ContentFilterPolicy) =>
      apiFetch('/admin/settings', {
        method: 'POST',
        body: { key: CONTENT_FILTER_KEY, value: payload },
      }),
    onSuccess: async (_res, payload) => {
      await commitSetting(queryClient, CONTENT_FILTER_KEY, payload)
      void invalidateSettingViews(queryClient, CONTENT_FILTER_KEY)
      toast.success(t('admin:saved'))
    },
    onError: (err) => toast.error(describeError(err)),
  })

  const runTest = useMutation({
    mutationFn: () =>
      apiFetch<ContentFilterTestReport>('/admin/settings/content-filter/test', {
        method: 'POST',
        body: { text: sampleText, policy: draftPolicy },
      }),
    onSuccess: (report) => setTestResult(report),
    onError: (err) => toast.error(describeError(err)),
  })

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const text = await file.text()
    const imported = parseLines(text)
    if (imported.length === 0) return
    const merged = [...new Set([...parsedWords, ...imported])]
    setWordsText(merged.join('\n'))
    toast.success(t('admin:contentFilterImported', { n: merged.length - parsedWords.length }))
  }

  const cleanWordList = () => {
    setWordsText(parsedWords.join('\n'))
  }

  const statusBadge = !enabled ? (
    <Badge variant="muted" dot data-testid="content-filter-status-badge">
      {t('admin:contentFilterStatusOff')}
    </Badge>
  ) : action === 'block' ? (
    <Badge variant="destructive" dot data-testid="content-filter-status-badge">
      {t('admin:contentFilterStatusBlock')}
    </Badge>
  ) : (
    <Badge variant="warning" dot data-testid="content-filter-status-badge">
      {t('admin:contentFilterStatusAudit')}
    </Badge>
  )

  const scanOptions = SCAN_KB_OPTIONS.map((kb) => ({
    value: String(kb),
    label: kb === 256 ? t('admin:contentFilterScanKbDefault', { kb }) : `${kb} KB`,
  }))

  return (
    <div className="flex flex-col gap-4">
      <Card data-slot="content-filter-policy-card">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <ShieldAlert aria-hidden className="h-4 w-4 text-primary" />
              <CardTitle>{t('admin:contentFilterTitle')}</CardTitle>
              {statusBadge}
            </div>
            {can('audit.read') && (
              <Link
                to="/admin/audit"
                search={{ action: 'content_filter.' }}
                data-testid="content-filter-audit-link"
                className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
              >
                {t('admin:contentFilterViewAudit')}
                <ArrowUpRight aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
              </Link>
            )}
          </div>
          <CardDescription>{t('admin:contentFilterDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-lg border border-border/80 bg-muted/20 p-3.5">
              <Switch
                label={t('admin:contentFilterEnable')}
                description={t('admin:contentFilterEnableHint')}
                checked={enabled}
                disabled={!canWrite || settingQuery.isPending || save.isPending}
                onChange={setEnabled}
              />
            </div>

            <div className="flex flex-col justify-between gap-2 rounded-lg border border-border/80 bg-muted/20 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label className="text-sm font-medium">{t('admin:contentFilterActionLabel')}</Label>
                <Segmented
                  ariaLabel={t('admin:contentFilterActionLabel')}
                  value={action}
                  onChange={(next) => {
                    if (canWrite && !save.isPending) setAction(next)
                  }}
                  options={[
                    { value: 'block', label: t('admin:contentFilterActionBlock') },
                    { value: 'audit', label: t('admin:contentFilterActionAudit') },
                  ]}
                />
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {action === 'block'
                  ? t('admin:contentFilterActionBlockHint')
                  : t('admin:contentFilterActionAuditHint')}
              </p>
            </div>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <Switch
              label={t('admin:contentFilterNormalize')}
              description={t('admin:contentFilterNormalizeHint')}
              checked={normalize}
              disabled={!canWrite || settingQuery.isPending || save.isPending}
              onChange={setNormalize}
            />
            <Switch
              label={t('admin:contentFilterExemptAdmins')}
              description={t('admin:contentFilterExemptAdminsHint')}
              checked={exemptAdmins}
              disabled={!canWrite || settingQuery.isPending || save.isPending}
              onChange={setExemptAdmins}
            />
          </div>

          <div className="grid gap-4 lg:grid-cols-12">
            <div className="flex flex-col gap-1.5 lg:col-span-8">
              <Label htmlFor="content-filter-exempt-groups">{t('admin:contentFilterExemptGroups')}</Label>
              <TagInput
                id="content-filter-exempt-groups"
                value={exemptGroups}
                onChange={setExemptGroups}
                suggestions={groupSuggestions}
                placeholder={t('admin:contentFilterExemptGroupsPlaceholder')}
              />
              <p className="text-xs text-muted-foreground">{t('admin:contentFilterExemptGroupsHint')}</p>
            </div>

            <div className="flex flex-col gap-1.5 lg:col-span-4">
              <Label htmlFor="content-filter-max-scan">{t('admin:contentFilterMaxScanLabel')}</Label>
              <Select
                id="content-filter-max-scan"
                value={String(maxScanKb)}
                disabled={!canWrite || settingQuery.isPending || save.isPending}
                options={scanOptions}
                onChange={(v) => setMaxScanKb(Number(v))}
              />
              <p className="text-xs text-muted-foreground">{t('admin:contentFilterMaxScanHint')}</p>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card data-slot="content-filter-words-card" className="flex flex-col">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CardTitle>{t('admin:contentFilterWordsTitle')}</CardTitle>
                <Badge variant={wordsOverLimit ? 'destructive' : 'muted'} data-testid="content-filter-word-count">
                  {parsedWords.length} / {MAX_WORDS}
                </Badge>
              </div>
              {canWrite && (
                <div className="flex items-center gap-1.5">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".txt,.csv,text/plain"
                    className="hidden"
                    onChange={(e) => void handleImportFile(e)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload aria-hidden className="h-3.5 w-3.5" />
                    {t('admin:contentFilterImportTxt')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={parsedWords.length === 0}
                    onClick={cleanWordList}
                  >
                    <Sparkles aria-hidden className="h-3.5 w-3.5" />
                    {t('admin:contentFilterDedupe')}
                  </Button>
                </div>
              )}
            </div>
            <CardDescription>{t('admin:contentFilterWordsHint')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col gap-2">
            <Textarea
              id="content-filter-words"
              aria-label={t('admin:contentFilterWordsTitle')}
              rows={10}
              value={wordsText}
              disabled={!canWrite || settingQuery.isPending || save.isPending}
              placeholder={t('admin:contentFilterWordsPlaceholder')}
              onChange={(e) => setWordsText(e.target.value)}
            />
            {wordsOverLimit && (
              <p className="text-xs text-destructive">
                {t('admin:contentFilterWordsLimitExceeded', { max: MAX_WORDS })}
              </p>
            )}
          </CardContent>
        </Card>

        <Card data-slot="content-filter-regex-card" className="flex flex-col">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CardTitle>{t('admin:contentFilterRegexTitle')}</CardTitle>
                <Badge variant={regexOverLimit ? 'destructive' : 'muted'} data-testid="content-filter-regex-count">
                  {parsedRegexes.length} / {MAX_REGEX_PATTERNS}
                </Badge>
              </div>
            </div>
            <CardDescription>{t('admin:contentFilterRegexHint')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col gap-2">
            <Textarea
              id="content-filter-regex"
              aria-label={t('admin:contentFilterRegexTitle')}
              rows={10}
              value={regexText}
              disabled={!canWrite || settingQuery.isPending || save.isPending}
              placeholder={t('admin:contentFilterRegexPlaceholder')}
              onChange={(e) => setRegexText(e.target.value)}
            />
            {regexOverLimit && (
              <p className="text-xs text-destructive">
                {t('admin:contentFilterRegexLimitExceeded', { max: MAX_REGEX_PATTERNS })}
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      {canWrite && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {t('admin:contentFilterSummaryCounts', {
                words: parsedWords.length,
                regexes: parsedRegexes.length,
              })}
            </span>
            {dirty && <Badge variant="warning">{t('admin:contentFilterUnsaved')}</Badge>}
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={!dirty || save.isPending}
              onClick={() => applySaved(saved)}
            >
              <RotateCcw aria-hidden className="h-3.5 w-3.5" />
              {t('admin:contentFilterReset')}
            </Button>
            <Button
              type="button"
              disabled={!dirty || wordsOverLimit || regexOverLimit || save.isPending || settingQuery.isPending}
              onClick={() => save.mutate(draftPolicy)}
            >
              {t('common:save')}
            </Button>
          </div>
        </div>
      )}

      <Card data-slot="content-filter-sandbox-card">
        <CardHeader>
          <div className="flex items-center gap-2">
            <FlaskConical aria-hidden className="h-4 w-4 text-primary" />
            <CardTitle>{t('admin:contentFilterTestTitle')}</CardTitle>
          </div>
          <CardDescription>{t('admin:contentFilterTestDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Textarea
            id="content-filter-test-input"
            aria-label={t('admin:contentFilterTestTitle')}
            rows={4}
            className="font-sans text-sm"
            value={sampleText}
            placeholder={t('admin:contentFilterTestPlaceholder')}
            onChange={(e) => setSampleText(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="secondary"
              disabled={!canWrite || sampleText.trim() === '' || wordsOverLimit || regexOverLimit || runTest.isPending}
              onClick={() => runTest.mutate()}
            >
              <FlaskConical aria-hidden className="h-3.5 w-3.5" />
              {t('admin:contentFilterTestRun')}
            </Button>
            <span className="text-xs text-muted-foreground">{t('admin:contentFilterTestDraftHint')}</span>
          </div>

          {testResult && (
            <div
              data-testid="content-filter-test-result"
              className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {!testResult.matched ? (
                    <Badge variant="success" dot>
                      <CheckCircle2 aria-hidden className="h-3 w-3" />
                      {t('admin:contentFilterVerdictPass')}
                    </Badge>
                  ) : !testResult.enabled ? (
                    <Badge variant="muted" dot>
                      {t('admin:contentFilterVerdictMatchedOff')}
                    </Badge>
                  ) : testResult.action === 'block' ? (
                    <Badge variant="destructive" dot>
                      {t('admin:contentFilterVerdictBlock')}
                    </Badge>
                  ) : (
                    <Badge variant="warning" dot>
                      {t('admin:contentFilterVerdictAudit')}
                    </Badge>
                  )}
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('admin:contentFilterScannedBytes', { n: testResult.scanned_bytes })}
                    {testResult.truncated ? ` · ${t('admin:contentFilterTruncated')}` : ''}
                  </span>
                </div>
              </div>

              {testResult.hits.length > 0 && (
                <div className="flex flex-col gap-2">
                  {testResult.hits.map((hit, idx) => (
                    <div
                      key={`${hit.kind}-${hit.rule}-${idx}`}
                      className="flex flex-col gap-1 rounded-md border border-border/80 bg-card px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={hit.kind === 'regex' ? 'info' : 'warning'}>
                          {hit.kind === 'regex'
                            ? t('admin:contentFilterKindRegex')
                            : t('admin:contentFilterKindKeyword')}
                        </Badge>
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground break-all">
                          {hit.rule}
                        </code>
                        <span className="text-muted-foreground">
                          {t('admin:contentFilterMatchedSnippet', { text: hit.matched })}
                        </span>
                      </div>
                      <p className="text-muted-foreground break-words [overflow-wrap:anywhere]">
                        {hit.excerpt}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {normalize && testResult.normalized_preview && (
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {t('admin:contentFilterNormalizedPreview')}
                  </span>
                  <pre className="max-h-32 overflow-auto rounded-md border border-border/70 bg-card p-2.5 font-mono text-xs whitespace-pre-wrap break-words text-muted-foreground">
                    {testResult.normalized_preview}
                  </pre>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
