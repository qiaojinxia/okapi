use crate::error::StoreError;
use chrono::{DateTime, Utc};
use sqlx::PgPool;

/// 资源权限范围（IMPLEMENTATION §6.2 own/all）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermScope {
    /// 全部资源。
    All,
    /// 仅属主资源（owner_id = 本人）。
    Own,
    /// 无权限。
    Denied,
}

/// 鉴权命中的 key 元数据（网关鉴权缓存的值对象；序列化进 Redis auth:key:*）。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AuthedKey {
    pub key_id: i64,
    pub user_id: i64,
    pub key_status: i16,
    /// Deliberately required in cached JSON: pre-budget auth entries must be reloaded.
    pub quota_limited: bool,
    pub user_status: i16,
    /// 1=user 10=admin 100=super_admin（对齐 new-api）。
    pub role: i16,
    /// 自定义子角色的权限点集合（admin_roles.permissions）；
    /// None = 未绑定自定义角色（admin 默认全权，对齐 new-api 迁移习惯）。
    pub permissions: Option<Vec<String>>,
    /// 有序池列表：`api_keys.pool_override`（只此一池）> 生效分组的 `price_group_pools`（按 position）>
    /// `["default"]`。请求某型号时取第一个登记了它的池作主池（用它的调度策略），其后依次兜底。
    /// 鉴权缓存里必须带：旧格式的缓存条目缺它就反序列化失败、回库重载。
    pub pools: Vec<String>,
    /// 生效定价分组：key 分组覆盖 > 用户最高优先级组 > 默认组。
    pub group_code: String,
    /// 生效分组的每用户分钟 / 小时请求上限（`price_groups.rpm_limit / rph_limit`，§11.32）；
    /// 随鉴权缓存下发，热路径不查库。None = 不限。
    #[serde(default)]
    pub group_rpm_limit: Option<i32>,
    #[serde(default)]
    pub group_rph_limit: Option<i32>,
    /// users.price_multiplier × 1e6（定点，避免浮点穿透计费路径）。
    pub multiplier_scaled: i64,
    pub rpm_limit: Option<i32>,
    pub tpm_limit: Option<i32>,
    pub rpd_limit: Option<i32>,
    /// key 级每日 Token 上限（与 `api_keys.daily_token_limit` 对齐；None = 不限）。
    #[serde(default)]
    pub daily_token_limit: Option<i64>,
    /// key 级每日消费上限（micro-USD，UTC 自然日；None = 不限）。
    #[serde(default)]
    pub daily_quota_micro: Option<i64>,
    /// key 级每月消费上限（micro-USD，UTC 自然月；None = 不限）。
    #[serde(default)]
    pub monthly_quota_micro: Option<i64>,
    pub max_concurrency: Option<i32>,
    pub model_allowlist: Option<serde_json::Value>,
    /// key 级 IP 白名单（地址或 CIDR 字符串；None/空 = 不限）。此前列在库里、网关从不读。
    #[serde(default)]
    pub ip_allowlist: Option<Vec<String>>,
    /// key 级能力作用域白名单（None/空 = 不限；值域见 `okapi_api::permissions::API_KEY_SCOPES`）。
    #[serde(default)]
    pub scopes: Option<Vec<String>>,
    pub expires_at: Option<DateTime<Utc>>,
    /// 团 key：归属成员（分账与限额锚点；None = 非团 key）。
    pub member_user_id: Option<i64>,
    /// 成员月度限额（micro；None = 不限或非团 key）。
    pub member_monthly_limit_micro: Option<i64>,
    /// 登录 key（网页登录经 /auth/session-key 换来）所属会话 sid 的 sha256 十六进制；None = 普通 key。
    /// 登录 key 只在请求带着这条会话的 cookie、且会话仍有效时可用（gateway::auth 校验）。
    #[serde(default)]
    pub session_hash: Option<String>,
    /// 该 key 是否被单独覆盖了定价分组（`api_keys.group_override IS NOT NULL`）。
    #[serde(default)]
    pub has_group_override: bool,
    /// 该 key 是否被单独钉住了渠道池（`api_keys.pool_override IS NOT NULL`）。
    #[serde(default)]
    pub has_pool_override: bool,
}

impl AuthedKey {
    /// Acting identity is independent of the shared billing wallet.
    #[must_use]
    pub fn actor_user_id(&self) -> i64 {
        self.member_user_id.unwrap_or(self.user_id)
    }
    #[must_use]
    pub fn is_usable(&self, now: DateTime<Utc>) -> bool {
        self.key_status == 1 && self.user_status == 1 && self.expires_at.is_none_or(|at| at > now)
    }

