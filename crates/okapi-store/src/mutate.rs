//! 管理面变更操作：更新 / 删除 / 批量（补齐 CRUD 的 U 与 D，IMPLEMENTATION §11.6）。
//!
//! 删除策略分两类，取舍依据是"账本可解释性"：
//! - **软删**（channels / api_keys / users）：billing_records 引用这些 id，硬删会让历史
//!   账单失去可解释性，故走 `deleted_at` 并同步停用从属资源；
//! - **配置类硬删**（models / groups / plans / roles / rules）：纯配置无账本引用，但删除前
//!   做占用检查，被引用时返回 `Conflict` 让管理端先解绑——不静默级联，避免用户
//!   悄悄掉回默认组导致计费口径突变。
//!
//! 定价类变更后须发布新 epoch 才生效（PriceBook 是编译期快照），由 console 层提示。

use crate::error::StoreError;
use sqlx::PgPool;

/// 软删渠道（同时停用其下 key，避免调度器取到孤儿 key）。
pub async fn delete_channel(pool: &PgPool, channel_id: i64) -> Result<bool, StoreError> {
    let mut tx = pool.begin().await?;
    let affected = sqlx::query!(
        r#"UPDATE channels SET deleted_at = now(), status = 2, updated_at = now()
           WHERE id = $1 AND deleted_at IS NULL"#,
        channel_id
    )
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if affected > 0 {
        sqlx::query!(
            r#"UPDATE channel_keys SET status = 2 WHERE channel_id = $1"#,
            channel_id
        )
        .execute(&mut *tx)
        .await?;
        // 释放被删除渠道占用的固定出口槽位，及时补位处于排队态的 pinned key
        crate::egress::reconcile(&mut tx).await?;
    }
    tx.commit().await?;
    Ok(affected > 0)
}

/// 过滤出仍存在且未软删的渠道 ID（批量操作落库前做存在性校验）。
pub async fn existing_channel_ids(pool: &PgPool, ids: &[i64]) -> Result<Vec<i64>, StoreError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    Ok(
        sqlx::query_scalar("SELECT id FROM channels WHERE id = ANY($1) AND deleted_at IS NULL")
            .bind(ids)
            .fetch_all(pool)
            .await?,
    )
}

/// 批量改渠道状态（1=启用 2=停用）；返回影响行数。
pub async fn batch_set_channel_status(
    pool: &PgPool,
    ids: &[i64],
    status: i16,
) -> Result<u64, StoreError> {
    if ids.is_empty() {
        return Ok(0);
    }
    Ok(sqlx::query!(
        r#"UPDATE channels SET status = $2, updated_at = now()
           WHERE id = ANY($1) AND deleted_at IS NULL"#,
        ids,
        status
    )
    .execute(pool)
    .await?
    .rows_affected())
}

/// 批量软删渠道。
pub async fn batch_delete_channels(pool: &PgPool, ids: &[i64]) -> Result<u64, StoreError> {
    if ids.is_empty() {
        return Ok(0);
    }
    let mut tx = pool.begin().await?;
    let affected = sqlx::query!(
        r#"UPDATE channels SET deleted_at = now(), status = 2, updated_at = now()
           WHERE id = ANY($1) AND deleted_at IS NULL"#,
        ids
    )
    .execute(&mut *tx)
    .await?
    .rows_affected();
    // 只停用这次真正删掉的渠道的 key（deleted_at 是本事务的 now()）：已软删的渠道当时就停过了，
    // 这里再动它们等于改写没被这次操作碰到的行，与单删的 affected > 0 门控也不同口径
    sqlx::query(
        "UPDATE channel_keys SET status = 2
         WHERE channel_id IN (SELECT id FROM channels WHERE id = ANY($1) AND deleted_at = now())",
    )
    .bind(ids)
    .execute(&mut *tx)
    .await?;
    if affected > 0 {
        crate::egress::reconcile(&mut tx).await?;
    }
    tx.commit().await?;
    Ok(affected)
}

