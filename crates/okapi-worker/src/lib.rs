//! worker 角色：异步面（IMPLEMENTATION §2.1）。
//!
//! M2 第一批（无 CH/NATS 依赖的正确性核心）：
//! - 悬置预扣清理：超时未结算的 Redis 预扣按 deadline 释放并记事件；
//! - 三方对账 reconciler：billing_events 重放 ↔ Redis 热余额（含在途）↔ users.balance_micro；
//! - 分区维护：提前创建下月分区（docs/database.md §0）；
//! - 渠道 key 冷却恢复：cooldown 到期自动回 active。
//!
//! chsink（outbox → ClickHouse）已接入（单机直连形态）；NATS 传输在后续批次拆分。
//!
//! 本文件只放入口 `run`（拉起各后台任务与维护时钟）；维护调度在 maintenance，悬置预扣清理在
//! reservations，定时对账的告警在 reconcile（对账与漂移修复本身在 `kernel::reconcile` / `kernel::repair`，网关与控制台也用），
//! 分区、到期、订阅与冷却恢复在 housekeeping。

pub mod channel_balance;
pub mod channel_probe;
pub mod chsink;
mod delivery;
pub mod egress_probe;
mod housekeeping;
pub mod legacy_speech;
mod maintenance;
pub mod margin_breaker;
pub mod nats_relay;
pub mod notify;
pub mod oauth_refresh;
mod reconcile;
mod reservations;
mod supervision;
pub mod user_alerts;

pub use self::housekeeping::{
    ExpiredBalance, drop_expired_partitions, ensure_next_month_partitions, expire_balances,
    load_conversation_archive_policy, prune_conversation_archives, subscriptions_tick,
};
use self::maintenance::{
    ChSink, JsSink, MaintenanceContext, MaintenanceJob, run_maintenance, run_recovery,
};
pub use self::reconcile::reconcile_and_notify;
pub use self::reservations::{SweptReservation, sweep_expired_reservations};

use okapi_kernel::config::Config;
use okapi_ledger::BalanceLedger;
use std::time::Duration;

/// ClickHouse 批写合批周期：聚合 4 秒内的账单事件再批量写入 `request_log_raw`，
/// 相比每秒写入可减少约 4 倍 CH 小分片与 MV 扇出开销，高流量时仍靠 `TRANSPORT_MAX_DRAIN_ROUNDS` 连拍排空。
const CHSINK_INTERVAL: Duration = Duration::from_secs(4);
const SWEEP_INTERVAL: Duration = Duration::from_mins(1);
const RECONCILE_INTERVAL: Duration = Duration::from_mins(5);
const PARTITION_INTERVAL: Duration = Duration::from_hours(6);
/// 对话存档定时清理轮询间隔：内部按 `settings.conversation_archive.cleanup_interval_hours` 节流。
const ARCHIVE_CLEANUP_POLL_INTERVAL: Duration = Duration::from_mins(15);
const COOLDOWN_INTERVAL: Duration = Duration::from_secs(30);
const BALANCE_EXPIRY_INTERVAL: Duration = Duration::from_mins(5);
/// 人工队列（统计死信、结算隔离区）巡检：非零即告警。
const MANUAL_QUEUE_INTERVAL: Duration = Duration::from_mins(5);
/// 订阅滚窗 / 到期扫描周期（IMPLEMENTATION §11.28：间隙内 reserve 自动落钱包，保守方向）。
const SUBSCRIPTION_INTERVAL: Duration = Duration::from_mins(1);
/// 负毛利熔断评估周期（IMPLEMENTATION §11.34；立方体按小时聚合，更密没有意义）。
const MARGIN_BREAKER_INTERVAL: Duration = Duration::from_mins(5);
/// 对账分页大小。
const RECONCILE_BATCH: i64 = 1000;
/// 全量对账周期：其余各轮只查上一轮以来有账本事件的用户（见 [`reconcile_active_balances`]）。
const RECONCILE_FULL_INTERVAL: Duration = Duration::from_hours(24);
/// 增量轮的回看余量：上一轮起点再往前推这么多，覆盖事务提交晚于 created_at 的事件。
const RECONCILE_OVERLAP: Duration = Duration::from_mins(10);
/// 订阅每轮处理上限（到点的订阅按 window_end 升序）。
const SUBSCRIPTION_BATCH: i64 = 500;
/// 传输层单拍有界追赶轮数上限；追满这么多轮仍满批说明积压未排空，下一拍立即接着跑，不空等 `CHSINK_INTERVAL`。
const TRANSPORT_MAX_DRAIN_ROUNDS: usize = 16;
/// 追赶轮次的 JetStream 拉取等待上限：尾批不满时不必再空等满 1 秒。
const JS_CATCHUP_FETCH_EXPIRES: Duration = Duration::from_millis(50);

