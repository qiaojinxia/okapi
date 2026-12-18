import { useQuery } from '@tanstack/react-query'
import { apiFetch, getKey } from '@/lib/api'
import type { PermissionCode } from '@/lib/contracts.gen'
import { setMoneyDecimalPlaces } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { useMoneyDecimalPlaces } from './use-money-decimals'

export interface Me {
  user_id: number
  wallet_user_id?: number
  username?: string | null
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
}

export function useMe() {
  useMoneyDecimalPlaces()
  return useQuery({
    queryKey: qk.me,
    queryFn: async () => {
      const data = await apiFetch<Me>('/api/me')
      if (typeof data.money_decimal_places === 'number') {
        setMoneyDecimalPlaces(data.money_decimal_places)
      }
      return data
    },
    enabled: getKey() !== null,
    staleTime: 15_000,
  })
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
