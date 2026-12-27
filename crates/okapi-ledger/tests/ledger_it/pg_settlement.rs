//! PG 记账契约直测（IMPLEMENTATION §2.2 步骤 13 / §5.3）：`record_settlement` 一个事务里
//! 落 billing_records + billing_events + users 快照列 + api_keys 用量 + outbox 五处，
//! 四金额列与 pool 三处同写；`admin_refund` 按 status 闸幂等并逐项回冲；
//! 订阅池结算与订阅事件不动钱包快照。依赖 .env 的 DATABASE_URL（scripts/dev-deps.sh up）。

use okapi_domain::{BillingState, Money, TokenUsage};
use okapi_ledger::pg::{UsageDimensions, admin_refund, record_credit};
use okapi_ledger::{Pool, SettlementInput, record_settlement, record_sub_event};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

#[path = "../support/durable_sync.rs"]
mod durable_sync;

#[path = "../support/refund_provenance.rs"]
mod refund_provenance;

struct Bed {
    pg: PgPool,
    user_id: i64,
    key_id: i64,
}

async fn bed() -> Bed {
    okapi_store::test_support::assert_isolated();
    let database_url = std::env::var("DATABASE_URL").expect("需要 DATABASE_URL");
    let pg = okapi_store::connect_pg(&database_url).await.unwrap();
    okapi_store::run_migrations(&pg).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string();
    let user_id = okapi_store::provision::create_user(&pg, &format!("pgc-{suffix}"))
        .await
        .unwrap();
    let key_id = okapi_store::provision::create_api_key(
        &pg,
        user_id,
        &format!("hash-{suffix}"),
        "sk-okapi-pgc",
    )
    .await
    .unwrap();
    Bed {
        pg,
        user_id,
        key_id,
    }
}

impl Bed {
    /// 一笔标准消费：官方价 300、折后 240、让利 60、上游成本 150，钱包付。
    fn committed(&self, request_id: Uuid) -> SettlementInput<'static> {
        SettlementInput {
            source_window: None,
            dimensions: UsageDimensions::new(
                "gpt-5-alias",
                "gpt-5-2026",
                "/v1/chat/completions",
                "/v1/chat/completions",
            ),
            request_id,
            log_type: 2,
            user_id: self.user_id,
            api_key_id: self.key_id,
            member_user_id: None,
            group_code: "default",
            model_name: "gpt-5",
            channel_id: Some(self.user_id),
            channel_key_id: Some(11),
            state: BillingState::Committed,
            usage: TokenUsage {
                prompt_tokens: 100,
                cached_tokens: 20,
                cache_write_tokens: 10,
                completion_tokens: 30,
                reasoning_tokens: 5,
                ..TokenUsage::default()
            },
            amount: Money::from_micros(240),
            original: Money::from_micros(300),
            discount: Money::from_micros(60),
            list_price: Money::from_micros(300),
            upstream_cost: Some(Money::from_micros(150)),
            pricing_epoch: Some(7),
            pricing_snapshot: Some(json!({ "mode": "ratio", "model_ratio": "1" })),
            latency_ms: 1234,
            ttft_ms: Some(210),
            is_stream: true,
            retry_count: 1,
            failover_count: 0,
            upstream_status: Some(200),
            error_code: None,
            upstream_request_id: Some("up-req-1"),
            node: "test-node",
            sticky_layer: 2,
            client_type: "claude-code",
            client_ip: Some("203.0.113.9"),
            delta_micro: -240,
            balance_after: Some(Money::from_micros(9_760)),
            event_type: "commit",
            pool: Pool::Wallet,
        }
    }

    async fn wallet_snapshot(&self) -> i64 {
        sqlx::query_scalar!(
            r#"SELECT balance_micro AS "v!" FROM users WHERE id = $1"#,
            self.user_id
        )
        .fetch_one(&self.pg)
        .await
        .unwrap()
    }

    async fn key_used(&self) -> (i64, bool) {
        let row = sqlx::query!(
            r#"SELECT used_micro, last_used_at FROM api_keys WHERE id = $1"#,
            self.key_id
        )
        .fetch_one(&self.pg)
        .await
        .unwrap();
        (row.used_micro, row.last_used_at.is_some())
    }

    async fn events(
        &self,
        request_id: Uuid,
    ) -> Vec<(String, i64, Option<i64>, String, i16, Value)> {
        sqlx::query!(
            r#"SELECT event_type, delta_micro, balance_after_micro, actor, pool, payload
               FROM billing_events WHERE request_id = $1 ORDER BY event_id"#,
            request_id
        )
        .fetch_all(&self.pg)
        .await
        .unwrap()
        .into_iter()
        .map(|r| {
            (
                r.event_type,
                r.delta_micro,
                r.balance_after_micro,
                r.actor,
                r.pool,
                r.payload.unwrap_or(Value::Null),
            )
        })
        .collect()
    }

    async fn outbox(&self, request_id: Uuid) -> Vec<(String, Value)> {
        sqlx::query!(
            r#"SELECT topic, payload FROM billing_outbox
               WHERE payload->>'request_id' = $1 ORDER BY id"#,
            request_id.to_string()
        )
        .fetch_all(&self.pg)
        .await
        .unwrap()
        .into_iter()
        .map(|r| (r.topic, r.payload))
        .collect()
    }
}

