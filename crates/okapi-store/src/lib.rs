//! okapi-store：持久化层（PG 连接与迁移、Redis 客户端、按表组织的读写仓储与开发种子）。
//!
//! schema 唯一权威见 docs/database.md。这里只放必须和写入同处一个事务的规则
//! （占用检查、软删时停用从属行、出口代理固定分配）；计费写路径在 okapi-ledger，
//! 定价编译在 okapi-pricing，请求期的业务判断在 bins/okapi。

pub mod admin;
pub mod admin_users;
pub mod api_key_secret;
pub mod audit_logs;
pub mod audit_snapshots;
pub mod auth;
pub mod ch;
#[path = "channel_usage/mod.rs"]
pub mod channel_usage;
pub mod channels;
pub mod checkins;
pub mod conversation_archive;
pub mod credential;
pub mod delivery;
pub mod dlq;
pub mod egress;
pub mod egress_traffic;
pub mod env_config;
pub mod error;
pub mod history;
pub mod housekeeping;
pub mod identity;
pub mod image_batches;
pub mod image_task_objects;
pub mod image_tasks;
pub mod inventory;
pub mod legacy_speech;
pub mod listing;
pub mod lookups;
pub mod model_config;
pub mod model_mapping;
pub mod mutate;
pub mod names;
pub mod netmatch;
pub mod notify;
pub mod oauth_credentials;
pub mod ops_probes;
pub mod payments;
pub mod pg;
pub mod pool_policy;
pub mod portal_aff;
pub mod portal_keys;
pub mod portal_logs;
pub mod pricing;
pub mod pricing_entities;
pub mod pricing_epochs;
pub mod provision;
pub mod public_catalog;
pub mod reconcile;
pub mod redis;
pub mod reservations;
pub mod routing_snapshot;
pub mod settings_crypto;
pub mod subscriptions;
pub mod teams;
/// 集成测试的资源闸（只校验环境变量，不连任何服务）。不放在 feature 后面：dev-dependency 打开的 feature
/// 会让 `cargo build` 与 `cargo test` 各编一份 store 及其全部下游。
#[doc(hidden)]
pub mod test_support;
pub mod timezone;
pub mod user_alerts;
pub mod vendor;
pub mod video_tasks;

pub use auth::AuthedKey;
pub use ch::ChClient;
pub use channels::{ChannelCandidate, ChannelStaticConfig};
pub use error::StoreError;
pub use pg::{
    background_pg_pool_size, background_statement_timeout, connect_hot_pg, connect_pg,
    connect_pg_with_limits, connect_pg_with_max, default_background_pg_pool_size,
    default_pg_pool_size, run_migrations,
};
pub use redis::{CachedScript, connect_redis};
