use std::net::SocketAddr;

/// 运行配置（M1：环境变量 + .env；配置中心不引入）。
#[derive(Clone)]
pub struct Config {
    pub database_url: String,
    pub redis_url: String,
    pub bind: SocketAddr,
    pub single_user_mode: bool,
    /// 处理节点标识（billing_records.node / CH node 列）。
    pub node: String,
    /// console 控制面监听地址。
    pub console_bind: std::net::SocketAddr,
    /// ClickHouse HTTP 地址；缺省关闭（chsink 停用，统计 fail-closed）。
    pub clickhouse_url: Option<String>,
    /// NATS 地址；缺省 = 单机直连形态（outbox 由 worker 直接消费）。
    pub nats_url: Option<String>,
    /// 信封加密主密钥（32 字节 hex；TOTP 密钥等敏感字段）。缺省 = 2FA 注册不可用。
    pub master_key: Option<String>,
    /// 独立 `console` 角色可选配置的内网 `gateway` 基址（如 `http://okapi-gateway:80`）。
    /// 配置后 `console` 跳过本地数据面/tokenizer 装配，Playground 与渠道试用经流式 HTTP 桥接至 `gateway`。
    pub gateway_internal_url: Option<String>,
}

impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("database_url", &"[redacted]")
            .field("redis_url", &"[redacted]")
            .field("bind", &self.bind)
            .field("single_user_mode", &self.single_user_mode)
            .field("node", &self.node)
            .field("console_bind", &self.console_bind)
            .field(
                "clickhouse_url",
                &self.clickhouse_url.as_ref().map(|_| "[configured]"),
            )
            .field("nats_url", &self.nats_url.as_ref().map(|_| "[configured]"))
            .field(
                "master_key",
                &self.master_key.as_ref().map(|_| "[redacted]"),
            )
            .field("gateway_internal_url", &self.gateway_internal_url)
            .finish()
    }
}

impl Config {
    /// `needs_redis = false` 给不碰 Redis 的一次性命令（`seal-credentials`、`migrate --dry-run`）：
    /// 没设 `OKAPI_REDIS_URL` 也能跑，`redis_url` 为空串。
    pub fn from_env(needs_redis: bool) -> anyhow::Result<Self> {
        dotenvy::dotenv().ok();
        let database_url = std::env::var("DATABASE_URL")
            .map_err(|_| anyhow::anyhow!("DATABASE_URL 未设置（见 .env.example）"))?;
        let redis_url = match std::env::var("OKAPI_REDIS_URL") {
            Ok(url) => url,
            Err(_) if !needs_redis => String::new(),
            Err(_) => anyhow::bail!("OKAPI_REDIS_URL 未设置（见 .env.example）"),
        };
        let bind = socket_addr("OKAPI_BIND", "127.0.0.1:8080")?;
        let single_user_mode =
            okapi_store::env_config::flag("OKAPI_SINGLE_USER_MODE").unwrap_or(false);
        // 实例名。缺省退到容器/主机名而不是固定串——多副本部署里它是**区分实例**的唯一凭据：
        // 记账的 node 列、以及 surge 的集群在途量表（每个实例只写自己那格）都靠它。
        // 都叫 okapi-1 的话，量表会挤在同一格互相覆盖，集群在途数直接算少。
        // compose 的 `deploy.replicas` 没法给每个副本发不同的环境变量，但 Docker/K8s
        // 都会把 HOSTNAME 设成唯一的容器/Pod 名，正好够用。
        let node = std::env::var("OKAPI_NODE")
            .ok()
            .or_else(|| std::env::var("HOSTNAME").ok())
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "okapi-1".to_owned());
        let clickhouse_url = optional_env("OKAPI_CLICKHOUSE_URL");
        let nats_url = optional_env("OKAPI_NATS_URL");
        let master_key = master_key_from_env();
        if master_key.is_none()
            && non_blank(std::env::var("OKAPI_MASTER_KEY_PREVIOUS").ok()).is_some()
        {
            anyhow::bail!("已配置 OKAPI_MASTER_KEY_PREVIOUS 但未配置活跃的 OKAPI_MASTER_KEY");
        }
        // 主密钥写错（不是 64 位 hex，或密钥环中任一项非法）时启动即拒绝，避免运行到首次写才 500
        if let Some(key) = master_key.as_deref() {
            okapi_store::credential::seal(key, "probe").map_err(|error| {
                anyhow::anyhow!(
                    "OKAPI_MASTER_KEY / OKAPI_MASTER_KEY_PREVIOUS 无效（每项须为 64 位 hex，即 32 字节）：{error}"
                )
            })?;
        }
        let console_bind = socket_addr("OKAPI_CONSOLE_BIND", "127.0.0.1:8081")?;
        let gateway_internal_url = parse_optional_http_url(
            "OKAPI_GATEWAY_INTERNAL_URL",
            std::env::var("OKAPI_GATEWAY_INTERNAL_URL").ok(),
        )?;
        Ok(Self {
            database_url,
            redis_url,
            bind,
            single_user_mode,
            node,
            console_bind,
            clickhouse_url,
            nats_url,
            master_key,
            gateway_internal_url,
        })
    }
}