/// `billing_records` 行逐列对照 `Bed::committed` 的输入。
async fn assert_committed_record(bed: &Bed, rid: Uuid) {
    let rec = sqlx::query!(
        r#"SELECT log_type, status, prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens,
                  amount_micro, original_amount_micro, discount_micro, upstream_cost_micro,
                  pricing_epoch, pricing_snapshot, latency_ms, ttft_ms, is_stream, retry_count,
                  failover_count, upstream_status, error_code, upstream_request_id, node,
                  sticky_layer, client_type, host(client_ip) AS client_ip, pool, channel_id, channel_key_id
           FROM billing_records WHERE request_id = $1"#,
        rid
    )
    .fetch_one(&bed.pg)
    .await
    .unwrap();
    assert_eq!(rec.log_type, 2);
    assert_eq!(rec.status, 20);
    assert_eq!(
        (
            rec.prompt_tokens,
            rec.cached_tokens,
            rec.completion_tokens,
            rec.reasoning_tokens
        ),
        (100, 20, 30, 5)
    );
    assert_eq!(
        (
            rec.amount_micro,
            rec.original_amount_micro,
            rec.discount_micro,
            rec.upstream_cost_micro
        ),
        (240, 300, 60, Some(150)),
        "四金额列"
    );
    assert_eq!(rec.pricing_epoch, Some(7));
    assert_eq!(rec.pricing_snapshot.unwrap()["mode"], "ratio");
    assert_eq!(
        (rec.latency_ms, rec.ttft_ms, rec.is_stream),
        (Some(1234), Some(210), true)
    );
    assert_eq!((rec.retry_count, rec.failover_count), (1, 0));
    assert_eq!(rec.upstream_status, Some(200));
    assert!(rec.error_code.is_none());
    assert_eq!(rec.upstream_request_id.as_deref(), Some("up-req-1"));
    assert_eq!(rec.node.as_deref(), Some("test-node"));
    assert_eq!(rec.sticky_layer, 2);
    assert_eq!(rec.client_type.as_deref(), Some("claude-code"));
    assert_eq!(
        rec.client_ip.as_deref(),
        Some("203.0.113.9"),
        "INET 列真的落了"
    );
    assert_eq!(rec.pool, 0);
    assert_eq!(
        (rec.channel_id, rec.channel_key_id),
        (Some(bed.user_id), Some(11))
    );
    let details: serde_json::Value =
        sqlx::query_scalar("SELECT usage_details FROM billing_records WHERE request_id=$1")
            .bind(rid)
            .fetch_one(&bed.pg)
            .await
            .unwrap();
    assert_eq!(details["tokens"]["prompt_tokens"], 100);
    assert_eq!(details["tokens"]["cached_tokens"], 20);
    assert_eq!(details["tokens"]["cache_write_tokens"], 10);
    assert!(details["tokens"]["cache_read_reported"].is_boolean());
    assert!(details.get("upstream_cost_micro").is_none());
}

/// 五处同事务落地，四金额列 / pool / 维度在 records、events、outbox 三处一致。
#[tokio::test]
async fn settlement_lands_record_event_snapshot_key_usage_and_outbox_consistently() {
    let bed = bed().await;
    record_credit(
        &bed.pg,
        bed.user_id,
        Money::from_micros(10_000),
        "recharge",
        "system:test",
        json!({}),
    )
    .await
    .unwrap();
    assert_eq!(bed.wallet_snapshot().await, 10_000);

    let rid = Uuid::new_v4();
    record_settlement(&bed.pg, bed.committed(rid))
        .await
        .unwrap();
    assert_committed_record(&bed, rid).await;

    let events = bed.events(rid).await;
    assert_eq!(events.len(), 1);
    let (kind, delta, after, actor, pool, payload) = &events[0];
    assert_eq!(kind, "commit");
    assert_eq!(*delta, -240);
    assert_eq!(*after, Some(9_760));
    assert_eq!(actor, "system:gateway");
    assert_eq!(*pool, 0);
    assert_eq!(payload["billing_type"], "ratio");
    assert_eq!(payload["upstream_cost_known"], true);
    assert_eq!(payload["amount_micro"], 240);
    assert_eq!(payload["requested_model"], "gpt-5-alias");
    assert_eq!(payload["upstream_model"], "gpt-5-2026");

    assert_eq!(
        bed.wallet_snapshot().await,
        10_000 - 240,
        "钱包快照列随 delta 走"
    );
    let (used, touched) = bed.key_used().await;
    assert_eq!(used, 240);
    assert!(touched, "last_used_at 应被刷新");

    let outbox = bed.outbox(rid).await;
    assert_eq!(outbox.len(), 1);
    let (topic, payload) = &outbox[0];
    assert_eq!(topic, "billing.completed");
    assert_eq!(payload["log_type"], 2);
    assert_eq!(payload["status"], 20);
    assert_eq!(payload["amount_micro"], 240);
    assert_eq!(payload["original_amount_micro"], 300);
    assert_eq!(payload["discount_micro"], 60);
    assert_eq!(payload["upstream_cost_micro"], 150);
    assert_eq!(payload["upstream_cost_known"], true);
    assert_eq!(payload["cache_write_tokens"], 10);
    assert_eq!(payload["pool"], 0);
    assert_eq!(payload["client_ip"], "203.0.113.9");
    assert_eq!(payload["billing_type"], "ratio");
    assert_eq!(
        payload["ratio_snapshot"]
            .as_str()
            .map(|s| s.contains("\"mode\":\"ratio\"")),
        Some(true)
    );
}