    /// 管理面身份：admin(10)/super_admin(100)。
    #[must_use]
    pub fn is_admin(&self) -> bool {
        self.role >= 10
    }

    /// 权限点检查（IMPLEMENTATION §6.2）：
    /// super_admin 全通过；admin 未绑定自定义角色 = 全权；
    /// 绑定自定义角色 = 集合内命中（支持 `*` 通配全权点）。普通用户一律拒绝。
    #[must_use]
    pub fn has_permission(&self, permission: &str) -> bool {
        self.permission_scope(permission) == PermScope::All
    }

    /// 带资源范围的权限判定（#6267）：`{base}` 与 `{base}.all` = 全部资源，`{base}.own` = 仅属主资源。
    #[must_use]
    pub fn permission_scope(&self, base: &str) -> PermScope {
        if self.role >= 100 {
            return PermScope::All;
        }
        if self.role < 10 {
            return PermScope::Denied;
        }
        match &self.permissions {
            None => PermScope::All,
            Some(points) => {
                if points
                    .iter()
                    .any(|p| p == "*" || p == base || p.strip_suffix(".all") == Some(base))
                {
                    PermScope::All
                } else if points.iter().any(|p| p.strip_suffix(".own") == Some(base)) {
                    PermScope::Own
                } else {
                    PermScope::Denied
                }
            }
        }
    }

    /// 有序池链（去重，空列表按只有 default 处理）。候选查询与 custom_pass 点查都吃这个；
    /// 按型号挑主池的选路见 `okapi_engine::candidates::serving_chain`。
    #[must_use]
    pub fn pool_chain(&self) -> Vec<&str> {
        let mut chain: Vec<&str> = Vec::with_capacity(self.pools.len().max(1));
        for pool in &self.pools {
            if !chain.contains(&pool.as_str()) {
                chain.push(pool);
            }
        }
        if chain.is_empty() {
            chain.push(crate::channels::DEFAULT_POOL);
        }
        chain
    }

    /// IP 白名单检查：未配置 / 空清单 = 不限；配置了则来源 IP 必须命中，
    /// 拿不到来源 IP 一律拒绝（fail-closed：既然配了白名单，"不知道从哪来"就是不在名单上）。
    #[must_use]
    pub fn allows_ip(&self, ip: Option<std::net::IpAddr>) -> bool {
        match self.ip_allowlist.as_deref() {
            None | Some([]) => true,
            Some(list) => ip.is_some_and(|ip| crate::netmatch::allowed(list, ip)),
        }
    }

    /// 是否带有任一访问或配额限制（受限子 key 不得在无主账户 Web 会话时自我放宽或删改同账户其他 key）。
    #[must_use]
    pub fn is_restricted(&self) -> bool {
        self.quota_limited
            || self.daily_quota_micro.is_some()
            || self.monthly_quota_micro.is_some()
            || self.model_allowlist.is_some()
            || self.expires_at.is_some()
            || self.ip_allowlist.is_some()
            || self.rpm_limit.is_some()
            || self.tpm_limit.is_some()
            || self.rpd_limit.is_some()
            || self.daily_token_limit.is_some()
            || self.max_concurrency.is_some()
            || self.scopes.as_deref().is_some_and(|list| !list.is_empty())
            || self.has_group_override
            || self.has_pool_override
    }

    /// 能力作用域检查：未配置 / 空数组 = 不限；配置了则目标作用域必须命中（`*` 通配）。
    #[must_use]
    pub fn allows_scope(&self, scope: &str) -> bool {
        match self.scopes.as_deref() {
            None | Some([]) => true,
            Some(list) => list.iter().any(|item| item == "*" || item == scope),
        }
    }

    /// 模型白名单检查（null = 不限；条目支持精确名与 `*` 通配，例如 `claude-*`、`*-mini`）。
    #[must_use]
    pub fn allows_model(&self, model: &str) -> bool {
        match &self.model_allowlist {
            None => true,
            Some(list) => list.as_array().is_some_and(|items| {
                items
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .any(|pattern| wildcard_match(pattern, model))
            }),
        }
    }
}

