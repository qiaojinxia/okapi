//! 会话换了账号（额度用尽、并发满、粘性过期）后，历史里上个账号签发的加密推理项 / 压缩项新账号
//! 验不过（400 `invalid_encrypted_content`）。Codex 这类 `store=false` 的客户端每轮都把整段历史
//! 重发，被拒的密文会一直留在历史里：按（用户, 会话, 账号）记下这个账号拒过的密文摘要，之后落到
//! 同一账号时转发前就去掉，不必每轮先吃一次 400 再重发。新账号自己签发的密文摘要不同，照常保留。
//!
//! 只记在本进程：多实例时各自多吃一次 400 就学会了。只有出过这种 400 的会话才付出解析请求体的代价。

use moka::future::Cache;
use std::collections::HashSet;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

/// （用户, 会话, 账号）。
type Key = (i64, String, i64);

/// 一个会话在一个账号上最多记这么多段密文；超了只是多吃一次 400。
const MAX_DIGESTS: usize = 4096;
/// 会话一天没动静就忘掉：Codex 压缩一次历史，旧密文也就不在了。
const IDLE: Duration = Duration::from_hours(24);

static REJECTED: LazyLock<Cache<Key, Arc<HashSet<u64>>>> = LazyLock::new(|| {
    Cache::builder()
        .max_capacity(20_000)
        .time_to_idle(IDLE)
        .build()
});

/// 这个账号拒过本会话历史里的哪些密文。
pub(super) async fn rejected(
    user_id: i64,
    session: &str,
    channel_key_id: i64,
) -> Option<Arc<HashSet<u64>>> {
    REJECTED
        .get(&(user_id, session.to_owned(), channel_key_id))
        .await
}

/// 记下这个账号拒掉的密文。
pub(super) async fn remember(
    user_id: i64,
    session: &str,
    channel_key_id: i64,
    digests: impl IntoIterator<Item = u64>,
) {
    let key = (user_id, session.to_owned(), channel_key_id);
    let mut known = REJECTED
        .get(&key)
        .await
        .map(|known| (*known).clone())
        .unwrap_or_default();
    for digest in digests {
        if known.len() >= MAX_DIGESTS {
            break;
        }
        known.insert(digest);
    }
    REJECTED.insert(key, Arc::new(known)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remembers_per_account_and_session() {
        let user = 9_000_001;
        assert!(rejected(user, "s", 1).await.is_none());
        remember(user, "s", 1, [7, 8]).await;
        remember(user, "s", 1, [9]).await;
        let known = rejected(user, "s", 1).await.unwrap();
        assert_eq!(known.len(), 3);
        assert!(rejected(user, "s", 2).await.is_none(), "别的账号没拒过");
        assert!(rejected(user, "t", 1).await.is_none(), "别的会话没拒过");
    }
}