/// 幂等：同一 request_id 重放（settle_write 在 COMMIT 成功但回包丢失后的重试）不得再写
/// 任何一处——记录仍一行、事件仍一条、快照与 key 用量不再变、outbox 不再多一条。
#[tokio::test]
async fn replaying_a_settled_request_writes_nothing() {
    let bed = bed().await;
    let tokens_before = okapi_store::channel_usage::local_usage(&bed.pg, bed.user_id, "total")
        .await
        .unwrap()
        .tokens;
    record_credit(
        &bed.pg,
        bed.user_id,
        Money::from_micros(10_000),
        "recharge",
        "system:test",
        json!({}),
    )
    .await
    .unwrap();
    let rid = Uuid::new_v4();
    record_settlement(&bed.pg, bed.committed(rid))
        .await
        .unwrap();

    // 重放同一笔，哪怕金额被改也不能再动账：以第一次落地的为准
    let mut replay = bed.committed(rid);
    replay.amount = Money::from_micros(999_999);
    replay.delta_micro = -999_999;
    replay.usage.prompt_tokens = 9000;
    record_settlement(&bed.pg, replay).await.unwrap();

    let records: i64 = sqlx::query_scalar!(
        r#"SELECT count(*) AS "c!" FROM billing_records WHERE request_id = $1"#,
        rid
    )
    .fetch_one(&bed.pg)
    .await
    .unwrap();
    assert_eq!(records, 1, "重放不得再插记录行");
    assert_committed_record(&bed, rid).await;
    assert_eq!(bed.events(rid).await.len(), 1, "重放不得再记事件");
    assert_eq!(bed.outbox(rid).await.len(), 1, "重放不得再进 outbox");
    assert_eq!(bed.wallet_snapshot().await, 10_000 - 240, "快照只扣一次");
    assert_eq!(bed.key_used().await.0, 240, "key 用量只加一次");
    assert_eq!(
        okapi_store::channel_usage::local_usage(&bed.pg, bed.user_id, "total")
            .await
            .unwrap()
            .tokens,
        tokens_before + 130,
        "settlement replay must not count tokens twice"
    );
}

/// 同一笔的**并发**结算也只落一次。上一条测的是先后重放；并发时两个事务会同时看到
/// "不存在"——幂等只靠 EXISTS 挡不住，要靠事务级 advisory lock 把它们串行化。
/// 此前 PG 不设防，靠 Redis commit 闸只放行一次兜底。
#[tokio::test]
async fn concurrent_settlements_of_one_request_write_once() {
    let bed = bed().await;
    record_credit(
        &bed.pg,
        bed.user_id,
        Money::from_micros(10_000),
        "recharge",
        "system:test",
        json!({}),
    )
    .await
    .unwrap();
    let rid = Uuid::new_v4();
    let tasks: Vec<_> = (0..8)
        .map(|_| {
            let pg = bed.pg.clone();
            let input = bed.committed(rid);
            tokio::spawn(async move { record_settlement(&pg, input).await })
        })
        .collect();
    for task in tasks {
        task.await.unwrap().unwrap();
    }

    let records: i64 = sqlx::query_scalar!(
        r#"SELECT count(*) AS "c!" FROM billing_records WHERE request_id = $1"#,
        rid
    )
    .fetch_one(&bed.pg)
    .await
    .unwrap();
    assert_eq!(records, 1, "并发结算只能落一条记录");
    assert_eq!(bed.events(rid).await.len(), 1, "只能记一个事件");
    assert_eq!(bed.outbox(rid).await.len(), 1, "只能进一次 outbox");
    assert_eq!(bed.wallet_snapshot().await, 10_000 - 240, "快照只扣一次");
    assert_eq!(bed.key_used().await.0, 240, "key 用量只加一次");
}

/// 事务原子性：第二条语句失败（events.event_type 是 VARCHAR(16)，塞超长值）→
/// 已执行成功的第一条 INSERT 必须随事务回滚，五处一处都不落。
#[tokio::test]
async fn failing_statement_rolls_back_every_table() {
    let bed = bed().await;
    let rid = Uuid::new_v4();
    let before = bed.wallet_snapshot().await;
    let mut input = bed.committed(rid);
    input.event_type = "commit_but_this_event_type_is_far_too_long";
    let err = record_settlement(&bed.pg, input).await;
    assert!(err.is_err(), "超长 event_type 必须写失败");

    let records: i64 = sqlx::query_scalar!(
        r#"SELECT count(*) AS "c!" FROM billing_records WHERE request_id = $1"#,
        rid
    )
    .fetch_one(&bed.pg)
    .await
    .unwrap();
    assert_eq!(records, 0, "记录行不得残留");
    assert!(bed.events(rid).await.is_empty(), "事件不得残留");
    assert!(bed.outbox(rid).await.is_empty(), "outbox 不得残留");
    assert_eq!(bed.wallet_snapshot().await, before);
    assert_eq!(bed.key_used().await.0, 0, "key 用量不得被半途累加");
}

/// Reject unrepresentable counters atomically instead of silently clamping PG alone.
#[tokio::test]
async fn oversized_token_counters_never_diverge_between_pg_and_outbox() {
    let bed = bed().await;
    let before = bed.wallet_snapshot().await;
    for axis in 0..4 {
        let rid = Uuid::new_v4();
        let mut input = bed.committed(rid);
        match axis {
            0 => input.usage.prompt_tokens = u32::MAX,
            1 => input.usage.cached_tokens = u32::MAX,
            2 => input.usage.completion_tokens = u32::MAX,
            _ => input.usage.reasoning_tokens = u32::MAX,
        }
        assert!(matches!(
            record_settlement(&bed.pg, input).await,
            Err(okapi_ledger::LedgerError::InvalidSettlement)
        ));
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM billing_records WHERE request_id=$1")
                .bind(rid)
                .fetch_one(&bed.pg)
                .await
                .unwrap();
        assert_eq!(count, 0);
        assert!(
            bed.events(rid).await.is_empty(),
            "bed.events(rid).await should be empty"
        );
        assert!(
            bed.outbox(rid).await.is_empty(),
            "bed.outbox(rid).await should be empty"
        );
        assert_eq!(bed.wallet_snapshot().await, before);
        assert_eq!(bed.key_used().await.0, 0);
    }
    let rid = Uuid::new_v4();
    let mut input = bed.committed(rid);
    input.usage = TokenUsage {
        prompt_tokens: i32::MAX as u32,
        cached_tokens: i32::MAX as u32,
        completion_tokens: i32::MAX as u32,
        reasoning_tokens: i32::MAX as u32,
        ..TokenUsage::default()
    };
    record_settlement(&bed.pg, input).await.unwrap();
    let usage: Value = sqlx::query_scalar("SELECT jsonb_build_array(prompt_tokens,cached_tokens,completion_tokens,reasoning_tokens) FROM billing_records WHERE request_id=$1")
        .bind(rid).fetch_one(&bed.pg).await.unwrap();
    assert_eq!(usage, serde_json::to_value([i32::MAX; 4]).unwrap());
    let payload: Value =
        sqlx::query_scalar("SELECT payload FROM billing_outbox WHERE payload->>'request_id'=$1")
            .bind(rid.to_string())
            .fetch_one(&bed.pg)
            .await
            .unwrap();
    for field in [
        "prompt_tokens",
        "cached_tokens",
        "completion_tokens",
        "reasoning_tokens",
    ] {
        assert_eq!(payload[field], i32::MAX);
    }
}

