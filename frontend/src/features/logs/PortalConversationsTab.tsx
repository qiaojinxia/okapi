import { useQuery } from '@tanstack/react-query'
import { MessageSquareText, RotateCw, Search } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Drawer } from '@/components/ui/drawer'
import { Input } from '@/components/ui/input'
import { Pagination } from '@/components/ui/pagination'
import { RowExpander } from '@/components/ui/row-expander'
import { TableSkeleton } from '@/components/ui/skeleton'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table'
import { ConversationViewer } from '@/features/logs/ConversationArchiveSection'
import {
  type ArchiveSummary,
  fetchPortalConversation,
  fetchPortalConversations,
} from '@/features/logs/conversation-api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'

/// 门户「我的对话存档」列表视图（仅在站点管理员开启 `allow_user_view` 后显示，兼容 ClickHouse 与纯 PG 模式）。
export function PortalConversationsTab({ scope, keyId }: { scope: 'key' | 'user'; keyId: string }) {
  const { t, i18n } = useTranslation()
  const [searchDraft, setSearchDraft] = useState('')
  const [modelDraft, setModelDraft] = useState('')
  const [applied, setApplied] = useState({ search: '', model: '', offset: 0 })
  const [selected, setSelected] = useState<ArchiveSummary | null>(null)
  const detailId = useId()

  const query = useQuery({
    queryKey: qk.portalConversationList(scope, keyId, applied),
    queryFn: () => {
      const p = new URLSearchParams({ scope, limit: '50', offset: String(applied.offset) })
      if (scope === 'user' && keyId) p.set('api_key_id', keyId)
      if (applied.search.trim()) p.set('search', applied.search.trim())
      if (applied.model.trim()) p.set('model', applied.model.trim())
      return fetchPortalConversations(p)
    },
  })

  const detail = useQuery({
    queryKey: qk.portalConversation(selected?.request_id ?? ''),
    queryFn: () => fetchPortalConversation(selected!.request_id),
    enabled: selected !== null,
  })

  const applyFilter = () => {
    setSelected(null)
    setApplied({ search: searchDraft, model: modelDraft, offset: 0 })
  }
  const clearFilters = () => {
    setSearchDraft('')
    setModelDraft('')
    setSelected(null)
    setApplied({ search: '', model: '', offset: 0 })
  }

  const rows = query.data?.data ?? []
  const filtered = applied.search.trim() !== '' || applied.model.trim() !== ''
  const hasDraftOrFilter = filtered || searchDraft.trim() !== '' || modelDraft.trim() !== ''

  return (
    <div data-slot="portal-conversations-tab" className="list-page-section">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={t('logs:conversationSearchPlaceholder')}
          placeholder={t('logs:conversationSearchPlaceholder')}
          className="h-11 w-full sm:w-64 md:h-9"
          value={searchDraft}
          onChange={(e) => setSearchDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) applyFilter()
          }}
        />
        <Input
          aria-label={t('pricing:model')}
          placeholder={t('pricing:model')}
          className="h-11 w-full sm:w-44 md:h-9"
          value={modelDraft}
          onChange={(e) => setModelDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) applyFilter()
          }}
        />
        <Button className="h-11 px-3.5 md:h-9" onClick={applyFilter}>
          <Search className="size-4" />
          {t('common:search')}
        </Button>
        {hasDraftOrFilter && (
          <Button variant="ghost" className="h-11 px-3 md:h-9" onClick={clearFilters}>
            {t('common:clearFilters')}
          </Button>
        )}
        <Button
          variant="outline"
          className="h-11 px-3 md:h-9"
          loading={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {!query.isFetching && <RotateCw className="size-4" />}
          {t('common:refresh')}
        </Button>
      </div>

      {query.isError ? (
        <ErrorState message={describeError(query.error)} onRetry={() => void query.refetch()} />
      ) : query.isPending ? (
        <TableSkeleton dense rows={6} cols={4} />
      ) : rows.length === 0 ? (
        <EmptyState
          title={filtered ? t('common:noResults') : undefined}
          hint={filtered ? t('common:noResultsHint') : t('logs:conversationEmptyHint')}
          action={filtered ? <Button variant="outline" onClick={clearFilters}>{t('common:clearFilters')}</Button> : undefined}
        />
      ) : (
        <Table
          dense
          stickyHeader
          scrollResetKey={`${scope}:${keyId}:${applied.search}:${applied.model}:${applied.offset}`}
          aria-label={t('logs:conversationTitle')}
        >
          <THead>
            <Tr>
              <Th className="w-6" />
              <Th>{t('logs:time')}</Th>
              <Th>{t('pricing:model')}</Th>
              <Th>{t('logs:conversationPreview')}</Th>
              <Th>{t('logs:endpoint')}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((r) => (
              <Tr
                key={r.request_id}
                className="cursor-pointer"
                selected={selected?.request_id === r.request_id}
                onClick={() => setSelected(r)}
              >
                <Td className="px-1">
                  <RowExpander
                    open={selected?.request_id === r.request_id}
                    name={r.request_id}
                    controls={detailId}
                    onToggle={() => setSelected((cur) => (cur?.request_id === r.request_id ? null : r))}
                  />
                </Td>
                <Td className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                  {new Date(r.created_at).toLocaleString(i18n.language)}
                </Td>
                <Td className="font-mono text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate">{r.model}</span>
                    {r.truncated && (
                      <Badge variant="warning" className="min-h-4 px-1.5 py-0 text-[10px]">
                        {t('logs:conversationTruncated')}
                      </Badge>
                    )}
                  </div>
                </Td>
                <Td className="max-w-md">
                  <div className="truncate text-xs text-foreground">
                    {r.response_preview || r.request_preview || '—'}
                  </div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                    {r.request_id}
                  </div>
                </Td>
                <Td className="font-mono text-xs text-muted-foreground">{r.endpoint || '—'}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}

      {(rows.length > 0 || applied.offset > 0) && (
        <Pagination
          hasMore={rows.length >= 50}
          limit={50}
          offset={applied.offset}
          disabled={query.isFetching}
          onOffset={(offset) => {
            setSelected(null)
            setApplied((prev) => ({ ...prev, offset }))
          }}
        />
      )}

      {selected !== null && (
        <Drawer
          id={detailId}
          open
          onClose={() => setSelected(null)}
          size="xl"
          icon={<MessageSquareText className="h-5 w-5 text-primary" />}
          title={selected.model}
          description={selected.request_id}
          footer={
            <Button variant="ghost" onClick={() => setSelected(null)}>
              {t('common:close')}
            </Button>
          }
        >
          {detail.isPending ? (
            <div className="h-40 animate-pulse rounded-xl bg-muted/50" />
          ) : detail.isError ? (
            <ErrorState message={describeError(detail.error)} onRetry={() => void detail.refetch()} />
          ) : (
            <ConversationViewer record={detail.data.data} />
          )}
        </Drawer>
      )}
    </div>
  )
}