/// 批量解除渠道的临时冷却（限流 3 / 配额 4 / 带冷却期的临时禁用 2），不动手工停用（无冷却期 2）、
/// 人工封禁（5）与凭证失效（6）；同时返回目标渠道全部 key 与声明模型供调用方清理 Redis 模型短冷却。
pub async fn batch_clear_channel_cooldown(
    pool: &PgPool,
    ids: &[i64],
) -> Result<(u64, Vec<(i64, Vec<String>)>), StoreError> {
    if ids.is_empty() {
        return Ok((0, Vec::new()));
    }
    let affected = sqlx::query(
        r"UPDATE channel_keys
          SET status = 1, cooldown_until = NULL, failed_count = 0, last_error = NULL, updated_at = now()
          WHERE channel_id = ANY($1)
            AND channel_id IN (SELECT id FROM channels WHERE id = ANY($1) AND deleted_at IS NULL)
            AND (status IN (3, 4) OR (status = 2 AND cooldown_until IS NOT NULL) OR cooldown_until IS NOT NULL)",
    )
    .bind(ids)
    .execute(pool)
    .await?
    .rows_affected();
    let rows: Vec<(i64, serde_json::Value)> = sqlx::query_as(
        r"SELECT ck.id, c.models
          FROM channel_keys ck
          JOIN channels c ON c.id = ck.channel_id
          WHERE c.id = ANY($1) AND c.deleted_at IS NULL",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    let keys = rows
        .into_iter()
        .map(|(kid, models)| {
            let list = models
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            (kid, list)
        })
        .collect();
    Ok((affected, keys))
}

/// 批量给渠道追加模型（保序去重，单事务 UNNEST 回写）。返回命中的未删渠道数。
pub async fn batch_add_channel_models(
    pool: &PgPool,
    ids: &[i64],
    models: &[String],
) -> Result<u64, StoreError> {
    if ids.is_empty() || models.is_empty() {
        return Ok(0);
    }
    let mut tx = pool.begin().await?;
    let rows: Vec<(i64, serde_json::Value)> = sqlx::query_as(
        "SELECT id, models FROM channels WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY id FOR UPDATE",
    )
    .bind(ids)
    .fetch_all(&mut *tx)
    .await?;
    if rows.is_empty() {
        tx.rollback().await?;
        return Ok(0);
    }
    let mut update_ids = Vec::with_capacity(rows.len());
    let mut update_models = Vec::with_capacity(rows.len());
    for (cid, raw) in &rows {
        let mut current: Vec<String> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let mut changed = false;
        for model in models {
            if !current.iter().any(|existing| existing == model) {
                current.push(model.clone());
                changed = true;
            }
        }
        if changed {
            update_ids.push(*cid);
            update_models.push(serde_json::json!(current));
        }
    }
    if !update_ids.is_empty() {
        sqlx::query(
            "UPDATE channels AS c
             SET models = u.models, updated_at = now()
             FROM UNNEST($1::bigint[], $2::jsonb[]) AS u(id, models)
             WHERE c.id = u.id",
        )
        .bind(&update_ids)
        .bind(&update_models)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(rows.len() as u64)
}

/// 批量从渠道移除指定模型（单事务 UNNEST 回写）。返回命中的未删渠道数。
pub async fn batch_remove_channel_models(
    pool: &PgPool,
    ids: &[i64],
    models: &[String],
) -> Result<u64, StoreError> {
    if ids.is_empty() || models.is_empty() {
        return Ok(0);
    }
    let mut tx = pool.begin().await?;
    let rows: Vec<(i64, serde_json::Value)> = sqlx::query_as(
        "SELECT id, models FROM channels WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY id FOR UPDATE",
    )
    .bind(ids)
    .fetch_all(&mut *tx)
    .await?;
    if rows.is_empty() {
        tx.rollback().await?;
        return Ok(0);
    }
    let mut update_ids = Vec::with_capacity(rows.len());
    let mut update_models = Vec::with_capacity(rows.len());
    for (cid, raw) in &rows {
        let current: Vec<String> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let next: Vec<String> = current
            .iter()
            .filter(|existing| !models.iter().any(|target| target == *existing))
            .cloned()
            .collect();
        if next.len() != current.len() {
            update_ids.push(*cid);
            update_models.push(serde_json::json!(next));
        }
    }
    if !update_ids.is_empty() {
        sqlx::query(
            "UPDATE channels AS c
             SET models = u.models, updated_at = now()
             FROM UNNEST($1::bigint[], $2::jsonb[]) AS u(id, models)
             WHERE c.id = u.id",
        )
        .bind(&update_ids)
        .bind(&update_models)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(rows.len() as u64)
}

/// 批量设置渠道调度优先级与相对成本系数（千分比）；为 None 的字段保留原值。
pub async fn batch_set_channel_schedule(
    pool: &PgPool,
    ids: &[i64],
    priority: Option<i32>,
    cost_milli: Option<i64>,
) -> Result<u64, StoreError> {
    if ids.is_empty() || (priority.is_none() && cost_milli.is_none()) {
        return Ok(0);
    }
    Ok(sqlx::query(
        r"UPDATE channels
          SET priority = COALESCE($2, priority),
              upstream_unit_cost = CASE
                  WHEN $3::bigint IS NULL THEN upstream_unit_cost
                  ELSE COALESCE(upstream_unit_cost, '{}'::jsonb)
                       || jsonb_build_object('relative_cost_milli', $3::bigint)
              END,
              updated_at = now()
          WHERE id = ANY($1) AND deleted_at IS NULL",
    )
    .bind(ids)
    .bind(priority)
    .bind(cost_milli)
    .execute(pool)
    .await?
    .rows_affected())
}

/// 复制渠道（对齐 new-api "复制渠道"）：默认连同 key 与池绑定一并克隆。
/// 新渠道**默认停用**——避免半配置的复制体立刻进调度。返回新 id；None = 源不存在。
pub async fn duplicate_channel(
    pool: &PgPool,
    channel_id: i64,
    new_name: &str,
) -> Result<Option<i64>, StoreError> {
    duplicate_channel_with_pools(pool, channel_id, new_name, true).await
}

/// 复制渠道（可按权限范围控制是否克隆 `pool_channels` 绑定：`channel.write.own` 必须为 `false`，
/// 防止未审核的新渠道借复制直接进入共享路由池）。
pub async fn duplicate_channel_with_pools(
    pool: &PgPool,
    channel_id: i64,
    new_name: &str,
    copy_pools: bool,
) -> Result<Option<i64>, StoreError> {
    let mut tx = pool.begin().await?;
    let new_id = sqlx::query_scalar!(
        r#"
        INSERT INTO channels
            (name, provider, api_base, status, priority, weight, models, model_mapping,
             capabilities, settings, retry_policy, upstream_unit_cost,
             trust_upstream_usage, owner_id, egress_mode, egress_proxy_id, egress_group_code)
        SELECT $2, provider, api_base, 2, priority, weight, models, model_mapping,
               capabilities, settings, retry_policy, upstream_unit_cost,
               trust_upstream_usage, owner_id, egress_mode, egress_proxy_id, egress_group_code
        FROM channels WHERE id = $1 AND deleted_at IS NULL
        RETURNING id
        "#,
        channel_id,
        new_name
    )
    .fetch_optional(&mut *tx)
    .await?;
    let Some(new_id) = new_id else {
        tx.rollback().await?;
        return Ok(None);
    };
    // 复制体与源用的是同一份凭证 = 同一个上游账号：固定分配的出口一并带过去（§11.41），
    // 同一账号不能因为复制就多出一个出口 IP。key 级护栏（rpm / 日消费上限 / 模型子集）同理要带，
    // 丢了就是同一个账号、不再受限；人工封禁(5) / 凭证失效(6) 只能人工恢复，复制后保持原状态，
    // 启用复制体不能让它们复活。其余状态（冷却 / 限流 / 配额）是运行态，复制体从 active 起步
    sqlx::query(
        "INSERT INTO channel_keys
            (channel_id, credential_ciphertext, credential_kind, weight, max_concurrency, egress_proxy_id,
             model_subset, rpm_limit, daily_spend_cap_micro, status, last_error)
         SELECT $2, credential_ciphertext, credential_kind, weight, max_concurrency, egress_proxy_id,
                model_subset, rpm_limit, daily_spend_cap_micro,
                CASE WHEN status IN (5, 6) THEN status ELSE 1 END,
                CASE WHEN status IN (5, 6) THEN last_error END
           FROM channel_keys WHERE channel_id = $1"
    ).bind(channel_id).bind(new_id).execute(&mut *tx).await?;
    if copy_pools {
        sqlx::query(
            "INSERT INTO pool_channels (pool_code,channel_id,priority_override,weight_override,role,enabled,tags,model_filter)
             SELECT pool_code,$2,priority_override,weight_override,role,enabled,tags,model_filter FROM pool_channels WHERE channel_id=$1"
        ).bind(channel_id).bind(new_id).execute(&mut *tx).await?;
    }
    crate::egress::reconcile(&mut tx).await?;
    tx.commit().await?;
    Ok(Some(new_id))
}

/// 删除渠道池。被分组或令牌引用时回 `Conflict`——那些主体会因此失去可见渠道，
/// 静默解绑等于悄悄放开可见性。池内渠道成员关系随 FK CASCADE 清理，不算占用。
pub async fn delete_channel_pool(pool: &PgPool, pool_code: &str) -> Result<bool, StoreError> {
    // 内置 default 池是"分组必有池"这条规则的兜底，不可删
    if pool_code == crate::channels::DEFAULT_POOL {
        return Err(StoreError::Conflict("builtin_pool"));
    }
    let mut tx = pool.begin().await?;
    let refs = sqlx::query!(
        r#"
        SELECT (SELECT COUNT(*) FROM price_group_pools WHERE pool_code = $1) AS "groups!",
               (SELECT COUNT(*) FROM api_keys
                 WHERE pool_override = $1 AND deleted_at IS NULL)            AS "keys!"
        "#,
        pool_code
    )
    .fetch_one(&mut *tx)
    .await?;
    // 被别的池的条件规则改道引用（override_pools）同样算引用：静默删掉等于那条规则悄悄失效。
    let other_policies: Vec<(String, serde_json::Value)> =
        sqlx::query_as("SELECT pool_code, policy FROM channel_pools WHERE pool_code <> $1")
            .bind(pool_code)
            .fetch_all(&mut *tx)
            .await?;
    let referenced_in_policy = other_policies.into_iter().any(|(_, raw)| {
        serde_json::from_value::<okapi_domain::pool_policy::PoolPolicy>(raw)
            .is_ok_and(|p| p.referenced_pools().contains(&pool_code))
    });
    if refs.groups > 0 || refs.keys > 0 || referenced_in_policy {
        return Err(StoreError::Conflict("pool_in_use"));
    }
    // 软删令牌上的覆盖是死引用（key 已停用），但外键无 ON DELETE，留着池就永远删不掉
    sqlx::query!(
        r#"UPDATE api_keys SET pool_override = NULL
           WHERE pool_override = $1 AND deleted_at IS NOT NULL"#,
        pool_code
    )
    .execute(&mut *tx)
    .await?;
    let affected = sqlx::query!(
        r#"DELETE FROM channel_pools WHERE pool_code = $1"#,
        pool_code
    )
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    Ok(affected > 0)
}

/// 删除模型及其定价（硬删；user_pricing 覆盖随 FK CASCADE 清理）。
/// 仍被其他模型的降级链引用时回 `Conflict`——静默删除会让那些模型的兜底
/// 悄悄变短，且只在主模型全挂的最脆弱时刻才暴露。
pub async fn delete_model(pool: &PgPool, model_name: &str) -> Result<bool, StoreError> {
    let mut tx = pool.begin().await?;
    let referrers = sqlx::query_scalar!(
        r#"
        SELECT COUNT(*)::bigint AS "c!"
        FROM models
        WHERE model_name <> $1 AND fallback_models @> to_jsonb($1::text)
        "#,
        model_name
    )
    .fetch_one(&mut *tx)
    .await?;
    if referrers > 0 {
        return Err(StoreError::Conflict("model_in_fallback_chain"));
    }
    let affected = sqlx::query!(r#"DELETE FROM models WHERE model_name = $1"#, model_name)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    tx.commit().await?;
    Ok(affected > 0)
}

/// 删除定价分组。默认组与被占用（用户/令牌/套餐）时返回 `Conflict`。
/// 渠道可见性已移到池，分组只是引用池，删分组不影响池本身。
pub async fn delete_price_group(pool: &PgPool, group_code: &str) -> Result<bool, StoreError> {
    let mut tx = pool.begin().await?;
    let Some(is_default) = sqlx::query_scalar!(
        r#"SELECT is_default FROM price_groups WHERE group_code = $1"#,
        group_code
    )
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(false);
    };
    if is_default {
        return Err(StoreError::Conflict("group_is_default"));
    }
    let refs = sqlx::query!(
        r#"
        SELECT (SELECT COUNT(*) FROM user_groups WHERE group_code = $1)            AS "users!",
               (SELECT COUNT(*) FROM api_keys
                 WHERE group_override = $1 AND deleted_at IS NULL)                 AS "keys!",
               (SELECT COUNT(*) FROM plans WHERE group_code = $1)                  AS "plans!"
        "#,
        group_code
    )
    .fetch_one(&mut *tx)
    .await?;
    if refs.users > 0 || refs.keys > 0 || refs.plans > 0 {
        return Err(StoreError::Conflict("group_in_use"));
    }
    // 同 `delete_channel_pool`：软删令牌上的覆盖是死引用，不清就撞外键、分组永远删不掉
    sqlx::query!(
        r#"UPDATE api_keys SET group_override = NULL
           WHERE group_override = $1 AND deleted_at IS NOT NULL"#,
        group_code
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query!(
        r#"DELETE FROM price_groups WHERE group_code = $1"#,
        group_code
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// 删除套餐；已被兑换码引用时返回 `Conflict`（历史兑换码需保留套餐语义）。
pub async fn delete_plan(pool: &PgPool, plan_code: &str) -> Result<bool, StoreError> {
    let Some(plan_id) =
        sqlx::query_scalar!(r#"SELECT id FROM plans WHERE plan_code = $1"#, plan_code)
            .fetch_optional(pool)
            .await?
    else {
        return Ok(false);
    };
    // 兑换码或订阅实例（含历史，账本事件引用 plan_code）引用即拒删
    let refs = sqlx::query_scalar!(
        r#"SELECT (SELECT COUNT(*) FROM redemption_codes WHERE plan_id = $1)
                + (SELECT COUNT(*) FROM user_subscriptions WHERE plan_id = $1)
                + (SELECT COUNT(*) FROM recharge_orders WHERE plan_id = $1) AS "c!""#,
        plan_id
    )
    .fetch_one(pool)
    .await?;
    if refs > 0 {
        return Err(StoreError::Conflict("plan_in_use"));
    }
    sqlx::query!(r#"DELETE FROM plans WHERE id = $1"#, plan_id)
        .execute(pool)
        .await
        .map_err(|error| {
            if error
                .as_database_error()
                .is_some_and(|error| error.code().as_deref() == Some("23503"))
            {
                StoreError::Conflict("plan_in_use")
            } else {
                error.into()
            }
        })?;
    Ok(true)
}

/// 删除自定义管理角色；仍有**活着的**用户绑定时返回 `Conflict`（防批量掉权）。
///
/// 软删用户身上的绑定是死引用：它已经 `status=2`、令牌全停，角色对它不产生任何权限或计费效果。
/// 但 `users.admin_role_id` 是无 `ON DELETE` 的外键，留着它 `DELETE FROM admin_roles` 会撞外键，
/// 角色从此永远删不掉，所以在同一事务里先把墓碑上的引用置 NULL（IMPLEMENTATION §删除语义定案）。
pub async fn delete_role(pool: &PgPool, role_code: &str) -> Result<bool, StoreError> {
    let mut tx = pool.begin().await?;
    let Some(role_id) = sqlx::query_scalar!(
        r#"SELECT id FROM admin_roles WHERE role_code = $1"#,
        role_code
    )
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(false);
    };
    let bound = sqlx::query_scalar!(
        r#"SELECT COUNT(*)::bigint AS "c!" FROM users
           WHERE admin_role_id = $1 AND deleted_at IS NULL"#,
        role_id
    )
    .fetch_one(&mut *tx)
    .await?;
    let bound_multi: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint
         FROM user_admin_roles uar
         JOIN users u ON u.id = uar.user_id
         WHERE uar.admin_role_id = $1 AND u.deleted_at IS NULL",
    )
    .bind(role_id)
    .fetch_one(&mut *tx)
    .await?;
    if bound > 0 || bound_multi > 0 {
        return Err(StoreError::Conflict("role_in_use"));
    }
    sqlx::query(
        "DELETE FROM user_admin_roles uar
         USING users u
         WHERE uar.user_id = u.id AND uar.admin_role_id = $1 AND u.deleted_at IS NOT NULL",
    )
    .bind(role_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query!(
        r#"UPDATE users SET admin_role_id = NULL
           WHERE admin_role_id = $1 AND deleted_at IS NOT NULL"#,
        role_id
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query!(r#"DELETE FROM admin_roles WHERE id = $1"#, role_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}

/// 停用整批未核销兑换码（status 1 → 3）；已核销的不动。
pub async fn disable_redemption_batch(pool: &PgPool, batch: uuid::Uuid) -> Result<u64, StoreError> {
    Ok(sqlx::query!(
        r#"UPDATE redemption_codes SET status = 3 WHERE batch_id = $1 AND status = 1"#,
        batch
    )
    .execute(pool)
    .await?
    .rows_affected())
}

/// 用户管理动作（吸收 new-api `POST /api/user/manage` 的统一操作端点形状）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserAction {
    Ban,
    Unban,
    /// 提为 admin（10）。
    Promote,
    /// 降为普通用户（1）。
    Demote,
    /// 软删（保留账本外键）。
    Delete,
}

impl UserAction {
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "ban" => Some(Self::Ban),
            "unban" => Some(Self::Unban),
            "promote" => Some(Self::Promote),
            "demote" => Some(Self::Demote),
            "delete" => Some(Self::Delete),
            _ => None,
        }
    }
}

/// 执行用户管理动作；false = 用户不存在（或已软删）。
///
/// super_admin 保护与"不可作用于自己"由调用方叠加校验。此处保证封禁/软删
/// **同时吊销其令牌**——否则鉴权缓存 TTL 内已发出的 key 仍能打数据面。
pub async fn manage_user(
    pool: &PgPool,
    user_id: i64,
    action: UserAction,
) -> Result<bool, StoreError> {
    let mut tx = pool.begin().await?;
    let affected = match action {
        UserAction::Ban => sqlx::query!(
            r#"UPDATE users SET status = 2, updated_at = now()
                   WHERE id = $1 AND deleted_at IS NULL AND role < 100"#,
            user_id
        )
        .execute(&mut *tx)
        .await?
        .rows_affected(),
        UserAction::Unban => sqlx::query!(
            r#"UPDATE users SET status = 1, updated_at = now()
                   WHERE id = $1 AND deleted_at IS NULL AND role < 100"#,
            user_id
        )
        .execute(&mut *tx)
        .await?
        .rows_affected(),
        UserAction::Promote | UserAction::Demote => {
            let role: i16 = if action == UserAction::Promote { 10 } else { 1 };
            // role < 100 守卫：super_admin 不可被降权，即便调用方越过上层校验
            let rows = sqlx::query!(
                r#"UPDATE users SET role = $2, admin_role_id = NULL, updated_at = now()
                   WHERE id = $1 AND deleted_at IS NULL AND role < 100"#,
                user_id,
                role
            )
            .execute(&mut *tx)
            .await?
            .rows_affected();
            if rows > 0 {
                sqlx::query("DELETE FROM user_admin_roles WHERE user_id = $1")
                    .bind(user_id)
                    .execute(&mut *tx)
                    .await?;
            }
            rows
        }
        UserAction::Delete => sqlx::query!(
            r#"UPDATE users SET deleted_at = now(), status = 2, updated_at = now()
                   WHERE id = $1 AND deleted_at IS NULL AND role < 100"#,
            user_id
        )
        .execute(&mut *tx)
        .await?
        .rows_affected(),
    };
    if affected > 0 && matches!(action, UserAction::Ban | UserAction::Delete) {
        sqlx::query!(
            r#"UPDATE api_keys SET status = 2 WHERE user_id = $1 AND deleted_at IS NULL"#,
            user_id
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(affected > 0)
}

/// 启停定价规则（不删配置，便于活动复用）。
pub async fn set_pricing_rule_enabled(
    pool: &PgPool,
    rule_code: &str,
    enabled: bool,
) -> Result<bool, StoreError> {
    let affected = sqlx::query!(
        r#"UPDATE pricing_rules SET enabled = $2, updated_at = now() WHERE rule_code = $1"#,
        rule_code,
        enabled
    )
    .execute(pool)
    .await?
    .rows_affected();
    Ok(affected > 0)
}

/// 在兑换事务中为用户授予价格分组（幂等，不覆盖既有优先级）。
pub async fn grant_user_group_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i64,
    group_code: &str,
) -> Result<(), StoreError> {
    sqlx::query(
        "INSERT INTO user_groups(user_id,group_code,priority) VALUES ($1,$2,0) \
         ON CONFLICT (user_id,group_code) DO NOTHING",
    )
    .bind(user_id)
    .bind(group_code)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// 在兑换事务中单调延长用户钱包有效期（只往后推，绝不缩短既有有效期）。
pub async fn extend_user_balance_expiry_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i64,
    expires_at: chrono::DateTime<chrono::Utc>,
) -> Result<(), StoreError> {
    sqlx::query(
        "UPDATE users SET balance_expires_at = GREATEST(balance_expires_at, $2), updated_at = now() \
         WHERE id = $1",
    )
    .bind(user_id)
    .bind(expires_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// 设置或清除用户钱包余额有效期，返回是否命中未软删用户。
pub async fn set_user_balance_expiry(
    pool: &PgPool,
    user_id: i64,
    expires_at: Option<chrono::DateTime<chrono::Utc>>,
) -> Result<bool, StoreError> {
    let affected = sqlx::query(
        "UPDATE users SET balance_expires_at = $2, updated_at = now() \
         WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(user_id)
    .bind(expires_at)
    .execute(pool)
    .await?
    .rows_affected();
    Ok(affected > 0)
}

/// 绑定新用户的邀请人（忽略自邀）。
pub async fn bind_user_inviter(
    pool: &PgPool,
    user_id: i64,
    inviter_id: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE users SET inviter_id = $2, updated_at = now() WHERE id = $1 AND $2 <> $1")
        .bind(user_id)
        .bind(inviter_id)
        .execute(pool)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_action_parses_known_verbs_only() {
        assert_eq!(UserAction::parse("ban"), Some(UserAction::Ban));
        assert_eq!(UserAction::parse("promote"), Some(UserAction::Promote));
        assert_eq!(UserAction::parse("delete"), Some(UserAction::Delete));
        // 未知动作必须拒绝，不可退化为任意默认行为
        assert_eq!(UserAction::parse("DROP TABLE"), None);
        assert_eq!(UserAction::parse(""), None);
        assert_eq!(UserAction::parse("BAN"), None, "大小写敏感，避免误匹配");
    }
}
