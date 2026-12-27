//! 尽力统计的进程内合并写：实时 KPI 秒桶、渠道 key 质量样本与时延样本。
//!
//! 这三样只供看板和选路参考，不参与任何拦截（各类消费上限仍逐笔直写），却曾经每个请求各写一趟
//! Redis。现在登记只改内存、立即返回；空闲时第一笔马上写出，之后 [`FLUSH_INTERVAL`] 内的合成一批。
//! 写入量因此只随实例数增长，不随请求数增长。写失败只留 debug 日志，与逐笔写时相同。
//!
//! 时延样本按到达顺序整批交给脚本逐个折算，结果与逐笔写完全一致。
use super::SchedulerRedis;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// 两次写出的最短间隔，也就是统计可见的最长滞后；`kpi_window` 按它让出还没写齐的那一秒。
pub(super) const FLUSH_INTERVAL: Duration = Duration::from_millis(200);
/// 收尾写出的时限：Redis 不可达时不拖住停机。
const FLUSH_TIMEOUT: Duration = Duration::from_secs(2);
/// 每把 key 每批最多留的时延样本：EWMA 每来一个样本旧值只剩七成，再早的已经没有影响。
const MAX_LATENCY_SAMPLES: usize = 64;

#[derive(Default)]
pub(super) struct Batch {
    /// 秒 → `[请求, tokens, 金额 micro, 错误]`
    pub kpi: BTreeMap<i64, [i64; 4]>,
    /// `(渠道 key, 5 分钟桶)` → `(成功, 失败)`
    pub quality: HashMap<(i64, i64), (i64, i64)>,
    pub latency: HashMap<i64, Vec<u32>>,
}

impl Batch {
    fn is_empty(&self) -> bool {
        self.kpi.is_empty() && self.quality.is_empty() && self.latency.is_empty()
    }
}

#[derive(Default)]
struct Pending {
    batch: Batch,
    /// 已有写出任务在跑：它会把后来的一并带走，不必再起。
    flushing: bool,
}

#[derive(Default)]
pub(super) struct SoftStats(Mutex<Pending>);

impl SoftStats {
    fn lock(&self) -> MutexGuard<'_, Pending> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn take(&self) -> Batch {
        std::mem::take(&mut self.lock().batch)
    }

    /// 没有待写的就收工；判断与落标记同一把锁，不会漏掉恰好这时登记的样本。
    fn take_or_stop(&self) -> Option<Batch> {
        let mut pending = self.lock();
        if pending.batch.is_empty() {
            pending.flushing = false;
            return None;
        }
        Some(std::mem::take(&mut pending.batch))
    }
}

impl SchedulerRedis {
    pub(super) fn record_soft(&self, add: impl FnOnce(&mut Batch)) {
        let start = {
            let mut pending = self.soft.lock();
            add(&mut pending.batch);
            !std::mem::replace(&mut pending.flushing, true)
        };
        if start {
            let sched = self.clone();
            tokio::spawn(async move {
                while let Some(batch) = sched.soft.take_or_stop() {
                    sched.write_soft(batch).await;
                    tokio::time::sleep(FLUSH_INTERVAL).await;
                }
            });
        }
    }

    /// 立即写出还攒在内存里的统计：停机收尾、以及写完马上要读的地方。
    pub async fn flush_soft_stats(&self) {
        let batch = self.soft.take();
        if !batch.is_empty() {
            let _ = tokio::time::timeout(FLUSH_TIMEOUT, self.write_soft(batch)).await;
        }
    }

    async fn write_soft(&self, batch: Batch) {
        tokio::join!(
            self.kpi_write(batch.kpi),
            self.channel_key_quality_write(batch.quality),
            self.channel_key_latency_write(batch.latency),
        );
    }
}