fn parse_optional_http_url(name: &str, raw: Option<String>) -> anyhow::Result<Option<String>> {
    let Some(trimmed) = raw.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let parsed = url::Url::parse(&trimmed)
        .map_err(|error| anyhow::anyhow!("{name}={trimmed} 不是合法 URL：{error}"))?;
    anyhow::ensure!(
        matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some(),
        "{name}={trimmed} 必须是带主机名的 http/https URL"
    );
    Ok(Some(trimmed.trim_end_matches('/').to_owned()))
}

/// 监听地址：解析失败时报出是哪个变量、写的是什么，而不是一句不带上下文的 `invalid socket address`。
fn socket_addr(name: &str, default: &str) -> anyhow::Result<SocketAddr> {
    let raw = std::env::var(name).unwrap_or_else(|_| default.to_owned());
    raw.trim().parse().map_err(|error| {
        anyhow::anyhow!("{name}={raw} 不是合法的监听地址（如 0.0.0.0:8080）：{error}")
    })
}

/// `.env.example` 的空值表示未配置，与没有该变量一致。
/// 非空错误值必须保留，让加密层拒绝，不能静默改成明文存储。
/// 若同时配置了 `OKAPI_MASTER_KEY_PREVIOUS`（支持逗号分隔多把历史密钥），自动拼入密钥环末尾供轮换解密。
pub fn master_key_from_env() -> Option<String> {
    compose_master_key_ring(
        std::env::var("OKAPI_MASTER_KEY").ok(),
        std::env::var("OKAPI_MASTER_KEY_PREVIOUS").ok(),
    )
}

fn compose_master_key_ring(active: Option<String>, previous: Option<String>) -> Option<String> {
    let active = non_blank(active)?;
    match non_blank(previous) {
        Some(prev) => Some(format!("{active},{prev}")),
        None => Some(active),
    }
}

/// 可选的连接串：空值（compose 里 `${OKAPI_NATS_URL:-}` 展开出来的）与没设一致。
fn optional_env(name: &str) -> Option<String> {
    non_blank(std::env::var(name).ok())
}

fn non_blank(value: Option<String>) -> Option<String> {
    value
        .map(|key| key.trim().to_owned())
        .filter(|key| !key.is_empty())
}

#[cfg(test)]
mod tests {
    use super::{compose_master_key_ring, non_blank};

    #[test]
    fn blank_master_key_is_unconfigured() {
        for value in [None, Some(String::new()), Some(" \n\t ".to_owned())] {
            assert_eq!(non_blank(value), None);
        }
    }

    #[test]
    fn configured_master_key_keeps_encryption_and_rejects_invalid_values() {
        let key = hex::encode([7_u8; 32]);
        let normalized = non_blank(Some(format!("  {key}\n")));
        assert_eq!(normalized.as_deref(), Some(key.as_str()));
        let sealed =
            okapi_store::credential::seal_or_plain(normalized.as_deref(), "fixture").unwrap();
        assert!(okapi_store::credential::is_sealed(&sealed));
        assert!(okapi_store::credential::open(None, &sealed).is_err());
        for invalid in ["not-hex", "00"] {
            let normalized = non_blank(Some(invalid.to_owned()));
            assert_eq!(normalized.as_deref(), Some(invalid));
            assert!(
                okapi_store::credential::seal_or_plain(normalized.as_deref(), "fixture").is_err()
            );
        }
    }

    #[test]
    fn master_key_ring_combines_active_and_previous_keys() {
        let active = hex::encode([7_u8; 32]);
        let prev = hex::encode([8_u8; 32]);
        assert_eq!(compose_master_key_ring(None, Some(prev.clone())), None);
        let ring = compose_master_key_ring(Some(active.clone()), Some(prev.clone())).unwrap();
        let old_ct = okapi_store::credential::seal(&prev, "legacy-secret").unwrap();
        assert_eq!(
            okapi_store::credential::open(Some(&ring), &old_ct).unwrap(),
            "legacy-secret"
        );
        let new_ct = okapi_store::credential::seal(&ring, "fresh-secret").unwrap();
        assert_eq!(
            okapi_store::credential::open(Some(&active), &new_ct).unwrap(),
            "fresh-secret"
        );
    }
}
