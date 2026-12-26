import { useQuery } from '@tanstack/react-query'
import { getRouteApi, useNavigate } from '@tanstack/react-router'
import dayjs from 'dayjs'
import { Download, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page'
import { Pagination } from '@/components/ui/pagination'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { TBody, THead, Table, Th, Tr } from '@/components/ui/table'
import { useMediaQuery } from '@/hooks/use-media-query'
import { usePagedQuery } from '@/hooks/use-paged-query'
import { PAGE_SIZES } from '@/hooks/use-pagination'
import { apiFetch, apiFetchRaw } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'
import { AuditDetailDrawer } from './AuditDetailDrawer'
import { AuditFilterBar } from './AuditFilterBar'
import { AuditTableRow } from './AuditTableRow'
import {
  type AuditDraft,
  type AuditResp,
  BUILTIN_ACTION_PREFIXES,
  DEFAULT_HOURS,
  EMPTY_AUDIT_DRAFT,
  buildFilterParams,
  formatActorKind,
  formatActorLabel,
  fromSearch,
  toSearch,
} from './audit-utils'

const routeApi = getRouteApi('/admin/audit')

/// 审计日志页：谁在何时从哪改了什么（含变更对比、请求上下文、IP/关键词/自定义区间筛选与导出）。
export function AuditPage() {
  const { t, i18n } = useTranslation()
  const search = routeApi.useSearch()
  const navigate = useNavigate({ from: '/admin/audit' })
  const narrow = useMediaQuery('(width < 40rem)')
  const [selected, setSelected] = useState<number | null>(null)
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null)
  const [exportNotice, setExportNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null)
  const detailId = useId()
  const params = buildFilterParams(search)

  // 过滤条件整体替换 search：页码随之清掉（回第一页），页宽保留
  const submit = useCallback((d: AuditDraft) => {
    setExportNotice(null)
    void navigate({ search: { ...toSearch(d), limit: search.limit } })
  }, [navigate, search.limit])

  const resetAll = useCallback(() => {
    submit(EMPTY_AUDIT_DRAFT)
  }, [submit])

  const applyQuickFilter = useCallback((patch: Partial<AuditDraft>) => {
    setSelected(null)
    submit({ ...fromSearch(search), ...patch })
  }, [search, submit])

  const actions = useQuery({
    queryKey: qk.auditActions,
    queryFn: () => apiFetch<{ data: string[] }>('/admin/audit/actions'),
    staleTime: 300_000,
  })

  // 服务端分页：页码 / 页宽在地址里，翻页时保留上一页，表格不闪成骨架屏
  const { query: q, pager, rows } = usePagedQuery({
    queryKey: (page) => qk.audit(buildFilterParams(search, { limit: String(page.limit), offset: String(page.offset) })),
    queryFn: (page) =>
      apiFetch<AuditResp>(`/admin/audit?${buildFilterParams(search, { limit: String(page.limit), offset: String(page.offset) })}`),
    pagination: { pageSizes: [...PAGE_SIZES, 200] },
  })

  // 换条件或翻页后，原先展开的那条不在当前页了，详情跟着收起
  useEffect(() => setSelected(null), [params, pager.offset, pager.limit])
  const selectedRow = q.isError ? null : rows.find((row) => row.id === selected) ?? null

  const actionOptions = useMemo(() => {
    const seen = new Set<string>(BUILTIN_ACTION_PREFIXES)
    const rawActions = actions.data?.data ?? []
    for (const a of rawActions) {
      const dot = a.indexOf('.')
      if (dot > 0) seen.add(`${a.slice(0, dot + 1)}`)
    }
    const groups = Array.from(seen).map((p) => ({
      value: p,
      label: t('admin:auditActionGroup', { prefix: p }),
    }))
    return [...groups, ...rawActions.map((a) => ({ value: a, label: a }))]
  }, [actions.data?.data, t])

  const triggerExport = async (format: 'csv' | 'json') => {
    setExporting(format)
    setExportNotice(null)
    try {
      const qs = buildFilterParams(search, { format })
      const resp = await apiFetchRaw(`/admin/audit/export?${qs}`)
      const count = Number(resp.headers.get('x-audit-export-count') ?? '0')
      const truncated = resp.headers.get('x-audit-export-truncated') === 'true'
      const blob = await resp.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `audit-logs-${dayjs().format('YYYYMMDD-HHmm')}.${format}`
      a.click()
      URL.revokeObjectURL(url)
      if (truncated) {
        setExportNotice({ kind: 'info', text: t('admin:auditExportTruncated', { n: count }) })
      }
    } catch (err) {
      setExportNotice({ kind: 'error', text: describeError(err) })
    } finally {
      setExporting(null)
    }
  }

  const hasAnyFilter = Boolean(
    search.actor || search.action || search.target || search.ip || search.q || search.trace_id || search.from || search.to || (search.hours && search.hours !== DEFAULT_HOURS),
  )

  const handleCloseDetail = useCallback(() => setSelected(null), [])

  return (
    <div className="list-page">
      <PageHeader compact
        title={t('admin:auditTitle')}
        description={t('admin:auditDesc')}
        meta={q.data && t('common:totalCount', { n: q.data.total.toLocaleString(i18n.language) })}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              className="px-3"
              loading={exporting === 'csv'}
              disabled={exporting !== null}
              aria-label={exporting === 'csv' ? t('admin:auditExporting') : undefined}
              onClick={() => void triggerExport('csv')}
            >
              {exporting !== 'csv' && <Download className="size-4" />}
              {t('admin:auditExportCsv')}
            </Button>
            <Button
              variant="outline"
              className="px-3"
              loading={exporting === 'json'}
              disabled={exporting !== null}
              aria-label={exporting === 'json' ? t('admin:auditExporting') : undefined}
              onClick={() => void triggerExport('json')}
            >
              {exporting !== 'json' && <Download className="size-4" />}
              {t('admin:auditExportJson')}
            </Button>
          </div>
        }
      />

      <AuditFilterBar
        search={search}
        narrow={narrow}
        actionOptions={actionOptions}
        hasAnyFilter={hasAnyFilter}
        onSubmit={submit}
        onReset={resetAll}
      />

      {exportNotice && (
        <Alert tone={exportNotice.kind === 'error' ? 'destructive' : 'info'} onClose={() => setExportNotice(null)}>
          {exportNotice.text}
        </Alert>
      )}

      {q.isError ? (
        <ErrorState message={describeError(q.error)} onRetry={() => void q.refetch()} />
      ) : q.isPending ? (
        <TableSkeleton rows={8} cols={7} dense />
      ) : rows.length === 0 ? (
        <EmptyState
          hint={t('admin:auditEmptyHint')}
          action={
            hasAnyFilter ? (
              <Button variant="outline" size="sm" onClick={resetAll}>
                <RotateCcw className="size-3.5" />
                {t('admin:auditResetFilters')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <Table dense stickyHeader aria-label={t('admin:auditTitle')} wrapperClassName="max-sm:@container">
          <THead>
            <Tr>
              <Th className="w-6" />
              {narrow ? (
                <>
                  <Th className="px-1">{t('admin:auditAction')} · {t('admin:auditTarget')}</Th>
                  <Th className="px-1">{t('admin:auditActor')} · {t('admin:auditTime')}</Th>
                </>
              ) : (
                <>
                  <Th>{t('admin:auditTime')}</Th>
                  <Th>{t('admin:auditActor')}</Th>
                  <Th>{t('admin:auditAction')}</Th>
                  <Th>{t('admin:auditTarget')}</Th>
                </>
              )}
              <Th>{t('admin:auditDetail')}</Th>
              <Th>IP</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((r) => (
              <AuditTableRow
                key={r.id}
                row={r}
                expanded={selected === r.id}
                narrow={narrow}
                detailId={detailId}
                onSelect={setSelected}
              />
            ))}
          </TBody>
        </Table>
      )}

      <Pagination {...pager} total={q.isError ? undefined : q.data?.total} />
      <AuditDetailDrawer
        row={selectedRow}
        id={detailId}
        onClose={handleCloseDetail}
        actor={selectedRow ? formatActorLabel(selectedRow, t) : ''}
        kind={selectedRow ? formatActorKind(selectedRow, t) : ''}
        onFilter={applyQuickFilter}
      />
    </div>
  )
}
