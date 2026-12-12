//! 迁移产出的 schema 形状守卫。
//!
//! 0001 是把 16 个增量迁移压平的结果，压平最容易犯两类错：漏搬一列，或把已被
//! 推翻的中间态（如被渠道池取代的 group_channel_bindings）又搬回来。这里在临时
//! 库上核对若干"必须在"与"必须不在"，顺带验证 0001 能从零干净应用。

use sqlx::Row;
use uuid::Uuid;

/// 必须存在的表 → 关键列。只列压平时真正容易漏的（新表、后续加的列）。
const REQUIRED: &[(&str, &[&str])] = &[
    (
        "channel_pools",
        &["pool_code", "routing_strategy", "policy", "policy_version"],
    ),
    (
        "pool_channels",
        &[
            "pool_code",
            "channel_id",
            "priority_override",
            "weight_override",
            "role",
            "enabled",
            "tags",
            "model_filter",
        ],
    ),
    (
        "price_groups",
        &["group_ratio", "self_select", "rpm_limit", "rph_limit"],
    ),
    (
        "price_group_pools",
        &["group_code", "pool_code", "position"],
    ),
    (
        "api_keys",
        &[
            "pool_override",
            "member_user_id",
            "group_override",
            "daily_quota_micro",
            "monthly_quota_micro",
        ],
    ),
    (
        "users",
        &["kind", "balance_expires_at", "aff_code", "inviter_id"],
    ),
    (
        "channel_keys",
        &[
            "model_subset",
            "rpm_limit",
            "daily_spend_cap_micro",
            "max_concurrency",
        ],
    ),
    ("models", &["fallback_models", "vendor"]),
    (
        "model_pricing",
        &[
            "cache_ratio",
            "cache_write_ratio",
            "audio_ratio",
            "audio_completion_ratio",
            "image_ratio",
            "tier_ratios",
            "tier_expr",
        ],
    ),
    ("user_pricing", &["custom_cache_write_ratio"]),
    (
        "redemption_codes",
        &["code_hash", "plan_id", "bind_user_id", "max_per_ip"],
    ),
    ("plans", &["plan_code", "grant_micro", "balance_valid_days"]),
    ("recharge_orders", &["order_no", "gateway"]),
    ("team_members", &["monthly_spend_limit_micro"]),
    ("oauth_identities", &["provider", "subject"]),
    ("model_aliases", &["pattern", "target_model"]),
    (
        "audit_logs",
        &[
            "actor",
            "action",
            "ip",
            "user_agent",
            "trace_id",
            "actor_key_id",
            "search_text",
        ],
    ),
    // 出口代理（0037，§11.41）：地址只存信封、绑定三列、固定分配挂在 key 上
    (
        "proxies",
        &["url_ciphertext", "status", "max_keys", "cooldown_until"],
    ),
    ("proxy_groups", &["code", "mode"]),
    (
        "proxy_group_members",
        &["group_code", "proxy_id", "priority", "weight"],
    ),
    (
        "channels",
        &[
            "egress_mode",
            "egress_proxy_id",
            "egress_group_code",
            "pinned_at",
        ],
    ),
    // 渠道的累计用量（0006 加了成本）：渠道的累计上限读这一行
    ("channel_token_totals", &["tokens", "cost_micro"]),
    // 渠道 15 分钟 UTC 物化用量桶（0008）：周期上限按主键范围求和，免扫 billing_records
    (
        "channel_usage_buckets",
        &["requests", "tokens", "cost_micro", "unknown_cost_requests"],
    ),
    // 用户级告警偏好（0010）：低余额阈值、密钥即将到期提醒与个人通知通道
    (
        "user_alert_prefs",
        &[
            "user_id",
            "low_balance_threshold_micro",
            "key_expiry_warn_days",
            "email_enabled",
            "webhook_url",
        ],
    ),
];

/// 必须**不**存在：已被池取代的中间态。搬回来会让可见性同时有两处实现。
const FORBIDDEN_TABLES: &[&str] = &["group_channel_bindings"];

/// 明文不落库：这些列一旦出现，就是把密钥/兑换码明文写进了库。
const FORBIDDEN_COLUMNS: &[(&str, &str)] = &[
    ("redemption_codes", "code"),
    ("api_keys", "key"),
    ("users", "password"),
    // 代理地址含认证信息：只存 url_ciphertext
    ("proxies", "url"),
    ("proxies", "password"),
];

/// 0003 删掉的死列：建了从没接线，零引用零数据。与 FORBIDDEN_COLUMNS 分开列，
/// 是因为两者的理由不同——那边是"出现即安全事故"，这边是"别把已经清掉的
/// 半成品又搬回来"。真要重做这两件事，形状多半也不是当初设想的样子。
const DROPPED_COLUMNS: &[(&str, &str)] = &[
    ("channel_keys", "quota_snapshot"),
    ("model_pricing", "media_prices"),
    // 0021：分组挂有序池列表（price_group_pools），分组的单池与池上的降级一并删掉
    ("price_groups", "pool_code"),
    ("channel_pools", "fallback_pool_code"),
];