/// 订阅池付的请求：records / events / outbox 都记 pool=1，钱包快照列不动，key 用量照记。
#[tokio::test]
async fn subscription_pool_settlement_leaves_wallet_snapshot_untouched() {
    let bed = bed().await;
    let rid = Uuid::new_v4();
    let mut input = bed.committed(rid);
    input.pool = Pool::Subscription;
    input.balance_after = Some(Money::from_micros(60));
    record_settlement(&bed.pg, input).await.unwrap();

    let pool: i16 = sqlx::query_scalar!(
        r#"SELECT pool AS "p!" FROM billing_records WHERE request_id = $1"#,
        rid
    )
    .fetch_one(&bed.pg)
    .await
    .unwrap();
    assert_eq!(pool, 1);
    assert_eq!(bed.events(rid).await[0].4, 1);
    assert_eq!(bed.outbox(rid).await[0].1["pool"], 1);
    assert_eq!(bed.wallet_snapshot().await, 0, "订阅池结算不碰钱包快照");
    assert_eq!(bed.key_used().await.0, 240, "key 用量与付款池无关");

    // 订阅事件同理：只记事件（pool=1、request_id 空），钱包快照不动
    record_sub_event(
        &bed.pg,
        bed.user_id,
        Money::from_micros(300),
        Money::from_micros(300),
        "sub_grant",
        "system:test",
        json!({ "plan": "basic" }),
    )
    .await
    .unwrap();
    let sub_events: i64 = sqlx::query_scalar!(
        r#"SELECT count(*) AS "c!" FROM billing_events
           WHERE user_id = $1 AND event_type = 'sub_grant' AND pool = 1 AND request_id IS NULL"#,
        bed.user_id
    )
    .fetch_one(&bed.pg)
    .await
    .unwrap();
    assert_eq!(sub_events, 1);
    assert_eq!(bed.wallet_snapshot().await, 0);
}

/// 失败请求：零金额、error_code 落列、事件 delta 0、成本未知；钱包与 key 用量不动。
#[tokio::test]
async fn failed_request_records_error_with_zero_money_movement() {
    let bed = bed().await;
    let rid = Uuid::new_v4();
    let mut input = bed.committed(rid);
    input.log_type = 5;
    input.state = BillingState::Failed;
    input.amount = Money::ZERO;
    input.original = Money::ZERO;
    input.discount = Money::ZERO;
    input.list_price = Money::ZERO;
    input.upstream_cost = None;
    input.upstream_status = Some(502);
    input.error_code = Some("upstream_error");
    input.delta_micro = 0;
    input.balance_after = None;
    input.event_type = "refund";
    record_settlement(&bed.pg, input).await.unwrap();

    let rec = sqlx::query!(
        r#"SELECT log_type, status, amount_micro, upstream_cost_micro, error_code, upstream_status
           FROM billing_records WHERE request_id = $1"#,
        rid
    )
    .fetch_one(&bed.pg)
    .await
    .unwrap();
    assert_eq!((rec.log_type, rec.status), (5, 40));
    assert_eq!(rec.amount_micro, 0);
    assert!(rec.upstream_cost_micro.is_none());
    assert_eq!(rec.error_code.as_deref(), Some("upstream_error"));
    assert_eq!(rec.upstream_status, Some(502));

    let events = bed.events(rid).await;
    assert_eq!(
        (events[0].0.as_str(), events[0].1, events[0].2),
        ("refund", 0, None)
    );
    let outbox = bed.outbox(rid).await;
    assert_eq!(outbox[0].1["upstream_cost_micro"], 0);
    assert_eq!(outbox[0].1["upstream_cost_known"], false);
    assert_eq!(outbox[0].1["error_code"], "upstream_error");
    assert_eq!(bed.wallet_snapshot().await, 0);
    assert_eq!(bed.key_used().await.0, 0);
}

