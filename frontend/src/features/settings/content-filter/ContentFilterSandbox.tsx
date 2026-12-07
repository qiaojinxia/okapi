import { useMutation } from '@tanstack/react-query'
import { CheckCircle2, FlaskConical } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import type { ContentFilterPolicy, ContentFilterTestReport } from './types'

/// 在线试测台：按当前草稿策略（无需先保存）实时跑敏感词 / 正则匹配并展示命中摘录。
export function ContentFilterSandbox({
  canWrite,
  draftPolicy,
  normalize,
  disabled,
}: {
  canWrite: boolean
  draftPolicy: ContentFilterPolicy
  normalize: boolean
  disabled: boolean
}) {
  const { t } = useTranslation()
  const [sampleText, setSampleText] = useState('')
  const [testResult, setTestResult] = useState<ContentFilterTestReport | null>(null)

  const runTest = useMutation({
    mutationFn: () =>
      apiFetch<ContentFilterTestReport>('/admin/settings/content-filter/test', {
        method: 'POST',
        body: { text: sampleText, policy: draftPolicy },
      }),
    onSuccess: (report) => setTestResult(report),
    onError: (err) => toast.error(describeError(err)),
  })

  return (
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
          className="font-sans text-base md:text-sm"
          value={sampleText}
          placeholder={t('admin:contentFilterTestPlaceholder')}
          onChange={(e) => setSampleText(e.target.value)}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="secondary"
            disabled={!canWrite || sampleText.trim() === '' || disabled || runTest.isPending}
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
  )
}