#[tokio::test]
// 形状核对是一份逐项清单：拆成多个函数会让"必须在 / 必须不在 / 约束生效"三类断言散开
#[allow(clippy::too_many_lines)]
async fn migrations_produce_expected_schema_shape() {
    okapi_store::test_support::assert_isolated();
    let database_url = std::env::var("DATABASE_URL").expect("需要 DATABASE_URL");

    let admin_pool = okapi_store::connect_pg(&database_url).await.unwrap();
    let db_name = format!("okapi_shape_{}", &Uuid::new_v4().simple().to_string()[..12]);
    // 库名为本测试生成的随机标识符（无注入面），显式审计标注
    sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"CREATE DATABASE "{db_name}""#
    )))
    .execute(&admin_pool)
    .await
    .unwrap();

    let base = database_url.rsplit_once('/').map(|(b, _)| b).unwrap();
    let fresh_url = format!("{base}/{db_name}");
    let fresh = okapi_store::connect_pg(&fresh_url).await.unwrap();
    okapi_store::run_migrations(&fresh)
        .await
        .expect("迁移链应能从零干净应用");

    let mut problems: Vec<String> = Vec::new();

    for (table, columns) in REQUIRED {
        for column in *columns {
            let found: i64 = sqlx::query(
                "SELECT count(*) FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2",
            )
            .bind(table)
            .bind(column)
            .fetch_one(&fresh)
            .await
            .unwrap()
            .get(0);
            if found == 0 {
                problems.push(format!("缺列 {table}.{column}"));
            }
        }
    }

    for table in FORBIDDEN_TABLES {
        let found: i64 = sqlx::query(
            "SELECT count(*) FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = $1",
        )
        .bind(table)
        .fetch_one(&fresh)
        .await
        .unwrap()
        .get(0);
        if found > 0 {
            problems.push(format!("已废弃的表又出现了：{table}"));
        }
    }

    for (table, column) in DROPPED_COLUMNS {
        let found: i64 = sqlx::query(
            "SELECT count(*) FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2",
        )
        .bind(table)
        .bind(column)
        .fetch_one(&fresh)
        .await
        .unwrap()
        .get(0);
        if found > 0 {
            problems.push(format!("0003 删掉的死列又回来了：{table}.{column}"));
        }
    }

    for (table, column) in FORBIDDEN_COLUMNS {
        let found: i64 = sqlx::query(
            "SELECT count(*) FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2",
        )
        .bind(table)
        .bind(column)
        .fetch_one(&fresh)
        .await
        .unwrap()
        .get(0);
        if found > 0 {
            problems.push(format!("明文列不应存在：{table}.{column}"));
        }
    }

    // 路由策略取值受 CHECK 约束，写错值应当被库拒绝
    let bad = sqlx::query(
        "INSERT INTO channel_pools (pool_code, routing_strategy) VALUES ('t', 'nonsense')",
    )
    .execute(&fresh)
    .await;
    if bad.is_ok() {
        problems.push("channel_pools.routing_strategy 缺 CHECK 约束".to_owned());
    }

    // 池语义统一（0002）：内置 default 池存在；分组必有池（NOT NULL + 缺省 default）；
    // 降级不可自引用
    let default_pool: i64 =
        sqlx::query("SELECT count(*) FROM channel_pools WHERE pool_code = 'default'")
            .fetch_one(&fresh)
            .await
            .unwrap()
            .get(0);
    if default_pool != 1 {
        problems.push("内置 default 池缺失".to_owned());
    }
    let seeded_default_group: Vec<String> = sqlx::query_scalar(
        "SELECT pool_code::text FROM price_group_pools WHERE group_code = 'default' ORDER BY position",
    )
    .fetch_all(&fresh)
    .await
    .unwrap();
    if seeded_default_group != vec!["default".to_owned()] {
        problems.push("种子 default 分组的池列表应是 [default]".to_owned());
    }
    // 被分组列表引用的池删不掉（外键），同一分组同一位置只能有一个池
    let referenced = sqlx::query("DELETE FROM channel_pools WHERE pool_code = 'default'")
        .execute(&fresh)
        .await;
    if referenced.is_ok() {
        problems.push("price_group_pools.pool_code 缺外键（被引用的池能被删掉）".to_owned());
    }
    sqlx::query("INSERT INTO channel_pools (pool_code) VALUES ('shape-extra')")
        .execute(&fresh)
        .await
        .unwrap();
    let same_slot = sqlx::query(
        "INSERT INTO price_group_pools (group_code, pool_code, position) VALUES ('default', 'shape-extra', 0)",
    )
    .execute(&fresh)
    .await;
    if same_slot.is_ok() {
        problems.push("price_group_pools 缺 (group_code, position) 唯一约束".to_owned());
    }

    drop(fresh);
    let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"DROP DATABASE IF EXISTS "{db_name}" WITH (FORCE)"#
    )))
    .execute(&admin_pool)
    .await;

    assert!(problems.is_empty(), "schema 形状不符：{problems:#?}");
}