/// 管理员按日志退款：只对 committed 生效且只生效一次；状态翻 30、退款事件、快照与 key 用量回冲、
/// outbox 负额冲销行四金额取反；重复退款与对失败记录退款都返回 None 且不再写任何行。
#[tokio::test]
async fn admin_refund_reverses_once_and_is_idempotent() {
    let bed = bed().await;
    record_credit(
        &bed.pg,
        bed.user_id,
        Money::from_micros(10_000),
        "recharge",
        "system:test",
        json!({}),
    )
    .await
    .unwrap();
    let rid = Uuid::new_v4();
    record_settlement(&bed.pg, bed.committed(rid))
        .await
        .unwrap();
    assert_eq!(bed.wallet_snapshot().await, 9_760);

    let first = admin_refund(&bed.pg, rid, "duplicate charge", "admin:42")
        .await
        .unwrap()
        .expect("committed 记录应可退");
    assert_eq!(first.user_id, bed.user_id);
    assert_eq!(first.amount.as_micros(), 240);
    assert_eq!(first.pool, Pool::Wallet);

    let status: i16 = sqlx::query_scalar!(
        r#"SELECT status AS "s!" FROM billing_records WHERE request_id = $1"#,
        rid
    )
    .fetch_one(&bed.pg)
    .await
    .unwrap();
    assert_eq!(status, 30);
    assert_eq!(bed.wallet_snapshot().await, 10_000, "快照回补到结算前");
    assert_eq!(bed.key_used().await.0, 0, "key 用量回冲");

    let events = bed.events(rid).await;
    assert_eq!(events.len(), 2);
    let (kind, delta, _, actor, pool, payload) = &events[1];
    assert_eq!(kind, "refund");
    assert_eq!(*delta, 240);
    assert_eq!(actor, "admin:42");
    assert_eq!(*pool, 0);
    assert_eq!(payload["reason"], "duplicate charge");
    assert_eq!(payload["tags"], json!(["admin_refund"]));

    let outbox = bed.outbox(rid).await;
    assert_eq!(outbox.len(), 2);
    let (topic, payload) = &outbox[1];
    assert_eq!(topic, "billing.refunded");
    assert_eq!(payload["log_type"], 6);
    assert_eq!(payload["status"], 30);
    assert_eq!(payload["amount_micro"], -240);
    assert_eq!(payload["original_amount_micro"], -300);
    assert_eq!(payload["discount_micro"], -60);
    assert_eq!(payload["upstream_cost_micro"], -150);
    assert_eq!(payload["prompt_tokens"], 0, "token 事实不冲");

    // 幂等：第二次退款拿不到行，事件 / outbox / 快照 / 用量都不再变
    let again = admin_refund(&bed.pg, rid, "again", "admin:42")
        .await
        .unwrap();
    assert!(again.is_none());
    assert_eq!(bed.events(rid).await.len(), 2);
    assert_eq!(bed.outbox(rid).await.len(), 2);
    assert_eq!(bed.wallet_snapshot().await, 10_000);
    assert_eq!(bed.key_used().await.0, 0);

    // 失败记录（status 40）不可退
    let failed = Uuid::new_v4();
    let mut input = bed.committed(failed);
    input.log_type = 5;
    input.state = BillingState::Failed;
    input.amount = Money::ZERO;
    input.delta_micro = 0;
    input.event_type = "refund";
    record_settlement(&bed.pg, input).await.unwrap();
    assert!(
        admin_refund(&bed.pg, failed, "x", "admin:42")
            .await
            .unwrap()
            .is_none()
    );
}

/// 上游请求 id 由上游控制：超长时截到列宽照常落账，不让一笔成功请求因 22001 被隔离丢账。
#[tokio::test]
async fn oversized_upstream_request_id_is_truncated_not_quarantined() {
    let bed = bed().await;
    record_credit(
        &bed.pg,
        bed.user_id,
        Money::from_micros(10_000),
        "recharge",
        "system:test",
        json!({}),
    )
    .await
    .unwrap();
    let rid = Uuid::new_v4();
    let long = "x".repeat(300);
    let mut input = bed.committed(rid);
    input.upstream_request_id = Some(&long);
    record_settlement(&bed.pg, input).await.unwrap();
    let stored: Option<String> =
        sqlx::query_scalar("SELECT upstream_request_id FROM billing_records WHERE request_id = $1")
            .bind(rid)
            .fetch_one(&bed.pg)
            .await
            .unwrap();
    assert_eq!(stored.as_deref().map(str::len), Some(128));
}

