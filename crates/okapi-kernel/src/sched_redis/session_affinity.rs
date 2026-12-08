//! L2 会话亲和：会话哈希 → 渠道 key 的粘性映射（滑动续期）。
use super::SchedulerRedis;
use fred::interfaces::KeysInterface;
use fred::types::Expiration;
use okapi_store::CachedScript;
use sha2::{Digest, Sha256};

/// 会话亲和 TTL（滑动续期）。
const SESSION_TTL_SECS: i64 = 3600;

/// 单 RTT 读取 + 条件滑动续期（单版本 v1）：两键共享 `{user_id}` hash-tag，Cluster 安全。
static STICKY_GET_V1_SCRIPT: CachedScript = CachedScript::new(
    r"
local k = redis.call('GET', KEYS[1])
if not k then return nil end
local at = redis.call('GET', KEYS[2])
local ttl = tonumber(ARGV[1])
redis.call('EXPIRE', KEYS[1], ttl)
if at then redis.call('EXPIRE', KEYS[2], ttl) end
return {k, at or ''}
",
);

/// 单 RTT 读取 + 条件滑动续期（v2 优先、v1 兼容回退）：四键共享 `{user_id}` hash-tag，
/// 将原先「1 次 pipeline GET + 2 次串行 EXPIRE（3 RTT）」压成 1 次原子 RTT，直降对话首字延迟。
static STICKY_GET_MODEL_SCRIPT: CachedScript = CachedScript::new(
    r"
local ttl = tonumber(ARGV[1])
local k2 = redis.call('GET', KEYS[1])
if k2 then
    local at2 = redis.call('GET', KEYS[2])
    redis.call('EXPIRE', KEYS[1], ttl)
    if at2 then redis.call('EXPIRE', KEYS[2], ttl) end
    return {k2, at2 or ''}
end
local k1 = redis.call('GET', KEYS[3])
if k1 then
    local at1 = redis.call('GET', KEYS[4])
    redis.call('EXPIRE', KEYS[3], ttl)
    if at1 then redis.call('EXPIRE', KEYS[4], ttl) end
    return {k1, at1 or ''}
end
return nil
",
);

/// 将规范模型名压成短十六进制标签（隔离 Redis 键且不受 `/` / `:` / `@` 等字符影响）。
fn model_tag(model: &str) -> String {
    let digest = Sha256::digest(model.as_bytes());
    hex::encode(&digest[..4])
}

/// 会话粘性映射的一次命中。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StickyHit {
    pub key: i64,
    /// 这个会话上一次成功请求的时刻；旧映射（升级前写的）没有。
    pub last_used: Option<i64>,
}

impl StickyHit {
    fn parse(key: &str, last_used: Option<&str>) -> Option<Self> {
        Some(Self {
            key: key.parse().ok()?,
            last_used: last_used.and_then(|at| at.parse().ok()),
        })
    }

    /// 提示缓存大概率还热：距上次成功不到 `window_secs`。没有时刻（升级前写的映射）按热算，
    /// 保持此前的行为。
    #[must_use]
    pub fn is_warm(&self, now: i64, window_secs: i64) -> bool {
        self.last_used
            .is_none_or(|at| now.saturating_sub(at) <= window_secs)
    }
}

impl SchedulerRedis {
    fn sess_key(user_id: i64, hash: &str) -> String {
        format!("stick:sess:{{{user_id}}}:v1:{hash}")
    }

    /// 粘性映射的伴随键：该会话上一次**成功**请求的时刻（Unix 秒）。与映射同一个哈希标签，
    /// 单独成键而不是塞进映射的值里——回滚到旧版本时旧版仍能读懂映射本身，不会丢掉全站粘性。
    fn sess_at_key(user_id: i64, hash: &str) -> String {
        format!("stick:sess:{{{user_id}}}:v1:{hash}:at")
    }

