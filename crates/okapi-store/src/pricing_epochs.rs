//! 定价历史版本（`pricing_epochs`）查询与事务级快照回滚持久化。

use crate::error::StoreError;
use crate::pricing::PricingSourceRows;
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};

/// 全量发布 / 分组增量发布 / 回滚共用的事务级建议锁键（ASCII "OKAPIPRC"），
/// 防止并发写 `pricing_epochs` 时后写覆盖先写的增量分组快照。
pub const PRICING_PUBLISH_LOCK_KEY: i64 = 0x4F4B_4150_4950_5243;

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct PricingEpochRow {
    pub epoch: i64,
    pub published_by: Option<i64>,
    pub published_at: DateTime<Utc>,
    pub diff_summary: Option<Value>,
    pub snapshot: Value,
}

/// 列表页轻量摘要行：在 SQL 侧直接投影 `base_price_per_1m_micro` 与 4 个数组长度，
/// 避免把几十个多 MB 的 TOAST `snapshot` JSONB 拉进应用内存。
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct PricingEpochSummaryRow {
    pub epoch: i64,
    pub published_by: Option<i64>,
    pub published_at: DateTime<Utc>,
    pub diff_summary: Option<Value>,
    pub base_price_per_1m_micro: Option<Value>,
    pub models_count: i64,
    pub groups_count: i64,
    pub rules_count: i64,
    pub overrides_count: i64,
}

/// 当前最新已发布的定价 epoch（空表返回 0）。
pub async fn latest_epoch(pg: &PgPool) -> Result<i64, StoreError> {
    let epoch =
        sqlx::query_scalar::<_, i64>("SELECT COALESCE(MAX(epoch), 0)::bigint FROM pricing_epochs")
            .fetch_one(pg)
            .await?;
    Ok(epoch)
}

/// 读取指定（或最新）已发布 epoch 快照中记录的 `base_price_per_1m_micro` JSON 值。
pub async fn published_base_price_value(
    pg: &PgPool,
    epoch: Option<i64>,
) -> Result<Option<Value>, StoreError> {
    let value: Option<Option<Value>> = sqlx::query_scalar(
        "SELECT snapshot -> 'base_price_per_1m_micro' FROM pricing_epochs \
         WHERE ($1::bigint IS NULL OR epoch = $1) ORDER BY epoch DESC LIMIT 1",
    )
    .bind(epoch)
    .fetch_optional(pg)
    .await?;
    Ok(value.flatten())
}

/// 分页查询已发布的价簿历史快照摘要（仅投影计数字段，不传输多 MB `snapshot` 本体）。
pub async fn list_epoch_summaries(
    pg: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<PricingEpochSummaryRow>, i64), StoreError> {
    let (rows, total) = tokio::try_join!(
        sqlx::query_as::<_, PricingEpochSummaryRow>(
            "SELECT epoch, published_by, published_at, diff_summary, \
                    snapshot -> 'base_price_per_1m_micro' AS base_price_per_1m_micro, \
                    CASE WHEN jsonb_typeof(snapshot -> 'models') = 'array' \
                         THEN jsonb_array_length(snapshot -> 'models')::bigint ELSE 0 END AS models_count, \
                    CASE WHEN jsonb_typeof(snapshot -> 'groups') = 'array' \
                         THEN jsonb_array_length(snapshot -> 'groups')::bigint ELSE 0 END AS groups_count, \
                    CASE WHEN jsonb_typeof(snapshot -> 'rules') = 'array' \
                         THEN jsonb_array_length(snapshot -> 'rules')::bigint ELSE 0 END AS rules_count, \
                    CASE WHEN jsonb_typeof(snapshot -> 'overrides') = 'array' \
                         THEN jsonb_array_length(snapshot -> 'overrides')::bigint ELSE 0 END AS overrides_count \
             FROM pricing_epochs ORDER BY epoch DESC LIMIT $1 OFFSET $2",
        )
        .bind(limit)
        .bind(offset)
        .fetch_all(pg),
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM pricing_epochs").fetch_one(pg),
    )?;
    Ok((rows, total))
}

/// 分页查询已发布的价簿历史快照。
pub async fn list_epochs(
    pg: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<PricingEpochRow>, i64), StoreError> {
    let (rows, total) = tokio::try_join!(
        sqlx::query_as::<_, PricingEpochRow>(
            "SELECT epoch, published_by, published_at, diff_summary, snapshot \
             FROM pricing_epochs ORDER BY epoch DESC LIMIT $1 OFFSET $2",
        )
        .bind(limit)
        .bind(offset)
        .fetch_all(pg),
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM pricing_epochs").fetch_one(pg),
    )?;
    Ok((rows, total))
}