/// 微批组提交：同一批内合并多用户与同一主力渠道的落账，预聚合 channel_token_totals 与
/// channel_usage_buckets 并跳过逐行触发器；被 UserGuard 占住的用户立即退回 Fallback 不阻塞同批其他用户。
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn record_batch_aggregates_totals_buckets_and_isolates_contended_users() {
    use okapi_ledger::pg::OwnedSettlementInput;
    use okapi_ledger::sync::{BatchOutcome, record_batch};
    use okapi_ledger::{BalanceLedger, LimitCaps, ReserveRequest, holds::UserGuard};

    let bed_a = bed().await;
    let bed_b = bed().await;
    let redis = okapi_store::connect_redis(&std::env::var("OKAPI_REDIS_URL").unwrap())
        .await
        .unwrap();
    let ledger = BalanceLedger::new(redis);
    let now = chrono::Utc::now();

    for b in [&bed_a, &bed_b] {
        okapi_ledger::operations::credit(
            &b.pg,
            &ledger,
            b.user_id,
            Money::from_micros(10_000),
            "recharge",
            "system:test",
            json!({}),
        )
        .await
        .unwrap();
    }

    let hot_channel = bed_a.user_id + 900_000;
    let r1 = Uuid::new_v4();
    let r2 = Uuid::new_v4();
    let r3 = Uuid::new_v4();

    for (b, rid) in [(&bed_a, r1), (&bed_a, r2), (&bed_b, r3)] {
        ledger
            .reserve_for_key(
                &b.pg,
                false,
                ReserveRequest {
                    user_id: b.user_id,
                    api_key_id: b.key_id,
                    request_id: rid,
                    est: Money::from_micros(500),
                    caps: LimitCaps::default(),
                    est_tokens: 130,
                },
                now,
            )
            .await
            .unwrap();
    }

    let mut i1 = bed_a.committed(r1);
    i1.channel_id = Some(hot_channel);
    i1.upstream_cost = Some(Money::from_micros(70));
    let mut i2 = bed_a.committed(r2);
    i2.channel_id = Some(hot_channel);
    i2.upstream_cost = None;
    let mut i3 = bed_b.committed(r3);
    i3.channel_id = Some(hot_channel);
    i3.upstream_cost = Some(Money::from_micros(130));

    // 1. 拿住 user_b 的 UserGuard：同一批里 user_a 两笔正常组提交，user_b 立即回 Fallback 不阻塞。
    let guard_b = UserGuard::acquire(&bed_b.pg, bed_b.user_id).await.unwrap();
    let batch1 = vec![
        OwnedSettlementInput::from(i1.clone()),
        OwnedSettlementInput::from(i2.clone()),
        OwnedSettlementInput::from(i3.clone()),
    ];
    let out1 = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        record_batch(&bed_a.pg, &ledger, &batch1),
    )
    .await
    .expect("contended user_b must not stall user_a in record_batch");
    assert_eq!(out1.len(), 3);
    assert_eq!(out1[0].as_ref().ok(), Some(&BatchOutcome::Inserted));
    assert_eq!(out1[1].as_ref().ok(), Some(&BatchOutcome::Inserted));
    assert_eq!(out1[2].as_ref().ok(), Some(&BatchOutcome::Fallback));
    drop(guard_b);

    // 2. 释放 user_b 后再批提交 [r1(重放), r3(新)]：r1 退回 Fallback，r3 正常组提交。
    let batch2 = vec![
        OwnedSettlementInput::from(i1),
        OwnedSettlementInput::from(i3),
    ];
    let out2 = record_batch(&bed_a.pg, &ledger, &batch2).await;
    assert_eq!(out2[0].as_ref().ok(), Some(&BatchOutcome::Fallback));
    assert_eq!(out2[1].as_ref().ok(), Some(&BatchOutcome::Inserted));

    // 验证快照余额、Redis 余额、key 用量、billing_sync 清理，以及渠道累计与 15m 桶完全精确。
    assert_eq!(bed_a.wallet_snapshot().await, 10_000 - 480);
    assert_eq!(bed_b.wallet_snapshot().await, 10_000 - 240);
    assert_eq!(
        ledger.balance(bed_a.user_id).await.unwrap().as_micros(),
        10_000 - 480
    );
    assert_eq!(
        ledger.balance(bed_b.user_id).await.unwrap().as_micros(),
        10_000 - 240
    );
    assert_eq!(bed_a.key_used().await.0, 480);
    assert_eq!(bed_b.key_used().await.0, 240);

    let pending_sync: i64 =
        sqlx::query_scalar("SELECT count(*) FROM billing_sync WHERE request_id = ANY($1)")
            .bind(vec![r1, r2, r3])
            .fetch_one(&bed_a.pg)
            .await
            .unwrap();
    assert_eq!(
        pending_sync, 0,
        "all committed items must be cleaned from billing_sync"
    );

    let total = okapi_store::channel_usage::local_usage(&bed_a.pg, hot_channel, "total")
        .await
        .unwrap();
    assert_eq!((total.tokens, total.cost_micro), (390, 200));

    let day = okapi_store::channel_usage::snapshot(&bed_a.pg, hot_channel, "day")
        .await
        .unwrap();
    assert_eq!(
        (
            day.requests,
            day.tokens,
            day.cost_micro,
            day.unknown_cost_requests
        ),
        (3, 390, 200, 1)
    );
}

/// 批量落账与单条落账（`record_settlement`：失败账单、回落、恢复重放）按同一把 request_id 锁互斥：
/// 单条路径正占着某个 request_id 时，批量路径必须等它提交后再查「是否已落账」，不能各自都插一行。
/// 以前批量路径的锁写在没被引用的 CTE 里，PG 根本不执行，这里会直接穿过去。
#[tokio::test]
async fn record_batch_waits_for_the_request_lock_of_the_single_row_path() {
    use okapi_ledger::pg::OwnedSettlementInput;
    use okapi_ledger::sync::{BatchOutcome, record_batch};
    use okapi_ledger::{BalanceLedger, LimitCaps, ReserveRequest};

    // 与 okapi_ledger::pg::SETTLEMENT_LOCK_NS 同值（crate 内常量）
    const SETTLEMENT_LOCK_NS: i32 = 0x5345_544C;
    let bed = bed().await;
    let redis = okapi_store::connect_redis(&std::env::var("OKAPI_REDIS_URL").unwrap())
        .await
        .unwrap();
    let ledger = BalanceLedger::new(redis);
    let now = chrono::Utc::now();
    okapi_ledger::operations::credit(
        &bed.pg,
        &ledger,
        bed.user_id,
        Money::from_micros(10_000),
        "recharge",
        "system:test",
        json!({}),
    )
    .await
    .unwrap();
    let request_id = Uuid::new_v4();
    ledger
        .reserve_for_key(
            &bed.pg,
            false,
            ReserveRequest {
                user_id: bed.user_id,
                api_key_id: bed.key_id,
                request_id,
                est: Money::from_micros(500),
                caps: LimitCaps::default(),
                est_tokens: 130,
            },
            now,
        )
        .await
        .unwrap();

    // 另一个事务像单条路径那样先拿住这个 request_id 的锁
    let mut holder = bed.pg.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1, hashtext($2))")
        .bind(SETTLEMENT_LOCK_NS)
        .bind(request_id.to_string())
        .execute(&mut *holder)
        .await
        .unwrap();

    let batch = vec![OwnedSettlementInput::from(bed.committed(request_id))];
    let pg = bed.pg.clone();
    let ledger_task = ledger.clone();
    let mut settle = tokio::spawn(async move { record_batch(&pg, &ledger_task, &batch).await });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(400), &mut settle)
            .await
            .is_err(),
        "record_batch must wait while the single-row path holds the request lock"
    );
    holder.rollback().await.unwrap();
    let out = tokio::time::timeout(std::time::Duration::from_secs(5), settle)
        .await
        .expect("record_batch proceeds once the request lock is released")
        .unwrap();
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].as_ref().ok(), Some(&BatchOutcome::Inserted));
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM billing_records WHERE request_id = $1")
            .bind(request_id)
            .fetch_one(&bed.pg)
            .await
            .unwrap();
    assert_eq!(rows, 1);
}