fn should_continue_drain(rows: usize, round: usize) -> bool {
    rows >= delivery::BATCH_LIMIT && round + 1 < TRANSPORT_MAX_DRAIN_ROUNDS
}

fn should_continue_js_drain(report: nats_relay::JsBatchReport, round: usize) -> bool {
    !report.ch_failed && should_continue_drain(report.fetched, round)
}

/// 独立恢复滞留已发布 outbox 并排空 PG 中既有的 ClickHouse 批次：
/// 即使 NATS 临时不可用或消费者初始化失败，已落盘批次仍能持续投递到 ClickHouse；
/// 若 ClickHouse 写入失败或仍有退避中批次则返回 `true`，供调用方触发 JetStream 消费背压。
async fn drain_existing_ch_batches(pg: &sqlx::PgPool, client: &okapi_store::ChClient) -> bool {
    if let Err(err) = chsink::recover_published(pg).await {
        tracing::error!(error = %err, "chsink 恢复已发布 outbox 失败");
    }
    let mut delivered = 0usize;
    // 既有批次大小不一（拦掉非统计事件后常不满批），不能拿「不满批」当排空的信号，取到空为止。
    for _ in 0..TRANSPORT_MAX_DRAIN_ROUNDS {
        match delivery::deliver_once_outcome(pg, client).await {
            Ok(delivery::DeliveryOutcome::Empty) => break,
            Ok(delivery::DeliveryOutcome::Delivered(rows)) => delivered += rows,
            Ok(delivery::DeliveryOutcome::Failed(_)) => return true,
            Err(err) => {
                tracing::error!(error = %err, "chsink 投递已有批次失败");
                return true;
            }
        }
    }
    if delivered > 0 {
        tracing::debug!(rows = delivered, "chsink 已有批次投递完成");
    }
    match okapi_store::delivery::has_backed_off_batches(pg).await {
        Ok(backed_off) => backed_off,
        Err(err) => {
            tracing::error!(error = %err, "查询 ClickHouse 退避批次状态失败");
            true
        }
    }
}

/// 单机直连形态的一拍：重试既有批次并有界追赶排空，CH 写入失败即刻停拍。
/// 返回 `true` 表示满轮仍满批（存在持续积压，调用方可跳过空闲休眠立即续拍）。
async fn transport_tick_direct(pg: &sqlx::PgPool, client: &okapi_store::ChClient) -> bool {
    let (mut total, mut rounds, mut saturated) = (0usize, 0usize, false);
    for round in 0..TRANSPORT_MAX_DRAIN_ROUNDS {
        match chsink::process_once_outcome(pg, client).await {
            Ok(delivery::DeliveryOutcome::Delivered(rows)) => {
                total += rows;
                rounds += 1;
                if !should_continue_drain(rows, round) {
                    saturated = rows >= delivery::BATCH_LIMIT;
                    break;
                }
            }
            Ok(delivery::DeliveryOutcome::Empty | delivery::DeliveryOutcome::Failed(_)) => break,
            Err(err) => {
                tracing::error!(error = %err, "chsink 处理失败");
                break;
            }
        }
    }
    if total > 0 {
        tracing::debug!(rows = total, rounds, "chsink 批次完成");
    }
    saturated
}