    /// 按模型隔离的 L2 粘性键（v2）：防止同一会话内的轻量小模型辅助请求（如 Haiku 标题生成）
    /// 覆盖主对话大模型的 Prompt Cache 亲和账号。
    #[must_use]
    pub fn sticky_model_key(user_id: i64, model: &str, hash: &str) -> String {
        format!("stick:sess:{{{user_id}}}:v2:{}:{hash}", model_tag(model))
    }

    fn sess_model_at_key(user_id: i64, model: &str, hash: &str) -> String {
        format!("stick:sess:{{{user_id}}}:v2:{}:{hash}:at", model_tag(model))
    }

    /// 读会话粘性映射并滑动续期（单次原子 Lua：GET + 条件 EXPIRE，1 RTT）。
    /// 一并带回上一次成功请求的时刻：额度准入据此判断提示缓存是否还热。
    pub async fn sticky_get(&self, user_id: i64, session_hash: &str) -> Option<StickyHit> {
        let key = Self::sess_key(user_id, session_hash);
        let at_key = Self::sess_at_key(user_id, session_hash);
        let pair: Option<Vec<String>> = STICKY_GET_V1_SCRIPT
            .eval(
                &self.client,
                vec![key, at_key],
                vec![SESSION_TTL_SECS.to_string()],
            )
            .await
            .ok()?;
        let pair = pair?;
        let key_str = pair.first()?.as_str();
        let at_str = pair.get(1).map(String::as_str).filter(|s| !s.is_empty());
        StickyHit::parse(key_str, at_str)
    }

    /// 按模型隔离读会话粘性映射（单次 Lua 同时查 v2 与兼容 v1 并滑动续期，1 RTT）：
    /// 优先命中模型专属 `v2`；滚动升级期间若 `v2` 尚无记录则回退读旧 `v1`，零丢温。
    pub async fn sticky_get_for_model(
        &self,
        user_id: i64,
        model: &str,
        session_hash: &str,
    ) -> Option<StickyHit> {
        let v2_key = Self::sticky_model_key(user_id, model, session_hash);
        let v2_at = Self::sess_model_at_key(user_id, model, session_hash);
        let v1_key = Self::sess_key(user_id, session_hash);
        let v1_at = Self::sess_at_key(user_id, session_hash);
        let pair: Option<Vec<String>> = STICKY_GET_MODEL_SCRIPT
            .eval(
                &self.client,
                vec![v2_key, v2_at, v1_key, v1_at],
                vec![SESSION_TTL_SECS.to_string()],
            )
            .await
            .ok()?;
        let pair = pair?;
        let key_str = pair.first()?.as_str();
        let at_str = pair.get(1).map(String::as_str).filter(|s| !s.is_empty());
        StickyHit::parse(key_str, at_str)
    }

    /// 建立/刷新会话粘性映射（尽力而为：失败仅降低 cache 命中，不影响正确性）。
    pub async fn sticky_set(&self, user_id: i64, session_hash: &str, channel_key_id: i64) {
        let now = chrono::Utc::now().timestamp();
        let pipe = self.client.pipeline();
        let queued = async {
            let _: () = pipe
                .set(
                    Self::sess_key(user_id, session_hash),
                    channel_key_id.to_string(),
                    Some(Expiration::EX(SESSION_TTL_SECS)),
                    None,
                    false,
                )
                .await?;
            pipe.set(
                Self::sess_at_key(user_id, session_hash),
                now.to_string(),
                Some(Expiration::EX(SESSION_TTL_SECS)),
                None,
                false,
            )
            .await
        };
        let result: Result<(), fred::error::Error> = match queued.await {
            Ok(()) => pipe.all::<Vec<String>>().await.map(|_| ()),
            Err(err) => Err(err),
        };
        if let Err(err) = result {
            tracing::debug!(error = %err, "sticky_set 失败（忽略）");
        }
    }