/// 线性两指针 `*` 通配匹配（无正则回溯，与 `model_aliases` 同一 `*` 语义）。
fn wildcard_match(pattern: &str, text: &str) -> bool {
    let (p, t) = (pattern.as_bytes(), text.as_bytes());
    let (mut pi, mut ti) = (0, 0);
    let (mut star_p, mut star_t) = (None, 0);
    while ti < t.len() {
        if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star_p = Some(pi);
            pi += 1;
            star_t = ti;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

#[derive(sqlx::FromRow)]
struct KeyIdentityRow {
    key_id: i64,
    user_id: i64,
    key_status: i16,
    quota_limited: bool,
    session_hash: Option<String>,
    user_status: i16,
    role: i16,
    admin_permissions: Option<serde_json::Value>,
    multiplier_scaled: i64,
    rpm_limit: Option<i32>,
    tpm_limit: Option<i32>,
    rpd_limit: Option<i32>,
    daily_token_limit: Option<i64>,
    daily_quota_micro: Option<i64>,
    monthly_quota_micro: Option<i64>,
    max_concurrency: Option<i32>,
    model_allowlist: Option<serde_json::Value>,
    ip_allowlist: Option<serde_json::Value>,
    scopes: Option<serde_json::Value>,
    expires_at: Option<DateTime<Utc>>,
    member_user_id: Option<i64>,
    member_monthly_limit_micro: Option<i64>,
    member_status: Option<i16>,
    member_role: Option<i16>,
    member_admin_permissions: Option<serde_json::Value>,
    group_code: String,
    group_rpm_limit: Option<i32>,
    group_rph_limit: Option<i32>,
    pools: Vec<String>,
    has_group_override: bool,
    has_pool_override: bool,
}

/// 按 key 哈希查找（SHA-256 hex；明文不落库）。
#[allow(clippy::too_many_lines)] // One joined identity snapshot, including delegated team ownership.
pub async fn find_key_by_hash(
    pool: &PgPool,
    key_hash: &str,
) -> Result<Option<AuthedKey>, StoreError> {
    // 用 CTE 先定生效分组，再由它推出池列表：池默认跟随生效定价分组，
    // 这样"改分组"同时改价与改可用上游，符合直觉；key 可用 pool_override 单独钉住一个池。
    // 合并 api_keys 全部字段与团队成员身份到单条 SQL，避免缓存未命中时额外 1–2 趟 PG 往返。
    let row = sqlx::query_as::<_, KeyIdentityRow>(
        r"
        WITH resolved AS (
            SELECT k.id AS key_id,
                   k.user_id,
                   k.status AS key_status,
                   (k.quota_mode = 1) AS quota_limited,
                   k.session_hash,
                   u.status AS user_status,
                   u.role,
                   ar.permissions AS admin_permissions,
                   (u.price_multiplier * 1000000)::bigint AS multiplier_scaled,
                   k.rpm_limit, k.tpm_limit, k.rpd_limit,
                   k.daily_token_limit, k.daily_quota_micro, k.monthly_quota_micro,
                   k.max_concurrency,
                   k.model_allowlist,
                   k.ip_allowlist,
                   k.scopes,
                   k.expires_at,
                   k.member_user_id,
                   k.group_override,
                   k.pool_override,
                   tm.monthly_spend_limit_micro AS member_monthly_limit_micro,
                   mu.status AS member_status,
                   mu.role AS member_role,
                   mar.permissions AS member_admin_permissions,
                   COALESCE(
                       k.group_override,
                       (SELECT ug.group_code FROM user_groups ug
                         WHERE ug.user_id = u.id ORDER BY ug.priority DESC, ug.group_code LIMIT 1),
                       (SELECT pg2.group_code FROM price_groups pg2 WHERE pg2.is_default
                         ORDER BY pg2.group_code LIMIT 1),
                       'default'
                   ) AS group_code
            FROM api_keys k
            JOIN users u ON u.id = k.user_id
            LEFT JOIN admin_roles ar ON ar.id = u.admin_role_id
            LEFT JOIN team_members tm
                   ON tm.team_user_id = k.user_id AND tm.member_user_id = k.member_user_id
            LEFT JOIN users mu ON mu.id = tm.member_user_id AND mu.deleted_at IS NULL
            LEFT JOIN admin_roles mar ON mar.id = mu.admin_role_id
            WHERE k.key_hash = $1 AND k.deleted_at IS NULL AND u.deleted_at IS NULL
        )
        SELECT r.key_id,
               r.user_id,
               r.key_status,
               r.quota_limited,
               r.session_hash,
               r.user_status,
               r.role,
               r.admin_permissions,
               r.multiplier_scaled,
               r.rpm_limit, r.tpm_limit, r.rpd_limit,
               r.daily_token_limit, r.daily_quota_micro, r.monthly_quota_micro,
               r.max_concurrency,
               r.model_allowlist,
               r.ip_allowlist,
               r.scopes,
               r.expires_at,
               r.member_user_id,
               r.member_monthly_limit_micro,
               r.member_status,
               r.member_role,
               r.member_admin_permissions,
               r.group_code,
               pg.rpm_limit AS group_rpm_limit,
               pg.rph_limit AS group_rph_limit,
               CASE WHEN r.pool_override IS NOT NULL THEN ARRAY[r.pool_override::text]
                    ELSE COALESCE(
                        (SELECT array_agg(gp.pool_code::text ORDER BY gp.position)
                           FROM price_group_pools gp WHERE gp.group_code = r.group_code),
                        ARRAY['default'])
               END AS pools,
               (r.group_override IS NOT NULL) AS has_group_override,
               (r.pool_override IS NOT NULL) AS has_pool_override
        FROM resolved r
        LEFT JOIN price_groups pg ON pg.group_code = r.group_code
        ",
    )
    .bind(key_hash)
    .fetch_optional(pool)
    .await?;

    let Some(r) = row else {
        return Ok(None);
    };
    let scopes = parse_policy(r.scopes)?;
    // Team keys authenticate the member as well as the wallet. Removing a
    // membership or banning its user must disable their delegated credentials.
    let (member_status, role, policy) = if r.member_user_id.is_some() {
        let (Some(status), Some(role)) = (r.member_status, r.member_role) else {
            return Ok(None);
        };
        (status, role, r.member_admin_permissions)
    } else {
        (1, r.role, r.admin_permissions)
    };
    let actor_id = r.member_user_id.unwrap_or(r.user_id);
    let permissions = resolve_actor_permissions(pool, actor_id, role, policy).await?;
    Ok(Some(AuthedKey {
        key_id: r.key_id,
        quota_limited: r.quota_limited,
        user_id: r.user_id,
        key_status: r.key_status,
        user_status: if member_status == 1 {
            r.user_status
        } else {
            member_status
        },
        role,
        permissions,
        pools: r.pools,
        group_code: r.group_code,
        group_rpm_limit: r.group_rpm_limit,
        group_rph_limit: r.group_rph_limit,
        multiplier_scaled: r.multiplier_scaled,
        rpm_limit: r.rpm_limit,
        tpm_limit: r.tpm_limit,
        rpd_limit: r.rpd_limit,
        daily_token_limit: r.daily_token_limit,
        daily_quota_micro: r.daily_quota_micro,
        monthly_quota_micro: r.monthly_quota_micro,
        max_concurrency: r.max_concurrency,
        model_allowlist: r.model_allowlist,
        ip_allowlist: parse_policy(r.ip_allowlist)?,
        scopes,
        expires_at: r.expires_at,
        member_user_id: r.member_user_id,
        member_monthly_limit_micro: r.member_monthly_limit_micro,
        session_hash: r.session_hash,
        has_group_override: r.has_group_override,
        has_pool_override: r.has_pool_override,
    }))
}

/// 为已验证的浏览器 `HttpOnly` 会话用户构造控制面 `AuthedKey`（`key_id = 0`，不对应任何 API key）。
pub async fn find_user_session_actor(
    pool: &PgPool,
    user_id: i64,
    session_hash: String,
) -> Result<Option<AuthedKey>, StoreError> {
    type Row = (
        i64,
        i16,
        i16,
        Option<serde_json::Value>,
        i64,
        String,
        Option<i32>,
        Option<i32>,
        Vec<String>,
    );
    let row: Option<Row> = sqlx::query_as(
        r"
        WITH resolved AS (
            SELECT u.id AS user_id,
                   u.status AS user_status,
                   u.role,
                   ar.permissions AS admin_permissions,
                   (u.price_multiplier * 1000000)::bigint AS multiplier_scaled,
                   COALESCE(
                       (SELECT ug.group_code FROM user_groups ug
                         WHERE ug.user_id = u.id ORDER BY ug.priority DESC, ug.group_code LIMIT 1),
                       (SELECT pg2.group_code FROM price_groups pg2 WHERE pg2.is_default
                         ORDER BY pg2.group_code LIMIT 1),
                       'default'
                   ) AS group_code
            FROM users u
            LEFT JOIN admin_roles ar ON ar.id = u.admin_role_id
            WHERE u.id = $1 AND u.deleted_at IS NULL
        )
        SELECT r.user_id,
               r.user_status,
               r.role,
               r.admin_permissions,
               r.multiplier_scaled,
               r.group_code,
               pg.rpm_limit,
               pg.rph_limit,
               COALESCE(
                   (SELECT array_agg(gp.pool_code::text ORDER BY gp.position)
                      FROM price_group_pools gp WHERE gp.group_code = r.group_code),
                   ARRAY['default']) AS pools
        FROM resolved r
        LEFT JOIN price_groups pg ON pg.group_code = r.group_code
        ",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?;

    let Some(r) = row else {
        return Ok(None);
    };
    let permissions = resolve_actor_permissions(pool, r.0, r.2, r.3).await?;
    Ok(Some(AuthedKey {
        key_id: 0,
        quota_limited: false,
        user_id: r.0,
        key_status: 1,
        user_status: r.1,
        role: r.2,
        permissions,
        multiplier_scaled: r.4,
        group_code: r.5,
        group_rpm_limit: r.6,
        group_rph_limit: r.7,
        pools: r.8,
        rpm_limit: None,
        tpm_limit: None,
        rpd_limit: None,
        daily_token_limit: None,
        daily_quota_micro: None,
        monthly_quota_micro: None,
        max_concurrency: None,
        model_allowlist: None,
        ip_allowlist: None,
        scopes: None,
        expires_at: None,
        member_user_id: None,
        member_monthly_limit_micro: None,
        session_hash: Some(session_hash),
        has_group_override: false,
        has_pool_override: false,
    }))
}

/// 列出指定用户拥有或作为团队成员持有的全部活跃 API key 哈希，供单用户局部失效鉴权缓存使用。
pub async fn user_key_hashes(pool: &PgPool, user_id: i64) -> Result<Vec<String>, StoreError> {
    let hashes: Vec<String> = sqlx::query_scalar(
        "SELECT key_hash FROM api_keys
         WHERE (user_id = $1 OR member_user_id = $1) AND deleted_at IS NULL",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    Ok(hashes)
}

/// 列出某团队下指定成员的全部活跃团密钥哈希，避免调限额/成员变更触发全站 `auth_flush`。
pub async fn team_member_key_hashes(
    pool: &PgPool,
    team_id: i64,
    member_user_id: i64,
) -> Result<Vec<String>, StoreError> {
    let hashes: Vec<String> = sqlx::query_scalar(
        "SELECT key_hash FROM api_keys
         WHERE user_id = $1 AND member_user_id = $2 AND deleted_at IS NULL",
    )
    .bind(team_id)
    .bind(member_user_id)
    .fetch_all(pool)
    .await?;
    Ok(hashes)
}

/// 合并 `user_admin_roles` 与遗留 `users.admin_role_id` 指向的所有自定义角色权限（去重并集）。
/// 普通用户（且未挂遗留角色）与 `super_admin` 跳过额外查询，不增加数据面热路径开销。
async fn resolve_actor_permissions(
    pool: &PgPool,
    user_id: i64,
    role: i16,
    legacy_policy: Option<serde_json::Value>,
) -> Result<Option<Vec<String>>, StoreError> {
    if role >= 100 || (role < 10 && legacy_policy.is_none()) {
        return Ok(None);
    }
    let rows: Vec<serde_json::Value> = sqlx::query_scalar(
        "SELECT ar.permissions
         FROM admin_roles ar
         WHERE ar.id IN (
             SELECT uar.admin_role_id FROM user_admin_roles uar WHERE uar.user_id = $1
             UNION
             SELECT u.admin_role_id FROM users u
              WHERE u.id = $1 AND u.admin_role_id IS NOT NULL
         )
         ORDER BY ar.id",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    if rows.is_empty() {
        return Ok(None);
    }
    let mut merged = Vec::new();
    for raw in rows {
        if let Some(points) = parse_policy(Some(raw))? {
            for point in points {
                if !merged.contains(&point) {
                    merged.push(point);
                }
            }
        }
    }
    Ok(Some(merged))
}

fn parse_policy(value: Option<serde_json::Value>) -> Result<Option<Vec<String>>, StoreError> {
    value
        .map(serde_json::from_value::<Vec<String>>)
        .transpose()
        .map_err(|_| StoreError::InvalidData("auth_policy_invalid"))
}

#[cfg(test)]
mod scope_tests {
    use super::*;
    #[test]
    fn corrupt_ip_and_permission_policies_fail_closed() {
        for policy in [
            serde_json::json!("broken"),
            serde_json::json!(["valid", 7]),
            serde_json::json!({}),
        ] {
            assert!(parse_policy(Some(policy)).is_err());
        }
        assert_eq!(
            parse_policy(Some(serde_json::json!([]))).unwrap(),
            Some(vec![])
        );
    }
    #[test]
    fn own_scope_does_not_authorize_global_operations() {
        let key:AuthedKey=serde_json::from_value(serde_json::json!({"key_id":1,"user_id":1,"key_status":1,"quota_limited":false,"user_status":1,"role":10,"permissions":["channel.write.own"],"group_code":"default","pools":["default"],"multiplier_scaled":1_000_000})).unwrap();
        assert_eq!(key.permission_scope("channel.write"), PermScope::Own);
        assert!(!key.has_permission("channel.write"));
    }

    #[test]
    fn all_suffix_and_wildcard_grant_full_scope() {
        let make = |role: i16, perms: serde_json::Value| -> AuthedKey {
            serde_json::from_value(serde_json::json!({
                "key_id": 1, "user_id": 1, "key_status": 1, "quota_limited": false,
                "user_status": 1, "role": role, "permissions": perms,
                "group_code": "default", "pools": ["default"], "multiplier_scaled": 1_000_000
            }))
            .unwrap()
        };
        let all_key = make(10, serde_json::json!(["channel.write.all"]));
        assert_eq!(all_key.permission_scope("channel.write"), PermScope::All);
        assert!(all_key.has_permission("channel.write"));
        assert_eq!(all_key.permission_scope("channel.read"), PermScope::Denied);

        let mixed = make(
            10,
            serde_json::json!(["channel.write.own", "channel.write.all"]),
        );
        assert_eq!(mixed.permission_scope("channel.write"), PermScope::All);

        let wildcard = make(10, serde_json::json!(["*"]));
        assert_eq!(wildcard.permission_scope("channel.write"), PermScope::All);

        let user = make(1, serde_json::json!(["channel.write.all", "*"]));
        assert_eq!(user.permission_scope("channel.write"), PermScope::Denied);
    }

    #[test]
    fn allows_model_supports_exact_and_wildcard_patterns() {
        let mut key: AuthedKey = serde_json::from_value(serde_json::json!({
            "key_id": 1, "user_id": 1, "key_status": 1, "quota_limited": false,
            "user_status": 1, "role": 1, "group_code": "default", "pools": ["default"], "multiplier_scaled": 1_000_000,
            "model_allowlist": ["claude-*", "*-mini", "gemini-2.5-*-flash", "gpt-4o"]
        }))
        .unwrap();
        assert!(key.allows_model("claude-sonnet-4-5"));
        assert!(key.allows_model("claude-"));
        assert!(key.allows_model("gpt-4o-mini"));
        assert!(key.allows_model("gemini-2.5-pro-flash"));
        assert!(key.allows_model("gpt-4o"));
        assert!(!key.allows_model("gpt-4o-2024-08-06"));
        assert!(!key.allows_model("o3-pro"));
        key.model_allowlist = Some(serde_json::json!([]));
        assert!(!key.allows_model("gpt-4o"));
        key.model_allowlist = None;
        assert!(key.allows_model("anything"));
    }

    #[test]
    fn is_restricted_detects_rate_and_token_limits() {
        let mut key: AuthedKey = serde_json::from_value(serde_json::json!({
            "key_id": 1, "user_id": 1, "key_status": 1, "quota_limited": false,
            "user_status": 1, "role": 1, "group_code": "default", "pools": ["default"], "multiplier_scaled": 1_000_000
        }))
        .unwrap();
        assert!(!key.is_restricted());
        key.daily_token_limit = Some(100_000);
        assert!(key.is_restricted());
        key.daily_token_limit = None;
        key.rpm_limit = Some(10);
        assert!(key.is_restricted());
        key.rpm_limit = None;
        key.scopes = Some(vec!["chat".into()]);
        assert!(key.is_restricted());
        assert!(key.allows_scope("chat"));
        assert!(!key.allows_scope("images"));
        key.scopes = Some(vec!["*".into()]);
        assert!(key.allows_scope("images"));
        key.scopes = Some(vec![]);
        assert!(!key.is_restricted());
        assert!(key.allows_scope("images"));
    }
}