/// 事件传输一拍：NATS 形态下并发解耦运行 relay 与 JS 消费者（复用缓存 PullConsumer），单机形态直连 outbox → CH；
/// 积压满批时自动做有界追赶排空，无积压或 CH 故障背压时立即收手。
/// 返回 `true` 表示任一流水线达到单拍上限且未受背压，外层调度立即续拍而不空等 `CHSINK_INTERVAL`。
async fn transport_tick(
    pg: &sqlx::PgPool,
    js: Option<&JsSink>,
    ch: Option<&okapi_store::ChClient>,
) -> bool {
    let ready_js = match js {
        Some(sink) => sink.ready().await.map(|ctx| (sink, ctx)),
        None => None,
    };
    match (ready_js, ch) {
        // 多机形态：并发运行 outbox→JetStream（relay）与 JetStream→CH（chsink），互不队头阻塞
        (Some((sink, ctx)), maybe_ch) => {
            let relay_fut = async {
                let (mut relay_total, mut relay_rounds, mut saturated) = (0usize, 0usize, false);
                for round in 0..TRANSPORT_MAX_DRAIN_ROUNDS {
                    match nats_relay::relay_batch(pg, &ctx).await {
                        Ok(report) => {
                            relay_total += report.rows;
                            relay_rounds += 1;
                            if report.publish_failed {
                                break;
                            }
                            if !should_continue_drain(report.rows, round) {
                                saturated = report.rows >= delivery::BATCH_LIMIT;
                                break;
                            }
                        }
                        Err(err) => {
                            tracing::error!(error = %err, "relay 失败");
                            break;
                        }
                    }
                }
                if relay_total > 0 {
                    tracing::debug!(rows = relay_total, rounds = relay_rounds, "relay 批次完成");
                }
                saturated
            };
            let js_fut = async {
                let Some(client) = maybe_ch else {
                    return false;
                };
                // 先独立处理已落盘 PG 批次：NATS 故障或 consumer 异常不得阻断既有批次送往 CH。
                let ch_backpressured = drain_existing_ch_batches(pg, client).await;
                if ch_backpressured {
                    tracing::warn!(
                        "ClickHouse 投递存在失败退避批次，暂停从 JetStream 拉取新消息以启用背压"
                    );
                    return false;
                }
                let cached = match sink.consumer(&ctx).await {
                    Ok(c) => c,
                    Err(err) => {
                        tracing::error!(error = %err, "chsink(JS) 消费者初始化失败");
                        return false;
                    }
                };
                let (mut js_total, mut js_rounds, mut saturated) = (0usize, 0usize, false);
                for round in 0..TRANSPORT_MAX_DRAIN_ROUNDS {
                    let fetch_expires = if round == 0 {
                        Duration::from_secs(1)
                    } else {
                        JS_CATCHUP_FETCH_EXPIRES
                    };
                    match nats_relay::chsink_js_with_consumer(
                        pg,
                        &cached,
                        client,
                        fetch_expires,
                        false,
                    )
                    .await
                    {
                        Ok(report) => {
                            js_total += report.fetched.max(report.delivered);
                            js_rounds += 1;
                            if !should_continue_js_drain(report, round) {
                                saturated =
                                    !report.ch_failed && report.fetched >= delivery::BATCH_LIMIT;
                                break;
                            }
                        }
                        Err(err) => {
                            // 消费者可能被删或 NATS 重建：清空缓存以便下一拍自动重建自愈
                            sink.invalidate_consumer().await;
                            tracing::error!(error = %err, "chsink(JS) 失败");
                            break;
                        }
                    }
                }
                if js_total > 0 {
                    tracing::debug!(rows = js_total, rounds = js_rounds, "chsink(JS) 批次完成");
                }
                saturated
            };
            let (relay_saturated, js_saturated) = tokio::join!(relay_fut, js_fut);
            relay_saturated || js_saturated
        }
        // 单机直连形态（docs/database.md §4.2）
        (None, Some(client)) => transport_tick_direct(pg, client).await,
        (None, None) => false,
    }
}

pub async fn run(cfg: Config) -> anyhow::Result<()> {
    let pg = okapi_store::connect_pg(&cfg.database_url).await?;
    okapi_store::run_migrations(&pg).await?;
    let redis = okapi_store::connect_redis(&cfg.redis_url).await?;
    let nats = okapi_engine::connect_nats_optional(cfg.nats_url.as_deref()).await;
    let ch = okapi_engine::build_ch_optional(cfg.clickhouse_url.as_deref())?;
    let image_state = okapi_engine::build_state_with_clients(
        pg,
        okapi_store::default_pg_pool_size(),
        redis.clone(),
        &cfg.node,
        ch,
        nats,
    )
    .await?;
    run_with_state(
        cfg,
        image_state,
        redis,
        true,
        okapi_kernel::shutdown::stop_on_signal(),
    )
    .await
}

/// Run the background worker on an already-assembled `AppState` and Redis client (shared in `okapi all`).
#[inline(never)]
pub fn run_with_state(
    cfg: Config,
    image_state: okapi_engine::state::AppState,
    redis: fred::clients::Client,
    spawn_sync: bool,
    stop: okapi_kernel::shutdown::Stop,
) -> okapi_kernel::shutdown::BoxRun<'static, ()> {
    Box::pin(supervise(cfg, image_state, redis, spawn_sync, stop))
}

