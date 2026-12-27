//! 模型级短冷却与 529 过载指数退避（Redis 态，不改动 PG `channel_keys` 表结构）。
//!
//! - `(channel_key, model)` 冷却：用于 `model_not_found` / `DeploymentNotFound` / 地区限制等
//!   单渠道单模型故障，避免误伤同一把 key 上其它可用模型。全部冷却放在一张小表里，选路时整表读一次：
//!   表几乎总是空的，读取代价与候选数无关，写入对所有实例立即可见（不设进程内缓存）。
//! - `529 overloaded_error` 指数退避：`15s → 30s → 60s → 120s → 300s`（10 分钟无新过载自动衰减），
//!   替代此前硬编码 600s 导致的整池雪崩。
use super::SchedulerRedis;
use fred::interfaces::{HashesInterface, KeysInterface};
use okapi_store::CachedScript;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

/// `<channel_key_id>|<模型摘要>` → 冷却到期 unix 秒。
const MODEL_COOLDOWNS_KEY: &str = "cool:models";
/// 写入一条，顺手删掉已到期的；整表活到最晚到期的那条为止。
static MODEL_COOLDOWN_SET_SCRIPT: CachedScript = CachedScript::new(
    r"
    local now = tonumber(ARGV[2])
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
    local last = now
    local all = redis.call('HGETALL', KEYS[1])
    for i = 1, #all, 2 do
        local till = tonumber(all[i + 1])
        if not till or till <= now then
            redis.call('HDEL', KEYS[1], all[i])
        elseif till > last then
            last = till
        end
    end
    if last > now then redis.call('EXPIRE', KEYS[1], last - now) end
    return 1
",
);
const OVERLOAD_WINDOW_SECS: i64 = 600;
const OVERLOAD_FALLBACK_SECS: i64 = 30;
static OVERLOAD_STREAK_SCRIPT: CachedScript = CachedScript::new(
    "local n=redis.call('INCR',KEYS[1]); redis.call('EXPIRE',KEYS[1],ARGV[1]); return n",
);

fn model_tag(model: &str) -> String {
    let digest = Sha256::digest(model.as_bytes());
    hex::encode(&digest[..4])
}

/// 连续过载次数 → 退避秒数（15 → 30 → 60 → 120 → 300）。
#[must_use]
pub fn overload_backoff_for_streak(streak: i64) -> i64 {
    match streak {
        ..=1 => 15,
        2 => 30,
        3 => 60,
        4 => 120,
        _ => 300,
    }
}

impl SchedulerRedis {
    fn model_cooldown_field(channel_key_id: i64, model: &str) -> String {
        format!("{channel_key_id}|{}", model_tag(model))
    }

    fn overload_streak_key(channel_key_id: i64) -> String {
        format!("overload:ck:{{{channel_key_id}}}")
    }

    /// 记录 `(channel_key, model)` 级短冷却（不拉黑整把 key，其它模型不受影响）。
    pub async fn model_cooldown_set(&self, channel_key_id: i64, model: &str, secs: i64) {
        if secs <= 0 {
            return;
        }
        let now = chrono::Utc::now().timestamp();
        let args = vec![
            Self::model_cooldown_field(channel_key_id, model),
            now.to_string(),
            now.saturating_add(secs).to_string(),
        ];
        if let Err(err) = MODEL_COOLDOWN_SET_SCRIPT
            .eval::<i64, _, _>(&self.client, vec![MODEL_COOLDOWNS_KEY.to_owned()], args)
            .await
        {
            tracing::debug!(error = %err, channel_key_id, model, "model_cooldown_set 失败（忽略）");
        }
    }

    /// 批量查询候选 key 在该模型上的冷却到期时间戳（一条命令；Redis 不可用时 fail-open 返回空表）。
    pub async fn model_cooldown_active(
        &self,
        model: &str,
        channel_key_ids: &[i64],
    ) -> HashMap<i64, i64> {
        if channel_key_ids.is_empty() {
            return HashMap::new();
        }
        let table: HashMap<String, i64> = match self.client.hgetall(MODEL_COOLDOWNS_KEY).await {
            Ok(table) => table,
            Err(err) => {
                tracing::debug!(error = %err, model, "模型冷却读取失败，按没有冷却处理");
                return HashMap::new();
            }
        };
        if table.is_empty() {
            return HashMap::new();
        }
        let now = chrono::Utc::now().timestamp();
        let tag = model_tag(model);
        channel_key_ids
            .iter()
            .filter_map(|&kid| {
                let until = *table.get(&format!("{kid}|{tag}"))?;
                (until > now).then_some((kid, until))
            })
            .collect()
    }

    /// 计算 529 过载的指数退避秒数（连续过载逐步拉长，10 分钟内恢复后清零）。
    pub async fn overload_backoff_secs(&self, channel_key_id: i64) -> i64 {
        let key = Self::overload_streak_key(channel_key_id);
        match OVERLOAD_STREAK_SCRIPT
            .eval::<i64, _, _>(
                &self.client,
                vec![key],
                vec![OVERLOAD_WINDOW_SECS.to_string()],
            )
            .await
        {
            Ok(streak) => overload_backoff_for_streak(streak),
            Err(err) => {
                tracing::debug!(error = %err, channel_key_id, "overload_backoff_secs 失败，回退默认退避");
                OVERLOAD_FALLBACK_SECS
            }
        }
    }

    /// 成功恢复后清除该 key 的过载连续计数。
    pub async fn overload_backoff_reset(&self, channel_key_id: i64) {
        let key = Self::overload_streak_key(channel_key_id);
        let _: Result<i64, _> = self.client.del(key).await;
    }

    /// 运维人工解冷：同时清除指定渠道 key 的 529 退避计数与渠道声明模型的 `(key, model)` 短冷却。
    pub async fn clear_channel_key_cooldowns(&self, channel_key_id: i64, models: &[String]) {
        let fields: Vec<String> = models
            .iter()
            .map(|model| Self::model_cooldown_field(channel_key_id, model))
            .collect();
        tokio::join!(self.overload_backoff_reset(channel_key_id), async {
            if !fields.is_empty() {
                let _: Result<i64, _> = self.client.hdel(MODEL_COOLDOWNS_KEY, fields).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{SchedulerRedis, overload_backoff_for_streak};

    #[test]
    fn overload_backoff_grows_exponentially_and_caps_at_300s() {
        assert_eq!(overload_backoff_for_streak(0), 15);
        assert_eq!(overload_backoff_for_streak(1), 15);
        assert_eq!(overload_backoff_for_streak(2), 30);
        assert_eq!(overload_backoff_for_streak(3), 60);
        assert_eq!(overload_backoff_for_streak(4), 120);
        assert_eq!(overload_backoff_for_streak(5), 300);
        assert_eq!(overload_backoff_for_streak(20), 300);
    }

    #[test]
    fn model_cooldown_fields_isolate_models_on_same_channel_key() {
        let pro = SchedulerRedis::model_cooldown_field(9, "gemini-2.5-pro");
        let flash = SchedulerRedis::model_cooldown_field(9, "gemini-2.5-flash");
        assert_ne!(pro, flash);
        assert!(pro.starts_with("9|"));
        assert!(flash.starts_with("9|"));
    }
}
