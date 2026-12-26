import { useQuery } from '@tanstack/react-query'
import { apiFetch, hasStoredSession } from '@/lib/api'
import type { PermissionCode } from '@/lib/contracts.gen'
import { setMoneyDecimalPlaces } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { useMoneyDecimalPlaces } from './use-money-decimals'

export interface Me {
  user_id: number
  wallet_user_id?: number
  username?: string | null
  email?: string | null
  has_password?: boolean
  key_id: number
  key_name?: string
  key_prefix?: string
  has_web_session?: boolean
  key_limits?: { restricted: boolean; scopes?: string[] | null } | null
  group: string
  balance_micro: number
  /// 余额有效期（#1790-6）；null = 不过期。RFC3339。
  balance_expires_at: string | null
  /// 订阅池当前窗剩余（§11.28）；无订阅 / 窗口外为 0。
  subscription_remaining_micro: number
  /// 订阅池可用截止 unix 秒；0 = 无激活订阅。
  subscription_until_unix: number
  /// 1=user 10=admin 100=super_admin（对齐 new-api）。
  role: number
  /// 生效权限点；`["*"]` = 全权，空数组 = 无管理权限。
  permissions: string[]
  /// 后台配置的金额展示小数位数（0–6，缺省 2）。
  money_decimal_places?: number
  /// 站点已完整配置的在线支付网关（`alipay` / `wechat` / `epay` / `stripe`）。
  payment_gateways?: string[]
  /// 后端是否已启用 ClickHouse 统计分析库；省略时默认视为可用以兼容旧版服务端。
  stats_available?: boolean
}

/// 与后端 `console_auth::pinned_portal_key_id` 同语义：受限个人子 key 或委派团队 key 锁定为单 key 视角，
/// 不得访问主账户会话、登录记录、账本流水、订单或订阅接口。
export function isPinnedPortalKey(me?: Me | null): boolean {
  if (!me || me.key_id <= 0) return false
  return me.key_limits?.restricted === true || (me.wallet_user_id ?? me.user_id) !== me.user_id
}

export async function fetchMe(key?: string): Promise<Me> {
  const data = await apiFetch<Me>('/api/me', key ? { key } : undefined)
  if (typeof data.money_decimal_places === 'number') {
    setMoneyDecimalPlaces(data.money_decimal_places)
  }
  return data
}

export function useMe() {
  useMoneyDecimalPlaces()
  return useQuery({
    queryKey: qk.me,
    queryFn: () => fetchMe(),
    enabled: hasStoredSession(),
    staleTime: 15_000,
  })
}

/// 后端是否启用了 ClickHouse 统计库：仅当 `/api/me` 显式返回 `false` 时跳过统计查询。
export function useStatsAvailable(): boolean {
  const me = useMe()
  return me.data?.stats_available !== false
}

export type PermissionScope = 'all' | 'own' | 'denied'

/// 返回某权限点的生效范围，与后端 `AuthedKey::permission_scope` 同语义：
/// `*`、`{p}`、`{p}.all` → `'all'`；`{p}.own` → `'own'`；其余或数据未回来时 → `'denied'`。
/// 前端只用它决定**显示**，真正的拦截仍在后端——隐藏入口是体验，不是安全边界。
export function usePermissionScope(): (permission: PermissionCode) => PermissionScope {
  const me = useMe()
  const perms = me.data?.permissions
  return (permission: PermissionCode) => {
    if (perms === undefined) return 'denied'
    if (perms.includes('*') || perms.includes(permission) || perms.includes(`${permission}.all`)) {
      return 'all'
    }
    if (perms.includes(`${permission}.own`)) return 'own'
    return 'denied'
  }
}

/// 按权限点判断某个入口是否具备全量（`all`）权限。
///
/// 与后端 `AuthedKey::has_permission` 同语义（`*` / `{p}` / `{p}.all`）。
/// 收生成好的 `PermissionCode`：权限点写错在编译期就报出来，而不是让入口对自定义角色静默消失。
export function usePermission(): (permission: PermissionCode) => boolean {
  const scope = usePermissionScope()
  return (permission: PermissionCode) => scope(permission) === 'all'
}