// 六个周期任务 tick 的选择循环，拆分损害调度全貌可读性
#[allow(clippy::too_many_lines)]
async fn supervise(
    cfg: Config,
    image_state: okapi_engine::state::AppState,
    redis: fred::clients::Client,
    spawn_sync: bool,
    stop: okapi_kernel::shutdown::Stop,
) -> anyhow::Result<()> {
    let pg = image_state.pg.clone();
    let notifier =
        notify::Notifier::with_http(pg.clone(), redis.clone(), &image_state.upstreams.http)
            .with_master_key(image_state.master_key.as_deref());
    let ledger = BalanceLedger::new(redis.clone());

    let ch = if let Some(client) = image_state.ch.clone() {
        let sink = ChSink::new(client);
        if sink.ready().await.is_none() {
            tracing::warn!(
                "ClickHouse 暂不可达，chsink 待命（统计接口 fail-closed），就绪后自动接上"
            );
        }
        Some(sink)
    } else {
        tracing::info!("未配置 OKAPI_CLICKHOUSE_URL，chsink 停用");
        None
    };

    let js = if let Some(client) = image_state.nats.clone() {
        let sink = JsSink::new(client);
        let _ = sink.ready().await;
        Some(sink)
    } else {
        None
    };
    if spawn_sync {
        // Keep PriceBook, routing caches and SSRF/runtime settings fresh in standalone worker mode.
        okapi_engine::spawn_state_sync(&image_state);
        image_state.spawn_metrics_publisher("worker");
    }
    let (image_stop, image_stopped) = tokio::sync::watch::channel(false);
    let native_batch_worker =
        tokio::spawn(supervision::run("image_batches", image_stopped.clone(), {
            let state = image_state.clone();
            let stop = image_stopped.clone();
            move || okapi_media::images::batches::run_worker(state.clone(), stop.clone())
        }));
    let recovery_workers: Vec<_> = [false, true]
        .into_iter()
        .map(|video| {
            tokio::spawn(supervision::run(
                if video {
                    "video_recovery"
                } else {
                    "settlement_recovery"
                },
                image_stopped.clone(),
                {
                    let state = image_state.clone();
                    let stop = image_stopped.clone();
                    move || run_recovery(state.clone(), stop.clone(), video)
                },
            ))
        })
        .collect();
    let image_worker = tokio::spawn(supervision::run("image_tasks", image_stopped.clone(), {
        // Image and credential workers share the same assembled state and credential gates.
        let image_state = image_state.clone();
        let stop = image_stopped.clone();
        move || okapi_media::images::tasks::run_worker(image_state.clone(), stop.clone())
    }));

    let credential_worker =
        tokio::spawn(supervision::run("oauth_refresh", image_stopped.clone(), {
            let state = image_state.clone();
            let stop = image_stopped.clone();
            move || oauth_refresh::run(state.clone(), stop.clone())
        }));
    // 出口代理后台探测（§11.41）：出口 IP 变化 / 在用代理不可达告警
    let egress_worker = tokio::spawn(supervision::run("egress_probe", image_stopped.clone(), {
        let state = image_state.clone();
        let notifier = notifier.clone();
        let stop = image_stopped.clone();
        move || egress_probe::run(state.clone(), notifier.clone(), stop.clone())
    }));

    // 渠道 key 的后台探测与自动恢复（§11.73）：缺省关，站长在 channel_probe_policy 里打开
    let channel_probe_worker =
        tokio::spawn(supervision::run("channel_probe", image_stopped.clone(), {
            let state = image_state.clone();
            let stop = image_stopped.clone();
            move || channel_probe::run(state.clone(), stop.clone())
        }));

    // 渠道上游余额的定时刷新与低余额处置（§11.73）：缺省关，站长在 channel_balance_policy 里打开
    let channel_balance_worker = tokio::spawn(supervision::run(
        "channel_balance",
        image_stopped.clone(),
        {
            let state = image_state.clone();
            let notifier = notifier.clone();
            let stop = image_stopped.clone();
            move || channel_balance::run(state.clone(), notifier.clone(), stop.clone())
        },
    ));

    // 运维监控趋势采样（§11.43）：每分钟一个点，保留 24 小时
    let ops_sampler = tokio::spawn(supervision::run("ops_sampler", image_stopped.clone(), {
        let probes = okapi_kernel::ops::probes::Probes {
            pg: pg.clone(),
            redis: redis.clone(),
            // 探针拿配置好的客户端，不论启动时连没连上：连不上要报"异常"而不是"未配置"
            ch: ch.as_ref().map(|sink| sink.client.clone()),
            nats: image_state.nats.clone(),
        };
        let node = cfg.node.clone();
        let stop = image_stopped.clone();
        move || okapi_kernel::ops::sampler::run(probes.clone(), node.clone(), stop.clone())
    }));

    tracing::info!(
        "okapi worker 启动（relay/chsink/sweep/reconcile/partition/cooldown/subscriptions/margin_breaker）"
    );

    let maintenance = std::sync::Arc::new(MaintenanceContext {
        state: image_state.clone(),
        pg,
        ledger,
        redis,
        sched: image_state.sched.clone(),
        node: cfg.node.clone(),
        notifier,
        js,
        ch,
        reconcile: std::sync::Mutex::default(),
        last_archive_cleanup: std::sync::Mutex::default(),
        unit_calibration_idle_until: std::sync::Mutex::default(),
    });
    let mut workers = recovery_workers;
    workers.extend([
        native_batch_worker,
        image_worker,
        credential_worker,
        egress_worker,
        channel_probe_worker,
        channel_balance_worker,
        ops_sampler,
    ]);
    for (job, interval) in [
        (MaintenanceJob::chsink_tick, CHSINK_INTERVAL),
        (MaintenanceJob::unit_calibration, Duration::from_secs(10)),
        (MaintenanceJob::subscriptions, SUBSCRIPTION_INTERVAL),
        (MaintenanceJob::sweep, SWEEP_INTERVAL),
        (MaintenanceJob::reconcile, RECONCILE_INTERVAL),
        (MaintenanceJob::partition, PARTITION_INTERVAL),
        (MaintenanceJob::cooldown, COOLDOWN_INTERVAL),
        (MaintenanceJob::margin, MARGIN_BREAKER_INTERVAL),
        (MaintenanceJob::balance_expiry, BALANCE_EXPIRY_INTERVAL),
        (MaintenanceJob::manual_queues, MANUAL_QUEUE_INTERVAL),
        (
            MaintenanceJob::conversation_archive,
            ARCHIVE_CLEANUP_POLL_INTERVAL,
        ),
    ] {
        workers.push(tokio::spawn(supervision::run(
            job.name(),
            image_stop.subscribe(),
            {
                let ctx = maintenance.clone();
                let stop = image_stop.subscribe();
                move || run_maintenance(ctx.clone(), stop.clone(), job, interval)
            },
        )));
    }
    stop.await;
    let _ = image_stop.send(true);
    // Cancel-safe maintenance transactions roll back on stop. Other workers get a bounded drain.
    if tokio::time::timeout(
        Duration::from_secs(30),
        futures::future::join_all(workers.iter_mut()),
    )
    .await
    .is_err()
    {
        for worker in &workers {
            worker.abort();
        }
        futures::future::join_all(workers).await;
    }
    image_state.settlements.drain();
    image_state
        .settlements
        .wait_idle(okapi_engine::SETTLE_DRAIN_CAP)
        .await;
    image_state
        .flow
        .settle_batcher
        .drain(okapi_engine::SETTLE_DRAIN_CAP)
        .await;
    tracing::info!("worker 已下线");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        TRANSPORT_MAX_DRAIN_ROUNDS, delivery, nats_relay, should_continue_drain,
        should_continue_js_drain,
    };

    #[test]
    fn bounded_drain_continues_only_on_full_batches_within_round_cap() {
        assert!(!should_continue_drain(0, 0));
        assert!(!should_continue_drain(delivery::BATCH_LIMIT - 1, 0));
        assert!(should_continue_drain(delivery::BATCH_LIMIT, 0));
        assert!(should_continue_drain(
            delivery::BATCH_LIMIT,
            TRANSPORT_MAX_DRAIN_ROUNDS - 2
        ));
        assert!(!should_continue_drain(
            delivery::BATCH_LIMIT,
            TRANSPORT_MAX_DRAIN_ROUNDS - 1
        ));
    }

    #[test]
    fn js_drain_stops_immediately_when_clickhouse_delivery_fails() {
        let ok_full = nats_relay::JsBatchReport {
            delivered: delivery::BATCH_LIMIT,
            fetched: delivery::BATCH_LIMIT,
            ch_failed: false,
        };
        assert!(should_continue_js_drain(ok_full, 0));

        let failed_full = nats_relay::JsBatchReport {
            delivered: 0,
            fetched: delivery::BATCH_LIMIT,
            ch_failed: true,
        };
        assert!(!should_continue_js_drain(failed_full, 0));
    }
}