/// 按 epoch 读取历史定价快照与其中嵌入的 `base_price_per_1m_micro`（若存在）。
pub async fn load_epoch_snapshot(
    pg: &PgPool,
    epoch: i64,
) -> Result<Option<(PricingSourceRows, Option<i64>)>, StoreError> {
    let snapshot: Option<Value> =
        sqlx::query_scalar("SELECT snapshot FROM pricing_epochs WHERE epoch = $1")
            .bind(epoch)
            .fetch_optional(pg)
            .await?;
    let Some(snapshot) = snapshot else {
        return Ok(None);
    };
    let base = snapshot
        .get("base_price_per_1m_micro")
        .and_then(Value::as_i64);
    let mut source: PricingSourceRows = serde_json::from_value(snapshot)
        .map_err(|_| StoreError::InvalidData("pricing_snapshot"))?;
    source.epoch = epoch;
    Ok(Some((source, base)))
}

/// 在单一事务与建议锁保护下，将历史定价快照恢复到草稿表并写入新的 `pricing_epochs` 行。
/// 返回新发布的 epoch 编号。
pub async fn rollback_to_snapshot(
    pg: &PgPool,
    rows: &PricingSourceRows,
    base_setting_key: &str,
    base_price_micro: i64,
    target_epoch: i64,
    actor_id: i64,
) -> Result<i64, StoreError> {
    let mut tx = pg.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(PRICING_PUBLISH_LOCK_KEY)
        .execute(&mut *tx)
        .await?;
    restore_draft_in_tx(&mut tx, rows, base_setting_key, base_price_micro, actor_id).await?;

    let mut snapshot =
        serde_json::to_value(rows).map_err(|_| StoreError::InvalidData("pricing_snapshot"))?;
    snapshot["base_price_per_1m_micro"] = json!(base_price_micro);
    let diff_summary = json!({ "rollback_to_epoch": target_epoch });
    let new_epoch: i64 = sqlx::query_scalar(
        "INSERT INTO pricing_epochs (snapshot, diff_summary, published_by) \
         VALUES ($1, $2, $3) RETURNING epoch",
    )
    .bind(&snapshot)
    .bind(&diff_summary)
    .bind(actor_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(new_epoch)
}

fn format_scaled_ratio(scaled: i64) -> String {
    if scaled < 0 {
        "1".to_owned()
    } else {
        okapi_domain::money::format_scaled_1e6(scaled)
    }
}

async fn restore_draft_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    rows: &PricingSourceRows,
    base_setting_key: &str,
    base_price_micro: i64,
    actor_id: i64,
) -> Result<(), StoreError> {
    sqlx::query(
        "INSERT INTO settings (key, value, updated_by) VALUES ($1, $2, $3) \
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()",
    )
    .bind(base_setting_key)
    .bind(json!(base_price_micro))
    .bind(actor_id)
    .execute(&mut **tx)
    .await?;

    if !rows.groups.is_empty() {
        let mut dedup_groups: std::collections::HashMap<&str, String> =
            std::collections::HashMap::with_capacity(rows.groups.len());
        for g in &rows.groups {
            dedup_groups.insert(&g.group_code, format_scaled_ratio(g.ratio_scaled));
        }
        let mut codes = Vec::with_capacity(dedup_groups.len());
        let mut ratios = Vec::with_capacity(dedup_groups.len());
        for (code, ratio) in dedup_groups {
            codes.push(code);
            ratios.push(ratio);
        }
        sqlx::query(
            "INSERT INTO price_groups (group_code, group_ratio) \
             SELECT g.code, g.ratio::numeric \
               FROM UNNEST($1::text[], $2::text[]) AS g(code, ratio) \
             ON CONFLICT (group_code) DO UPDATE SET group_ratio = EXCLUDED.group_ratio",
        )
        .bind(&codes)
        .bind(&ratios)
        .execute(&mut **tx)
        .await?;
    }

    restore_models_in_tx(tx, rows).await?;
    restore_rules_and_overrides_in_tx(tx, rows).await?;
    Ok(())
}