/// 行转 JSON，去掉两边本来就不同的身份 / 时间列，其余逐字段比（对照用例用）。
async fn json_row(pg: &PgPool, sql: &'static str, id: Value, drop: &[&str]) -> Value {
    let mut rows: Vec<Value> = sqlx::query_scalar(sql)
        .bind(id)
        .fetch_all(pg)
        .await
        .unwrap();
    assert_eq!(rows.len(), 1, "{sql}");
    let mut value = rows.remove(0);
    for key in drop {
        value.as_object_mut().unwrap().remove(*key);
    }
    value
}

/// 同一笔账走单条路径（`sync::record`：回落、视频、后台补写、重试重放）和批量路径（`record_batch`：在线主路径）
/// 必须落成同一份账。两条 SQL 各自写一遍三十多列和触发器的活（批量路径跳过逐行触发器、自己预聚合渠道累计
/// 与 15 分钟桶），以前只有聚合与加锁的用例，没有行级对照：一边加了列或改了口径，另一边不会有任何测试红。
/// 这里两边各落一笔除用户 / 请求 / 渠道 id 外完全相同的账，逐表比：账单行、余额事件、outbox 负载、
/// 渠道累计与分桶、钱包快照、key 用量、Redis 余额、billing_sync 清理。
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn single_row_and_batch_settlement_write_the_same_rows() {
    use okapi_ledger::pg::OwnedSettlementInput;
    use okapi_ledger::sync::{BatchOutcome, record_batch};
    use okapi_ledger::{BalanceLedger, LimitCaps, ReserveRequest};

    let single = bed().await;
    let batch = bed().await;
    let redis = okapi_store::connect_redis(&std::env::var("OKAPI_REDIS_URL").unwrap())
        .await
        .unwrap();
    let ledger = BalanceLedger::new(redis);
    let now = chrono::Utc::now();
    let (r_single, r_batch) = (Uuid::new_v4(), Uuid::new_v4());
    let (c_single, c_batch) = (single.user_id + 800_000, batch.user_id + 800_000);
    for (b, rid) in [(&single, r_single), (&batch, r_batch)] {
        okapi_ledger::operations::credit(
            &b.pg,
            &ledger,
            b.user_id,
            Money::from_micros(10_000),
            "recharge",
            "system:test",
            json!({}),
        )
        .await
        .unwrap();
        ledger
            .reserve_for_key(
                &b.pg,
                false,
                ReserveRequest {
                    user_id: b.user_id,
                    api_key_id: b.key_id,
                    request_id: rid,
                    est: Money::from_micros(500),
                    caps: LimitCaps::default(),
                    est_tokens: 130,
                },
                now,
            )
            .await
            .unwrap();
    }
    let mut one = single.committed(r_single);
    one.channel_id = Some(c_single);
    let mut other = batch.committed(r_batch);
    other.channel_id = Some(c_batch);

    assert!(
        okapi_ledger::sync::record(&single.pg, &ledger, one)
            .await
            .unwrap()
    );
    let out = record_batch(&batch.pg, &ledger, &[OwnedSettlementInput::from(other)]).await;
    assert_eq!(out[0].as_ref().ok(), Some(&BatchOutcome::Inserted));

    let identity = [
        "id",
        "request_id",
        "user_id",
        "api_key_id",
        "channel_id",
        "event_id",
        "created_at",
        "updated_at",
        "published_at",
        "last_used_at",
    ];
    let record = "SELECT to_jsonb(b) FROM billing_records b WHERE request_id = ($1 #>> '{}')::uuid";
    assert_eq!(
        json_row(&single.pg, record, json!(r_single), &identity).await,
        json_row(&batch.pg, record, json!(r_batch), &identity).await,
        "billing_records"
    );
    let event = "SELECT to_jsonb(e) FROM billing_events e WHERE request_id = ($1 #>> '{}')::uuid";
    assert_eq!(
        json_row(&single.pg, event, json!(r_single), &identity).await,
        json_row(&batch.pg, event, json!(r_batch), &identity).await,
        "billing_events"
    );
    let outbox =
        "SELECT payload FROM billing_outbox WHERE payload ->> 'request_id' = ($1 #>> '{}')";
    assert_eq!(
        json_row(&single.pg, outbox, json!(r_single.to_string()), &identity).await,
        json_row(&batch.pg, outbox, json!(r_batch.to_string()), &identity).await,
        "billing_outbox payload"
    );
    let totals =
        "SELECT to_jsonb(t) FROM channel_token_totals t WHERE channel_id = ($1 #>> '{}')::bigint";
    assert_eq!(
        json_row(&single.pg, totals, json!(c_single), &identity).await,
        json_row(&batch.pg, totals, json!(c_batch), &identity).await,
        "channel_token_totals"
    );
    let buckets = "SELECT jsonb_agg(to_jsonb(u) - 'channel_id' - 'updated_at' - 'bucket_start' ORDER BY u.bucket_start) \
                   FROM channel_usage_buckets u WHERE channel_id = ($1 #>> '{}')::bigint";
    let single_buckets = json_row(&single.pg, buckets, json!(c_single), &[]).await;
    assert!(
        single_buckets.as_array().is_some_and(|b| !b.is_empty()),
        "单条路径应写出 15 分钟桶：{single_buckets}"
    );
    assert_eq!(
        single_buckets,
        json_row(&batch.pg, buckets, json!(c_batch), &[]).await,
        "channel_usage_buckets"
    );

    for (b, rid) in [(&single, r_single), (&batch, r_batch)] {
        assert_eq!(b.wallet_snapshot().await, 10_000 - 240);
        assert_eq!(b.key_used().await, (240, true));
        assert_eq!(
            ledger.balance(b.user_id).await.unwrap().as_micros(),
            10_000 - 240
        );
        let pending: i64 =
            sqlx::query_scalar("SELECT count(*) FROM billing_sync WHERE request_id = $1")
                .bind(rid)
                .fetch_one(&b.pg)
                .await
                .unwrap();
        assert_eq!(pending, 0, "billing_sync cleaned");
    }
}

