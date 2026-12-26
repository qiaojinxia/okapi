import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query'
import { apiFetch, getKey, hasStoredSession } from '@/lib/api'
import { qk } from '@/lib/query-keys'
import { visibleCatalog } from './use-catalog'
import { catalogParams, loadCatalogModel, loadCatalogStatistics, loadModelPage } from './paged-catalog'
import type { CatalogSearch } from './types'

export function usePagedCatalog(search: CatalogSearch) {
  const key = getKey() ?? undefined
  const signedIn = hasStoredSession()
  // 登录态切换由 registerAuthReset 清空整棵 QueryCache；此处用稳定作用域，切回目录页或翻页时可复用短缓存。
  const scope = key ? 'key' : signedIn ? 'session' : 'public'
  const mine = useQuery({
    queryKey: qk.catalogGroups(scope),
    retry: false,
    staleTime: 30_000,
    queryFn: ({ signal }) => signedIn
      ? apiFetch<{ data: Array<{ code: string }> }>('/api/me/groups', key ? { key, signal } : { signal })
      : Promise.resolve(null),
  })
  const allowed = mine.data ? new Set(mine.data.data.map((g) => g.code)) : undefined
  const params = catalogParams(search)
  const page = useQuery({
    queryKey: qk.catalogPage(scope, params),
    retry: false,
    staleTime: 30_000,
    enabled: mine.isSuccess,
    // 筛选与搜索翻页期间保留上一页卡片，避免每敲一次筛选条件就卸载整页闪出骨架屏。
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      const result = await loadModelPage(params, key, signal)
      return { ...result, ...visibleCatalog(result, allowed) }
    },
  })
  // 厂商与能力统计不依赖个人分组，与 mine 并行拉取省去一拍串行等待。
  const stats = useQuery({
    queryKey: qk.catalogStatistics(scope),
    retry: false,
    staleTime: 60_000,
    queryFn: ({ signal }) => loadCatalogStatistics(key, signal),
  })
  const ids = [...new Set([...(search.compare?.split(',') ?? []), ...(search.model ? [search.model] : [])])]
  const details = useQueries({
    queries: ids.map((id) => ({
      queryKey: qk.catalogModel(scope, id),
      retry: false,
      staleTime: 30_000,
      enabled: mine.isSuccess,
      queryFn: async ({ signal }) => {
        const result = await loadCatalogModel(id, key, signal)
        return visibleCatalog(result, allowed).models[0] ?? null
      },
    })),
  })
  const models = new Map(details.flatMap((query, i) => query.data ? [[ids[i], query.data] as const] : []))
  const missing = new Set(ids.filter((_, i) => details[i].isSuccess && details[i].data === null))
  return { page, stats, mine, details, models, missing, detailQuery: details[ids.indexOf(search.model ?? '')] }
}