#[allow(clippy::too_many_lines)]
async fn restore_models_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    rows: &PricingSourceRows,
) -> Result<(), StoreError> {
    let mut dedup_models: std::collections::HashMap<&str, &crate::pricing::ModelPricingRow> =
        std::collections::HashMap::with_capacity(rows.models.len());
    for m in &rows.models {
        dedup_models.insert(m.model_name.as_str(), m);
    }

    let mut restored_model_ids: Vec<i64> = Vec::with_capacity(dedup_models.len());
    if !dedup_models.is_empty() {
        let model_names: Vec<&str> = dedup_models.keys().copied().collect();
        let upserted: Vec<(String, i64)> = sqlx::query_as(
            "INSERT INTO models (model_name, status) \
             SELECT name, 1 FROM UNNEST($1::text[]) AS name \
             ON CONFLICT (model_name) DO UPDATE SET status = 1 \
             RETURNING model_name, id",
        )
        .bind(&model_names)
        .fetch_all(&mut **tx)
        .await?;

        let n = upserted.len();
        let mut model_ids = Vec::with_capacity(n);
        let mut pricing_modes = Vec::with_capacity(n);
        let mut model_ratios: Vec<Option<String>> = Vec::with_capacity(n);
        let mut completion_ratios = Vec::with_capacity(n);
        let mut cache_ratios = Vec::with_capacity(n);
        let mut cache_write_ratios = Vec::with_capacity(n);
        let mut audio_ratios = Vec::with_capacity(n);
        let mut audio_completion_ratios = Vec::with_capacity(n);
        let mut image_ratios = Vec::with_capacity(n);
        let mut modality_ratios = Vec::with_capacity(n);
        let mut server_tool_prices: Vec<Option<&Value>> = Vec::with_capacity(n);
        let mut per_call_prices = Vec::with_capacity(n);
        let mut tier_exprs: Vec<Option<&str>> = Vec::with_capacity(n);
        let mut tier_ratios: Vec<Option<&Value>> = Vec::with_capacity(n);

        for (name, id) in upserted {
            let Some(m) = dedup_models.get(name.as_str()) else {
                continue;
            };
            restored_model_ids.push(id);
            model_ids.push(id);
            pricing_modes.push(m.pricing_mode.as_str());
            model_ratios.push(m.model_ratio_scaled.map(format_scaled_ratio));
            completion_ratios.push(format_scaled_ratio(m.completion_ratio_scaled));
            cache_ratios.push(format_scaled_ratio(m.cache_ratio_scaled));
            cache_write_ratios.push(format_scaled_ratio(m.cache_write_ratio_scaled));
            audio_ratios.push(format_scaled_ratio(m.audio_ratio_scaled));
            audio_completion_ratios.push(format_scaled_ratio(m.audio_completion_ratio_scaled));
            image_ratios.push(format_scaled_ratio(m.image_ratio_scaled));
            modality_ratios.push(&m.modality_ratios);
            server_tool_prices.push(m.server_tool_prices.as_ref());
            per_call_prices.push(m.per_call_price_micro);
            tier_exprs.push(m.tier_expr.as_deref());
            tier_ratios.push(m.tier_ratios.as_ref());
        }

        sqlx::query(
            r"INSERT INTO model_pricing (
                  model_id, pricing_mode, model_ratio, completion_ratio, cache_ratio,
                  cache_write_ratio, audio_ratio, audio_completion_ratio, image_ratio,
                  modality_ratios, server_tool_prices, per_call_price_micro, tier_expr, tier_ratios
              )
              SELECT
                  r.model_id, r.pricing_mode, r.model_ratio::numeric, r.completion_ratio::numeric,
                  r.cache_ratio::numeric, r.cache_write_ratio::numeric, r.audio_ratio::numeric,
                  r.audio_completion_ratio::numeric, r.image_ratio::numeric,
                  r.modality_ratios, r.server_tool_prices, r.per_call_price_micro,
                  r.tier_expr, r.tier_ratios
              FROM UNNEST(
                  $1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[],
                  $6::text[], $7::text[], $8::text[], $9::text[],
                  $10::jsonb[], $11::jsonb[], $12::bigint[], $13::text[], $14::jsonb[]
              ) AS r(
                  model_id, pricing_mode, model_ratio, completion_ratio, cache_ratio,
                  cache_write_ratio, audio_ratio, audio_completion_ratio, image_ratio,
                  modality_ratios, server_tool_prices, per_call_price_micro, tier_expr, tier_ratios
              )
              ON CONFLICT (model_id) DO UPDATE SET
                  pricing_mode = EXCLUDED.pricing_mode,
                  model_ratio = EXCLUDED.model_ratio,
                  completion_ratio = EXCLUDED.completion_ratio,
                  cache_ratio = EXCLUDED.cache_ratio,
                  cache_write_ratio = EXCLUDED.cache_write_ratio,
                  audio_ratio = EXCLUDED.audio_ratio,
                  audio_completion_ratio = EXCLUDED.audio_completion_ratio,
                  image_ratio = EXCLUDED.image_ratio,
                  modality_ratios = EXCLUDED.modality_ratios,
                  server_tool_prices = EXCLUDED.server_tool_prices,
                  per_call_price_micro = EXCLUDED.per_call_price_micro,
                  tier_expr = EXCLUDED.tier_expr,
                  tier_ratios = EXCLUDED.tier_ratios",
        )
        .bind(&model_ids)
        .bind(&pricing_modes)
        .bind(&model_ratios)
        .bind(&completion_ratios)
        .bind(&cache_ratios)
        .bind(&cache_write_ratios)
        .bind(&audio_ratios)
        .bind(&audio_completion_ratios)
        .bind(&image_ratios)
        .bind(&modality_ratios)
        .bind(&server_tool_prices)
        .bind(&per_call_prices)
        .bind(&tier_exprs)
        .bind(&tier_ratios)
        .execute(&mut **tx)
        .await?;
    }

    sqlx::query("DELETE FROM model_pricing WHERE NOT (model_id = ANY($1))")
        .bind(&restored_model_ids)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn restore_rules_and_overrides_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    rows: &PricingSourceRows,
) -> Result<(), StoreError> {
    restore_rules_in_tx(tx, rows).await?;
    restore_overrides_in_tx(tx, rows).await
}