/// 追加一个时延样本；超出上限时丢最早的。
pub(super) fn push_latency(samples: &mut Vec<u32>, sample: u32) {
    if samples.len() >= MAX_LATENCY_SAMPLES {
        samples.remove(0);
    }
    samples.push(sample);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_flusher_stops_only_when_nothing_is_waiting() {
        let soft = SoftStats::default();
        {
            let mut pending = soft.lock();
            pending.flushing = true;
            pending.batch.kpi.insert(1, [1, 0, 0, 0]);
        }
        assert!(soft.take_or_stop().is_some());
        assert!(soft.lock().flushing, "刚取走一批，任务还在跑");
        assert!(soft.take_or_stop().is_none());
        assert!(
            !soft.lock().flushing,
            "没有待写的才收工，下一笔要能重新起任务"
        );
    }

    #[test]
    fn latency_samples_keep_the_most_recent_in_order() {
        let mut samples = Vec::new();
        for n in 0..70 {
            push_latency(&mut samples, n);
        }
        assert_eq!(samples.len(), MAX_LATENCY_SAMPLES);
        assert_eq!(samples.first(), Some(&6));
        assert_eq!(samples.last(), Some(&69));
    }

    async fn sched() -> SchedulerRedis {
        okapi_store::test_support::assert_isolated();
        let url = std::env::var("OKAPI_REDIS_URL").unwrap();
        SchedulerRedis::new(okapi_store::connect_redis(&url).await.unwrap())
    }

    /// 并发登记的每一笔都要落到 Redis，一笔不多一笔不少；时延按到达顺序折算，与逐笔写的公式一致。
    #[tokio::test]
    async fn merged_writes_keep_every_count_and_the_latency_order() {
        use fred::interfaces::{HashesInterface, KeysInterface};
        let sched = sched().await;
        let key_id = i64::from(uuid::Uuid::new_v4().as_fields().0) + 1_000_000_000;
        let started = chrono::Utc::now().timestamp();
        let mut tasks = tokio::task::JoinSet::new();
        for worker in 0..8_u64 {
            let sched = sched.clone();
            tasks.spawn(async move {
                for n in 0..100_u64 {
                    sched.kpi_record(3, 5, n % 10 == 0);
                    sched.channel_key_quality_record(key_id, n % 4 != 0);
                    if n % 25 == worker {
                        // 让出去，跨过至少一次写出
                        tokio::time::sleep(Duration::from_millis(60)).await;
                    }
                }
            });
        }
        while tasks.join_next().await.is_some() {}
        let samples = [900_u32, 100, 400, 50, 700];
        for sample in samples {
            sched.channel_key_latency_record(key_id, sample);
            tokio::time::sleep(Duration::from_millis(90)).await;
        }
        // 先等在跑的写出任务收工，再补写剩下的
        tokio::time::sleep(FLUSH_INTERVAL * 3).await;
        sched.flush_soft_stats().await;

        let mut totals = [0_i64; 4];
        for sec in started..=chrono::Utc::now().timestamp() {
            for (sum, key) in totals.iter_mut().zip(SchedulerRedis::kpi_keys(sec)) {
                *sum += sched
                    .client
                    .get::<Option<i64>, _>(key)
                    .await
                    .unwrap()
                    .unwrap_or(0);
            }
        }
        // 同一个 Redis 库上别的用例也可能记 KPI，所以只断言下限；质量样本按 key 隔离，必须精确
        assert!(
            totals[0] >= 800 && totals[1] >= 2_400 && totals[2] >= 4_000 && totals[3] >= 80,
            "{totals:?}"
        );
        let mut quality = (0_i64, 0_i64);
        for bucket in started / 300..=chrono::Utc::now().timestamp() / 300 {
            let key = format!("qual:ck:{key_id}:{bucket}");
            let row: Vec<Option<i64>> = sched.client.hmget(&key, vec!["ok", "err"]).await.unwrap();
            quality.0 += row[0].unwrap_or(0);
            quality.1 += row[1].unwrap_or(0);
        }
        assert_eq!(quality, (600, 200));
        let expected = samples[1..]
            .iter()
            .fold(samples[0], |old, sample| (old * 7 + sample * 3) / 10);
        assert_eq!(sched.channel_key_latency(key_id).await, Some(expected));
    }

    /// 冷却表对任何实例立即可见，只作用于那把 key 的那个模型，写入时顺手清掉到期的。
    #[tokio::test]
    async fn a_model_cooldown_is_visible_at_once_and_expired_rows_are_pruned() {
        use fred::interfaces::HashesInterface;
        let (writer, reader) = (sched().await, sched().await);
        let key_id = i64::from(uuid::Uuid::new_v4().as_fields().0) + 2_000_000_000;
        writer.model_cooldown_set(key_id, "m-short", 1).await;
        writer.model_cooldown_set(key_id, "m-long", 60).await;
        let short = reader.model_cooldown_active("m-short", &[key_id, 7]).await;
        assert_eq!(short.keys().copied().collect::<Vec<_>>(), vec![key_id]);
        assert!(
            reader
                .model_cooldown_active("m-other", &[key_id])
                .await
                .is_empty()
        );
        tokio::time::sleep(Duration::from_millis(2_100)).await;
        assert!(
            reader
                .model_cooldown_active("m-short", &[key_id])
                .await
                .is_empty()
        );
        writer.model_cooldown_set(key_id + 1, "m-long", 60).await;
        let rows: HashMap<String, i64> = reader.client.hgetall("cool:models").await.unwrap();
        let mine = |id: i64| {
            rows.keys()
                .filter(|k| k.starts_with(&format!("{id}|")))
                .count()
        };
        assert_eq!((mine(key_id), mine(key_id + 1)), (1, 1), "到期的那条已删");
        reader
            .clear_channel_key_cooldowns(key_id, &["m-long".to_owned()])
            .await;
        assert!(
            writer
                .model_cooldown_active("m-long", &[key_id])
                .await
                .is_empty()
        );
        assert!(
            !writer
                .model_cooldown_active("m-long", &[key_id + 1])
                .await
                .is_empty()
        );
    }
}