/// 订阅池微批组提交：活跃窗口内的订阅请求直接走组提交（不动钱包余额、落 `source_window`、结清订阅池）；
/// 已滚动/失效窗口的个别条目自动退回 `Fallback`，钱包池带 `source_window` 直接拒为 `InvalidSettlement`。
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn record_batch_handles_active_and_replaced_subscription_windows() {
    use okapi_ledger::pg::OwnedSettlementInput;
    use okapi_ledger::sync::{BatchOutcome, record_batch};
    use okapi_ledger::{BalanceLedger, LedgerError, LimitCaps, ReserveOutcome, ReserveRequest};

    let bed_sub = bed().await;
    let redis = okapi_store::connect_redis(&std::env::var("OKAPI_REDIS_URL").unwrap())
        .await
        .unwrap();
    let ledger = BalanceLedger::new(redis);
    let now = chrono::Utc::now();

    okapi_ledger::operations::credit(
        &bed_sub.pg,
        &ledger,
        bed_sub.user_id,
        Money::from_micros(5_000),
        "recharge",
        "system:test",
        json!({}),
    )
    .await
    .unwrap();

    let plan_code = format!("batch-sub-{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO plans(plan_code, display_name, grant_micro, kind, period, duration_days)
         VALUES ($1, 'Batch Sub Test', 2000, 1, 1, 30)",
    )
    .bind(&plan_code)
    .execute(&bed_sub.pg)
    .await
    .unwrap();
    let plan = okapi_store::subscriptions::find_sub_plan(&bed_sub.pg, &plan_code)
        .await
        .unwrap()
        .expect("sub plan exists");
    okapi_ledger::subscriptions::grant(
        &bed_sub.pg,
        &ledger,
        bed_sub.user_id,
        &plan,
        "test:batch_sub",
        "test:batch_sub",
    )
    .await
    .unwrap();

    let r_active = Uuid::new_v4();
    let active_window = match ledger
        .reserve_for_key(
            &bed_sub.pg,
            false,
            ReserveRequest {
                user_id: bed_sub.user_id,
                api_key_id: bed_sub.key_id,
                request_id: r_active,
                est: Money::from_micros(500),
                caps: LimitCaps::default(),
                est_tokens: 130,
            },
            now,
        )
        .await
        .unwrap()
    {
        ReserveOutcome::Reserved {
            pool: Pool::Subscription,
            source_window: Some(window),
            ..
        } => window,
        other => panic!("expected subscription reservation with window token, got {other:?}"),
    };

    let mut active_item = bed_sub.committed(r_active);
    active_item.pool = Pool::Subscription;
    active_item.source_window = Some(active_window.clone());

    let mut stale_item = bed_sub.committed(Uuid::new_v4());
    stale_item.pool = Pool::Subscription;
    stale_item.source_window = Some("999999:1".to_owned());

    let mut invalid_wallet_item = bed_sub.committed(Uuid::new_v4());
    invalid_wallet_item.pool = Pool::Wallet;
    invalid_wallet_item.source_window = Some(active_window.clone());

    let out = record_batch(
        &bed_sub.pg,
        &ledger,
        &[
            OwnedSettlementInput::from(active_item),
            OwnedSettlementInput::from(stale_item),
            OwnedSettlementInput::from(invalid_wallet_item),
        ],
    )
    .await;

    assert_eq!(out[0].as_ref().ok(), Some(&BatchOutcome::Inserted));
    assert_eq!(out[1].as_ref().ok(), Some(&BatchOutcome::Fallback));
    assert!(matches!(out[2], Err(LedgerError::InvalidSettlement)));

    // 钱包快照不动，订阅池已按实际消费 240 micro 扣减，key 已记用量，billing_records 写入了 source_window
    assert_eq!(bed_sub.wallet_snapshot().await, 5_000);
    assert_eq!(bed_sub.key_used().await.0, 240);
    let (sub_bal, _) = ledger.sub_balance(bed_sub.user_id).await.unwrap();
    assert_eq!(sub_bal.as_micros(), 2_000 - 240);

    let stored_window: Option<String> =
        sqlx::query_scalar("SELECT source_window FROM billing_records WHERE request_id = $1")
            .bind(r_active)
            .fetch_one(&bed_sub.pg)
            .await
            .unwrap();
    assert_eq!(stored_window.as_deref(), Some(active_window.as_str()));

    let pending_sync: i64 =
        sqlx::query_scalar("SELECT count(*) FROM billing_sync WHERE request_id = $1")
            .bind(r_active)
            .fetch_one(&bed_sub.pg)
            .await
            .unwrap();
    assert_eq!(pending_sync, 0);
}