async fn restore_rules_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    rows: &PricingSourceRows,
) -> Result<(), StoreError> {
    sqlx::query("UPDATE pricing_rules SET enabled = false")
        .execute(&mut **tx)
        .await?;
    if !rows.rules.is_empty() {
        let mut dedup_rules: std::collections::HashMap<&str, &crate::pricing::RuleRow> =
            std::collections::HashMap::with_capacity(rows.rules.len());
        for r in &rows.rules {
            dedup_rules.insert(r.rule_code.as_str(), r);
        }
        let n = dedup_rules.len();
        let mut rule_codes = Vec::with_capacity(n);
        let mut rule_types = Vec::with_capacity(n);
        let mut scopes = Vec::with_capacity(n);
        let mut params = Vec::with_capacity(n);
        let mut priorities = Vec::with_capacity(n);
        let mut valid_froms = Vec::with_capacity(n);
        let mut valid_tos = Vec::with_capacity(n);
        for r in dedup_rules.into_values() {
            rule_codes.push(r.rule_code.as_str());
            rule_types.push(r.rule_type.as_str());
            scopes.push(&r.scope);
            params.push(&r.params);
            priorities.push(r.priority);
            valid_froms.push(r.valid_from);
            valid_tos.push(r.valid_to);
        }
        sqlx::query(
            "INSERT INTO pricing_rules (rule_code, rule_type, scope, params, priority, enabled, valid_from, valid_to) \
             SELECT r.rule_code, r.rule_type, r.scope, r.params, r.priority, true, r.valid_from, r.valid_to \
               FROM UNNEST($1::text[], $2::text[], $3::jsonb[], $4::jsonb[], $5::integer[], $6::timestamptz[], $7::timestamptz[]) \
                 AS r(rule_code, rule_type, scope, params, priority, valid_from, valid_to) \
             ON CONFLICT (rule_code) DO UPDATE SET \
               rule_type = EXCLUDED.rule_type, scope = EXCLUDED.scope, params = EXCLUDED.params, \
               priority = EXCLUDED.priority, enabled = true, valid_from = EXCLUDED.valid_from, valid_to = EXCLUDED.valid_to",
        )
        .bind(&rule_codes)
        .bind(&rule_types)
        .bind(&scopes)
        .bind(&params)
        .bind(&priorities)
        .bind(&valid_froms)
        .bind(&valid_tos)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn restore_overrides_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    rows: &PricingSourceRows,
) -> Result<(), StoreError> {
    sqlx::query("DELETE FROM user_pricing")
        .execute(&mut **tx)
        .await?;
    if !rows.overrides.is_empty() {
        let mut dedup_overrides: std::collections::HashMap<
            (i64, &str),
            &crate::pricing::UserPricingRow,
        > = std::collections::HashMap::with_capacity(rows.overrides.len());
        for o in &rows.overrides {
            dedup_overrides.insert((o.user_id, o.model_name.as_str()), o);
        }
        let n = dedup_overrides.len();
        let mut user_ids = Vec::with_capacity(n);
        let mut model_names = Vec::with_capacity(n);
        let mut override_kinds = Vec::with_capacity(n);
        let mut custom_model_ratios: Vec<Option<String>> = Vec::with_capacity(n);
        let mut custom_completion_ratios: Vec<Option<String>> = Vec::with_capacity(n);
        let mut custom_cache_ratios: Vec<Option<String>> = Vec::with_capacity(n);
        let mut custom_cache_write_ratios: Vec<Option<String>> = Vec::with_capacity(n);
        let mut custom_inputs = Vec::with_capacity(n);
        let mut custom_outputs = Vec::with_capacity(n);
        for o in dedup_overrides.into_values() {
            user_ids.push(o.user_id);
            model_names.push(o.model_name.as_str());
            override_kinds.push(o.override_kind.as_str());
            custom_model_ratios.push(o.custom_model_ratio_scaled.map(format_scaled_ratio));
            custom_completion_ratios
                .push(o.custom_completion_ratio_scaled.map(format_scaled_ratio));
            custom_cache_ratios.push(o.custom_cache_ratio_scaled.map(format_scaled_ratio));
            custom_cache_write_ratios
                .push(o.custom_cache_write_ratio_scaled.map(format_scaled_ratio));
            custom_inputs.push(o.custom_input_per_1m_micro);
            custom_outputs.push(o.custom_output_per_1m_micro);
        }
        sqlx::query(
            "INSERT INTO user_pricing ( \
                 user_id, model_id, override_kind, custom_model_ratio, custom_completion_ratio, \
                 custom_cache_ratio, custom_cache_write_ratio, custom_input_per_1m_micro, custom_output_per_1m_micro \
             ) \
             SELECT o.user_id, m.id, o.override_kind, \
                    o.custom_model_ratio::numeric, o.custom_completion_ratio::numeric, \
                    o.custom_cache_ratio::numeric, o.custom_cache_write_ratio::numeric, \
                    o.custom_input_per_1m_micro, o.custom_output_per_1m_micro \
               FROM UNNEST( \
                   $1::bigint[], $2::text[], $3::text[], \
                   $4::text[], $5::text[], $6::text[], $7::text[], \
                   $8::bigint[], $9::bigint[] \
               ) AS o( \
                   user_id, model_name, override_kind, \
                   custom_model_ratio, custom_completion_ratio, custom_cache_ratio, custom_cache_write_ratio, \
                   custom_input_per_1m_micro, custom_output_per_1m_micro \
               ) \
               JOIN models m ON m.model_name = o.model_name \
               JOIN users u ON u.id = o.user_id",
        )
        .bind(&user_ids)
        .bind(&model_names)
        .bind(&override_kinds)
        .bind(&custom_model_ratios)
        .bind(&custom_completion_ratios)
        .bind(&custom_cache_ratios)
        .bind(&custom_cache_write_ratios)
        .bind(&custom_inputs)
        .bind(&custom_outputs)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// 在定价发布事务中加事务级咨询锁，串行化全量与分组增量发布。
pub async fn lock_publish_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    lock_key: i64,
) -> Result<(), StoreError> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(lock_key)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// 在定价发布事务中写入新的 `pricing_epochs` 快照行并返回新 `epoch`。
pub async fn insert_epoch_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    snapshot: &serde_json::Value,
    diff_summary: Option<&serde_json::Value>,
    published_by: i64,
) -> Result<i64, StoreError> {
    let epoch: i64 = if let Some(diff) = diff_summary {
        sqlx::query_scalar(
            "INSERT INTO pricing_epochs (snapshot, diff_summary, published_by) \
             VALUES ($1, $2, $3) RETURNING epoch",
        )
        .bind(snapshot)
        .bind(diff)
        .bind(published_by)
        .fetch_one(&mut **tx)
        .await?
    } else {
        sqlx::query_scalar(
            "INSERT INTO pricing_epochs (snapshot, published_by) VALUES ($1, $2) RETURNING epoch",
        )
        .bind(snapshot)
        .bind(published_by)
        .fetch_one(&mut **tx)
        .await?
    };
    Ok(epoch)
}

#[cfg(test)]
mod tests {
    use super::format_scaled_ratio;

    #[test]
    fn format_scaled_ratio_matches_fixed_point_contract() {
        assert_eq!(format_scaled_ratio(0), "0");
        assert_eq!(format_scaled_ratio(1_000_000), "1");
        assert_eq!(format_scaled_ratio(1_500_000), "1.5");
        assert_eq!(format_scaled_ratio(250_000), "0.25");
        assert_eq!(format_scaled_ratio(-1), "1");
    }
}
