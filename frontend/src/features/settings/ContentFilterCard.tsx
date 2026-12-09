import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, RotateCcw, ShieldAlert, Sparkles, Upload } from 'lucide-react'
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
import { loadAll } from '@/lib/load-all'
import { qk } from '@/lib/query-keys'
import { ContentFilterSandbox } from './content-filter/ContentFilterSandbox'
import {
  CONTENT_FILTER_KEY,
  DEFAULT_POLICY,
  MAX_REGEX_PATTERNS,
  MAX_WORDS,
  SCAN_KB_OPTIONS,
  normalizePolicy,
  parseLines,
  policyEquals,
  type ContentFilterAction,
  type ContentFilterPolicy,
} from './content-filter/types'
import { useAdminSetting } from './use-setting'

export {
  CONTENT_FILTER_KEY,
  type ContentFilterAction,
  type ContentFilterHit,
  type ContentFilterPolicy,
  type ContentFilterTestReport,
} from './content-filter/types'

/// 内容合规 / 敏感词过滤配置页（settings.content_filter）与在线试测台。
export function ContentFilterCard() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const can = usePermission()
  const canWrite = can('settings.write')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const settingQuery = useAdminSetting<{ value: Partial<ContentFilterPolicy> | null }>(CONTENT_FILTER_KEY)

  const groupsQuery = useQuery({
    queryKey: qk.adminGroupOptions,
    // 与用户抽屉的分组选择共用这个 key，取法也要一样：逐页拿全。只取第一页（20 条）会让对面把第 21 个以后的分组当成不存在
    queryFn: async () => ({ data: await loadAll<{ group_code: string; description?: string | null }>('/admin/groups', (g) => g.group_code) }),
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
                className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-[color,background-color,border-color] hover:bg-muted"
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
              <p className="text-xs text-destructive-ink">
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
              <p className="text-xs text-destructive-ink">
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

      <ContentFilterSandbox
        canWrite={canWrite}
        draftPolicy={draftPolicy}
        normalize={normalize}
        disabled={wordsOverLimit || regexOverLimit}
      />
    </div>
  )
}
