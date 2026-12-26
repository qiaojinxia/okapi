import { apiFetch, ApiError } from '@/lib/api'

/// 选择器要的是完整目录，与列表页的分页无关：先按接口缺省取第一页（不带 total 的老接口一次就回全部），
/// 不够再按 200 一页翻到 total 为止。后端忽略 offset（翻回重复的行）、给出不合法的 total、或还没到 total
/// 就回了空页时报错，而不是死循环或静默交出重复 / 残缺的目录。
/// `base` 可以自带查询串（`/admin/channels?status=1`），翻页参数接在后面。
const PARALLEL_PAGES = 4

export async function loadAll<T>(base: string, id: (row: T) => string | number): Promise<T[]> {
  const data: T[] = []
  const seen = new Set<string | number>()
  const join = base.includes('?') ? '&' : '?'
  const appendPage = (rows: T[]) => {
    for (const row of rows) {
      const key = id(row)
      if (seen.has(key)) throw new ApiError(502, 'internal_error')
      seen.add(key)
      data.push(row)
    }
  }
  const first = await apiFetch<{ data: T[]; total?: number }>(base)
  let total = first.total
  if (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) {
    throw new ApiError(502, 'internal_error')
  }
  appendPage(first.data)
  if (total === undefined || data.length >= total) return data
  if (first.data.length === 0) throw new ApiError(502, 'internal_error')

  // 后续页按固定 limit=200 分波并发拉取（最多 4 并发），消除 1,000+ 行目录的串行瀑布
  const pageSize = 200
  const offsets: number[] = []
  for (let offset = data.length; offset < total; offset += pageSize) {
    offsets.push(offset)
  }
  for (let i = 0; i < offsets.length; i += PARALLEL_PAGES) {
    const slice = offsets.slice(i, i + PARALLEL_PAGES)
    const pages = await Promise.all(
      slice.map((offset) => apiFetch<{ data: T[]; total?: number }>(`${base}${join}limit=${pageSize}&offset=${offset}`)),
    )
    for (const page of pages) {
      if (page.total !== undefined && (!Number.isSafeInteger(page.total) || page.total < 0)) {
        throw new ApiError(502, 'internal_error')
      }
      total = page.total ?? total
      appendPage(page.data)
      if (data.length >= total) return data
      if (page.data.length === 0) throw new ApiError(502, 'internal_error')
    }
  }
  // 期间若总数增长，沿用严格串行补拉剩余页
  while (data.length < total) {
    const page = await apiFetch<{ data: T[]; total?: number }>(`${base}${join}limit=${pageSize}&offset=${data.length}`)
    total = page.total ?? total
    if (!Number.isSafeInteger(total) || total < 0) throw new ApiError(502, 'internal_error')
    appendPage(page.data)
    if (data.length >= total) return data
    if (page.data.length === 0) throw new ApiError(502, 'internal_error')
  }
  return data
}