    /// 建立/刷新按模型隔离的会话粘性映射（单次 pipeline 双写 `v2` 与回滚兼容 `v1`）。
    /// 新版实例一律优先读 `v2`，不同模型互不覆盖；回滚到旧版实例时仍可读 `v1`。
    pub async fn sticky_set_for_model(
        &self,
        user_id: i64,
        model: &str,
        session_hash: &str,
        channel_key_id: i64,
    ) {
        let now = chrono::Utc::now().timestamp().to_string();
        let key_val = channel_key_id.to_string();
        let ttl = Some(Expiration::EX(SESSION_TTL_SECS));
        let pipe = self.client.pipeline();
        let queued = async {
            let _: () = pipe
                .set(
                    Self::sticky_model_key(user_id, model, session_hash),
                    key_val.as_str(),
                    ttl.clone(),
                    None,
                    false,
                )
                .await?;
            let _: () = pipe
                .set(
                    Self::sess_model_at_key(user_id, model, session_hash),
                    now.as_str(),
                    ttl.clone(),
                    None,
                    false,
                )
                .await?;
            let _: () = pipe
                .set(
                    Self::sess_key(user_id, session_hash),
                    key_val.as_str(),
                    ttl.clone(),
                    None,
                    false,
                )
                .await?;
            pipe.set(
                Self::sess_at_key(user_id, session_hash),
                now.as_str(),
                ttl,
                None,
                false,
            )
            .await
        };
        let result: Result<(), fred::error::Error> = match queued.await {
            Ok(()) => pipe.all::<Vec<String>>().await.map(|_| ()),
            Err(err) => Err(err),
        };
        if let Err(err) = result {
            tracing::debug!(error = %err, "sticky_set_for_model 失败（忽略）");
        }
    }
}

#[cfg(test)]
mod sticky_hit_tests {
    use super::StickyHit;

    #[test]
    fn mappings_parse_with_or_without_the_clock() {
        assert_eq!(
            StickyHit::parse("7", Some("1800000000")),
            Some(StickyHit {
                key: 7,
                last_used: Some(1_800_000_000)
            })
        );
        // 升级前写的映射没有伴随键；伴随键读不懂就当没有，不当作映射坏了
        for clock in [None, Some("garbage"), Some("")] {
            assert_eq!(
                StickyHit::parse("7", clock),
                Some(StickyHit {
                    key: 7,
                    last_used: None
                })
            );
        }
        assert_eq!(StickyHit::parse("not-a-key", Some("1")), None);
    }

    #[test]
    fn warm_means_served_within_the_window_and_unknown_counts_as_warm() {
        let hit = |last_used| StickyHit { key: 1, last_used };
        assert!(hit(Some(1_000)).is_warm(1_270, 270));
        assert!(!hit(Some(1_000)).is_warm(1_271, 270));
        assert!(hit(None).is_warm(9_999_999, 270), "旧映射保持此前行为");
        // 时钟回拨（上一次成功比现在还晚）不会溢出，也算热
        assert!(hit(Some(2_000)).is_warm(1_000, 270));
    }

    #[test]
    fn model_scoped_sticky_keys_isolate_models_within_same_session() {
        use super::SchedulerRedis;
        let opus = SchedulerRedis::sticky_model_key(42, "claude-opus-4-5", "abc123");
        let haiku = SchedulerRedis::sticky_model_key(42, "claude-haiku-4-5", "abc123");
        let legacy = SchedulerRedis::sess_key(42, "abc123");
        assert_ne!(opus, haiku, "同一会话下不同模型必须落入独立粘性键");
        assert_ne!(opus, legacy);
        assert!(opus.starts_with("stick:sess:{42}:v2:"));
        assert!(haiku.starts_with("stick:sess:{42}:v2:"));
        assert_eq!(
            SchedulerRedis::sess_model_at_key(42, "claude-opus-4-5", "abc123"),
            format!("{opus}:at")
        );
    }
}
