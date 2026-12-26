import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMe, usePermission } from '@/hooks/use-auth'
import { apiFetch } from '@/lib/api'
import { qk } from '@/lib/query-keys'
import { isRecord } from './setting-catalog'
import type { SettingRow } from './setting-catalog'

/// 读取单个系统配置项并自动兼容 `settings.read` 只读管理员：
/// - 等待 `/api/me` 权限就绪后再发起请求，避免首帧误判只读。
/// - 拥有 `settings.write` 时走单项接口 `GET /admin/settings/:key`（敏感字段已脱敏；保留附加元信息如 `host_timezone`）。
/// - 仅拥有 `settings.read` 时走已脱敏的列表接口 `GET /admin/settings`（复用 `qk.adminSettings` 缓存），避免 403 报错。
export interface AdminSettingPayload {
  value: unknown
  is_secret?: boolean
  configured?: boolean
}

export function useAdminSetting<T extends AdminSettingPayload = AdminSettingPayload>(
  key: string,
  options?: { retry?: boolean },
) {
  const me = useMe()
  const can = usePermission()
  const ready = me.data?.permissions !== undefined
  const canWrite = ready && can('settings.write')
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: qk.setting(key),
    enabled: ready,
    queryFn: async (): Promise<T> => {
      if (canWrite) {
        return apiFetch<T>(`/admin/settings/${key}`)
      }
      const list = await queryClient.fetchQuery({
        queryKey: qk.adminSettings,
        queryFn: () => apiFetch<{ data: SettingRow[] }>('/admin/settings'),
        staleTime: 30_000,
      })
      const rows = Array.isArray(list.data) ? list.data : []
      const row = rows.find((item) => isRecord(item) && item.key === key)
      return {
        value: row ? row.value : null,
        is_secret: row?.is_secret === true,
        configured: row?.configured === true,
      } as T
    },
    ...(options?.retry !== undefined ? { retry: options.retry } : {}),
  })
  return { ...query, canWrite }
}
