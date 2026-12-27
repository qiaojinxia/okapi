use crate::egress::Resolved;
use crate::error::StoreError;
use rand::RngExt;
use sqlx::PgPool;
use std::sync::Arc;

/// 渠道与池成员的不可变静态配置（按 `(channel, pool)` 共享一份 `Arc`，
/// 消除选路快照与热路径克隆候选时的 20+ 次堆分配与 `Value`/`Map` 深拷贝）。
#[derive(Debug, Clone)]
pub struct ChannelStaticConfig {
    pub channel_name: String,
    pub provider: String,
    pub api_base: Option<String>,
    /// 对外模型名 → 上游模型名（无映射则原名透传）。
    pub model_mapping: serde_json::Value,
    /// 不透传给上游的请求顶层字段（channels.settings.strip_request_fields，
    /// new-api rc.23 #6847 对齐；model/messages/stream 受保护不可剥）。
    pub strip_request_fields: Vec<String>,
    /// 允许接入的客户端白名单（channels.settings.allowed_clients）；空列表 = 不限制。
    pub allowed_clients: Vec<String>,
    /// 强制写入请求顶层的字段（channels.settings.inject_request_fields）；
    /// 在 strip 之后浅合并。model/messages/stream/provider 受保护。
    pub inject_request_fields: serde_json::Map<String, serde_json::Value>,
    /// 声明式参数 / Header 条件改写规则（channels.settings.request_overrides）；
    /// 由 providers::request_overrides 解释，store 与调度器不解析其内容。
    pub request_overrides: serde_json::Value,
    /// 上游错误状态码归一化映射（channels.settings.status_code_mapping：`"400" -> 429`）；
    /// 仅影响返回给客户端的 HTTP 状态码，不改动内部故障归类与请求日志记录的真实上游状态。
    pub status_code_mapping: serde_json::Value,
    /// 声明式路由映射（channels.settings.advanced_routes）；
    /// 由 providers::advanced_routes 解释，store 与调度器不解析其内容。
    pub advanced_routes: serde_json::Value,
    /// 跨方言转换会丢工具时怎么办（channels.settings.tool_loss_policy：safe / strict / allow；
    /// None = 缺省 safe，解析见 `okapi_providers::convert::tool_loss::ToolLossPolicy`）。
    pub tool_loss_policy: Option<String>,
    /// 上游数据面版本（channels.settings.api_version）：只对 `azure` 有意义——每个请求
    /// 都要带 `?api-version=`；None = 用 providers 侧缺省。其它 provider 忽略。
    pub api_version: Option<String>,
    /// SigV4 签名区域覆写（channels.settings.aws_region）：只对 `bedrock` 有意义；
    /// None = 从 api_base 主机名解析（IMPLEMENTATION §11.35）。
    pub aws_region: Option<String>,
    /// OAuth token 端点覆写（channels.settings.oauth_token_url）：只对 `anthropic_max` / `codex`
    /// 有意义，测试 mock / 企业代理用；None = 各家官方地址（IMPLEMENTATION §11.38）。
    pub oauth_token_url: Option<String>,
    /// Provider-owned request extensions. Store and scheduler do not interpret their payload.
    pub extensions: serde_json::Value,
    /// 额外请求头（channels.settings.extra_headers）：鉴权 / 逐跳 / Host 等受保护键
    /// 在写入时已拒，热路径再跳过一次。
    pub extra_headers: Vec<(String, String)>,
    /// 能力声明（显式 false 才排除，IMPLEMENTATION §3.8）。
    pub capabilities: serde_json::Value,
    /// 渠道在当前池中的成员角色（`primary` / `backup` / `canary`；来自 `pool_channels.role`）。
    pub pool_role: String,
    /// 渠道在当前池中的标签（来自 `pool_channels.tags`，供护栏 `required_tags / excluded_tags` 匹配）。
    pub pool_tags: Vec<String>,
    /// 渠道在当前池中的模型通配过滤（来自 `pool_channels.model_filter`；None = 不限）。
    pub pool_model_filter: Option<Vec<String>>,
}

/// 渠道候选（channel × channel_key 展开行，按 priority 降序返回）。
#[derive(Debug, Clone)]
// 多个 bool 是彼此独立的渠道开关与调度标记，不是状态机——收成 enum 只会让
// 每处 `cand.xxx` 读法变长而换不来任何不变量。
#[allow(clippy::struct_excessive_bools)]
pub struct ChannelCandidate {
    pub channel_id: i64,
    pub channel_key_id: i64,
    /// 渠道与池成员的共享静态配置（通过 `Deref` 透明读取字段）。
    pub config: Arc<ChannelStaticConfig>,
    /// 已解封的上游凭证（落库为 AES-256-GCM 信封，见 `crate::credential`）。
    pub credential: String,
    pub priority: i32,
    pub weight: i32,
    pub trust_upstream_usage: bool,
    /// key 级并发上限（null = 不限；在途计数在 Redis conc:ck:*）。
    pub max_concurrency: Option<i32>,
    /// key 级 RPM 上限（null = 不限；固定分钟窗在 Redis rpm:ck:*）。
    pub rpm_limit: Option<i32>,
    /// key 级当日消费上限 micro（null = 不限；累计在 Redis spend:ck:*）。
    pub daily_spend_cap_micro: Option<i64>,
    /// 渠道开关：思维链转 <think> 正文（channels.settings.thinking_to_content）。
    pub thinking_to_content: bool,
    /// 渠道开关：按上游响应报告的模型计费（channels.settings.bill_by_response_model，
    /// Sub2API 0.1.175 对齐；映射改名场景计费跟实际模型，价簿无价则回退请求模型）。
    pub bill_by_response_model: bool,
    /// `/v1/responses` 入口对该渠道是否同方言直转（channels.settings.responses_native）。
    /// 缺省：provider=openai 为 true（官方必支持），openai_compat 为 false（兼容上游
    /// 多数只实现 chat，先降级保可用；确认支持的再显式打开）；其它 provider 恒 false。
    pub responses_native: bool,
    /// 出站代理 URL（已解密）：出口绑定解析的结果（IMPLEMENTATION §11.41），None = 直连。
    /// 解析不出代理的候选（停用 / 未分配 / 全组熔断）根本不会出现在候选里——不会退回直连。
    /// 轮换组每次尝试前由 [`ChannelCandidate::reroll_egress`] 重抽。
    pub proxy_url: Option<String>,
    /// 本次尝试走的代理（连接失败归因、会话固定用）；None = 直连。
    pub egress_proxy_id: Option<i64>,
    /// 该代理的在途并发上限（`proxies.max_concurrency`，准入时与 key 租约一起占）；None = 不限。
    pub egress_max_concurrency: Option<i32>,
    /// 轮换组的健康成员（priority 降序）；None = 直连 / 单个代理 / 固定分配。
    pub egress_rotation: Option<Arc<[EgressMember]>>,
    /// 相对成本千分比（缺省 1000；明确零保留，调度除数另取至少 1）。
    pub cost_milli: i64,
    /// 瞬态失败时同一把 key 的重试次数（channels.retry_policy，缺省 1）。
    pub same_key_retries: i16,
    /// 首字窗口秒数（channels.retry_policy，缺省 30）。
    ///
    /// 这一项按渠道配是有实义的：直连官方与经两跳转售的上游，首 token 该等多久
    /// 差一个数量级，一个全局常数要么把慢渠道误判成超时，要么让快渠道的故障
    /// 拖满 30 秒才换。
    pub first_output_timeout_secs: u64,
    /// 所属池在池链里的序号（0 = 主池，1 = 降级池）。调度先耗尽低序号的全部层，
    /// 再进入下一序号——降级池的高优先级渠道也排在主池最低优先级之后。
    pub pool_rank: i32,
    /// 本次尝试是否在 Redis `conc:ck:*` 登记在途：没设并发上限也登记，只计数不拦截。
    /// 快照里的候选恒为 false，由 `least_concurrency` 池的调度队列逐个发出时打开。
    pub count_in_flight: bool,
    /// 本次请求的会话粘性命中了这把 key，且距上次成功请求不到缓存 TTL（缓存大概率还热）。
    /// 额度准入据此对它用保留线而不是放置线。快照里的候选恒为 false，由调度队列发出时打开。
    pub warm_affinity: bool,
}

impl std::ops::Deref for ChannelCandidate {
    type Target = ChannelStaticConfig;

    #[inline]
    fn deref(&self) -> &Self::Target {
        &self.config
    }
}

/// 内置默认池：新渠道缺省加入、未指定池的分组走这里。
pub const DEFAULT_POOL: &str = "default";

/// 轮换组的一个可选出口（已解密）。
#[derive(Debug, Clone)]
pub struct EgressMember {
    pub proxy_id: i64,
    pub url: String,
    pub priority: i32,
    pub weight: i32,
    pub max_concurrency: Option<i32>,
}

/// 最高 priority 层内按 weight 加权随机抽一个（指数时钟，与渠道调度同一抽样法）。
/// `members` 已按 priority 降序。
#[allow(clippy::cast_precision_loss)] // weight 是 i32，f64 精确表示
fn pick_member(members: &[EgressMember]) -> Option<&EgressMember> {
    let top = members.first()?.priority;
    let mut rng = rand::rng();
    members
        .iter()
        .take_while(|m| m.priority == top)
        .map(|m| {
            let uniform = 1.0 - rng.random::<f64>(); // (0,1]，ln 恒有限
            (-uniform.ln() / f64::from(m.weight.max(1)), m)
        })
        .min_by(|a, b| a.0.total_cmp(&b.0))
        .map(|(_, m)| m)
}

/// 候选查询带回的轮换成员 JSON → 解密后的成员表。
pub(crate) fn rotation_members(
    master_key: Option<&str>,
    value: serde_json::Value,
) -> Result<Vec<EgressMember>, StoreError> {
    #[derive(serde::Deserialize)]
    struct Raw {
        id: i64,
        url: String,
        priority: i32,
        weight: i32,
        #[serde(default)]
        max_concurrency: Option<i32>,
    }
    let raw: Vec<Raw> = serde_json::from_value(value)
        .map_err(|_| StoreError::InvalidData("egress_rotation_members"))?;
    raw.into_iter()
        .map(|m| {
            let stored =
                hex::decode(&m.url).map_err(|_| StoreError::InvalidData("egress_rotation_url"))?;
            Ok(EgressMember {
                proxy_id: m.id,
                url: crate::credential::open(master_key, &stored)?,
                priority: m.priority,
                weight: m.weight,
                max_concurrency: m.max_concurrency,
            })
        })
        .collect()
}

pub(crate) fn extra_headers_from(value: Option<serde_json::Value>) -> Vec<(String, String)> {
    value
        .and_then(|v| v.as_object().cloned())
        .map(|obj| {
            obj.into_iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

impl ChannelCandidate {
    /// 获取静态配置的写时复制可变引用（仅供局部改写或测试构造，热路径零克隆）。
    #[inline]
    pub fn config_mut(&mut self) -> &mut ChannelStaticConfig {
        Arc::make_mut(&mut self.config)
    }

    /// 轮换组：每次尝试前重抽一个成员（缓存的候选也逐次重抽，不会一个 TTL 内钉死一个出口）。
    /// 其他绑定不变。
    pub fn reroll_egress(&mut self) {
        if let Some(member) = self.egress_rotation.as_deref().and_then(pick_member) {
            self.proxy_url = Some(member.url.clone());
            self.egress_proxy_id = Some(member.proxy_id);
            self.egress_max_concurrency = member.max_concurrency;
        }
    }

    /// 该候选此刻能不能走 `proxy_id` 这个出口（None = 直连）。会话型连接据此沿用首轮出口：
    /// 轮换组只要它还是健康成员就行，其他绑定必须正好是它。
    #[must_use]
    pub fn egress_admits(&self, proxy_id: Option<i64>) -> bool {
        match &self.egress_rotation {
            Some(members) => proxy_id.is_some_and(|id| members.iter().any(|m| m.proxy_id == id)),
            None => self.egress_proxy_id == proxy_id,
        }
    }

    /// 把出口钉成给定代理（调用方先用 [`Self::egress_admits`] 判过）。并发上限取候选里
    /// 该代理的现值（轮换成员表或本身的出口），钉住的代理已不在其中时沿用候选原值。
    pub fn pin_egress(&mut self, proxy_id: Option<i64>, proxy_url: Option<String>) {
        if let Some(member) = self
            .egress_rotation
            .as_deref()
            .and_then(|members| members.iter().find(|m| Some(m.proxy_id) == proxy_id))
        {
            self.egress_max_concurrency = member.max_concurrency;
        }
        self.egress_proxy_id = proxy_id;
        self.proxy_url = proxy_url;
    }

    /// 解析上游实际模型名（精确 > 通配 `*` > 正则 `re:...`）。
    #[must_use]
    pub fn upstream_model<'a>(&'a self, model: &'a str) -> std::borrow::Cow<'a, str> {
        crate::model_mapping::resolve(&self.model_mapping, model)
    }

    /// 渠道级客户端白名单（`settings.allowed_clients`）：空列表表示不限制；非空时只放行
    /// 识别结果命中白名单的请求（未识别出的空串 `""` 一律拒绝）。
    #[must_use]
    pub fn allows_client(&self, client_type: &str) -> bool {
        self.allowed_clients.is_empty()
            || (!client_type.is_empty()
                && self
                    .allowed_clients
                    .iter()
                    .any(|allowed| allowed == client_type))
    }

    /// 渠道级上游错误状态码归一化（`settings.status_code_mapping`）：未命中或非法时原样返回。
    #[must_use]
    pub fn mapped_error_status(&self, upstream_status: u16) -> u16 {
        let Some(map) = self.status_code_mapping.as_object() else {
            return upstream_status;
        };
        if map.is_empty() {
            return upstream_status;
        }
        let key = upstream_status.to_string();
        map.get(&key)
            .and_then(serde_json::Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .filter(|v| (400..=599).contains(v))
            .unwrap_or(upstream_status)
    }
}

struct MemberMeta {
    role: String,
    enabled: bool,
    tags: Vec<String>,
    model_filter: Option<Vec<String>>,
    allowed_clients: Vec<String>,
    request_overrides: serde_json::Value,
    status_code_mapping: serde_json::Value,
    advanced_routes: serde_json::Value,
}

/// 服务指定模型的可用渠道 key 候选：
/// 渠道启用 + key active + 不在冷却期 + 在池链内 + key 模型子集允许。
///
/// 可见性只有一条规则（IMPLEMENTATION §11.14）：**渠道只服务它所在的池**。
/// `pools` 是有序池链（分组的有序池列表，见 `price_group_pools`；主池在前、其后依次兜底），
/// 返回序 = (池序, 有效优先级降序, key id)；同一渠道同时在两个池里只算进靠前的那个。
/// 有效优先级 / 权重取成员级覆盖（`pool_channels.priority_override / weight_override`），
/// 缺省继承渠道与 key 自身——同一渠道可以在 stable 池当主力、在 fast 池当备胎。
///
/// 未入任何池的渠道（孤儿）对谁都不可达；空池链按 `DEFAULT_POOL` 兜底。
// 一条大查询 + 逐列装配：拆开只会让 SQL 与结构体字段两处失联
#[allow(clippy::too_many_lines)]
pub async fn candidates_for_model(
    pool: &PgPool,
    model: &str,
    pools: &[&str],
    master_key: Option<&str>,
) -> Result<Vec<ChannelCandidate>, StoreError> {
    let model_json = serde_json::json!([model]);
    let chain: Vec<String> = if pools.is_empty() {
        vec![DEFAULT_POOL.to_owned()]
    } else {
        pools.iter().map(|p| (*p).to_owned()).collect()
    };
    let (rows, member_metas) = tokio::try_join!(
        sqlx::query!(
        r#"
        SELECT c.id AS channel_id,
               c.name AS channel_name,
               c.provider,
               c.api_base,
               COALESCE(pc.priority_override, c.priority) AS "priority!",
               c.trust_upstream_usage,
               c.model_mapping,
               COALESCE((c.settings ->> 'thinking_to_content')::boolean, false) AS "thinking_to_content!",
               COALESCE((c.settings ->> 'bill_by_response_model')::boolean, false) AS "bill_by_response_model!",
               c.settings -> 'strip_request_fields' AS strip_request_fields,
               c.settings -> 'inject_request_fields' AS inject_request_fields,
               (c.settings ->> 'responses_native')::boolean AS responses_native,
               NULLIF(c.settings ->> 'tool_loss_policy', '') AS tool_loss_policy,
               NULLIF(c.settings ->> 'api_version', '') AS api_version,
               NULLIF(c.settings ->> 'aws_region', '') AS aws_region,
               NULLIF(c.settings ->> 'oauth_token_url', '') AS oauth_token_url,
               c.settings -> 'extensions' AS extensions,
               ep.mode AS "egress_mode!",
               ep.proxy_id AS "egress_proxy_id?",
               ep.url_ciphertext AS "egress_url?",
               ep.max_concurrency AS "egress_max_concurrency?",
               rot.members AS "egress_members?",
               c.settings -> 'extra_headers' AS extra_headers,
               c.capabilities,
               GREATEST(COALESCE((c.upstream_unit_cost ->> 'relative_cost_milli')::bigint, 1000), 0) AS "cost_milli!",
               c.retry_policy,
               ck.id AS channel_key_id,
               COALESCE(pc.weight_override, ck.weight) AS "weight!",
               ck.max_concurrency,
               ck.rpm_limit,
               ck.daily_spend_cap_micro,
               ck.credential_ciphertext,
               (array_position($2::varchar[], pc.pool_code::varchar) - 1) AS "pool_rank!"
        FROM channels c
        JOIN channel_keys ck ON ck.channel_id = c.id
        JOIN pool_channels pc ON pc.channel_id = c.id AND pc.pool_code = ANY($2::varchar[])
        -- 出口（§11.41）：初抽一个；轮换组另带健康成员表供每次尝试重抽
        CROSS JOIN LATERAL egress_pick(c.id, ck.id, true) ep
        LEFT JOIN LATERAL (
            SELECT json_agg(json_build_object(
                       'id', p.id, 'url', encode(p.url_ciphertext, 'hex'),
                       'priority', m.priority, 'weight', m.weight,
                       'max_concurrency', p.max_concurrency)
                   ORDER BY m.priority DESC, p.id) AS members
            FROM channel_egress e
            JOIN proxy_groups g ON g.code = e.group_code AND g.mode = 'rotate'
            JOIN proxy_group_members m ON m.group_code = g.code
            JOIN proxies p ON p.id = m.proxy_id
            WHERE e.channel_id = c.id AND e.mode = 'group' AND p.status = 1
              AND (p.cooldown_until IS NULL OR p.cooldown_until <= now())
        ) rot ON true
        WHERE c.status = 1
          AND c.deleted_at IS NULL
          AND c.models @> $1
          AND ck.status = 1
          AND (ck.cooldown_until IS NULL OR ck.cooldown_until < now())
          AND (ck.model_subset IS NULL OR ck.model_subset @> $1)
          -- 绑了出口却解析不出代理：不可调度（绝不退回直连）
          AND (ep.mode = 'direct' OR ep.proxy_id IS NOT NULL)
        ORDER BY array_position($2::varchar[], pc.pool_code::varchar),
                 COALESCE(pc.priority_override, c.priority) DESC,
                 ck.id
        "#,
        model_json,
        &chain
        )
        .fetch_all(pool),
        sqlx::query_as::<
            _,
            (
                String,
                i64,
                String,
                bool,
                serde_json::Value,
                Option<serde_json::Value>,
                Option<serde_json::Value>,
                Option<serde_json::Value>,
                Option<serde_json::Value>,
                Option<serde_json::Value>,
            ),
        >(
            r"SELECT pc.pool_code, pc.channel_id, pc.role, pc.enabled, pc.tags, pc.model_filter,
                     c.settings -> 'allowed_clients',
                     c.settings -> 'request_overrides',
                     c.settings -> 'status_code_mapping',
                     c.settings -> 'advanced_routes'
              FROM pool_channels pc
              JOIN channels c ON c.id = pc.channel_id
              WHERE pc.pool_code = ANY($1::varchar[]) AND c.deleted_at IS NULL",
        )
        .bind(&chain)
        .fetch_all(pool),
    )?;

    let mut meta_map: std::collections::HashMap<(String, i64), MemberMeta> =
        std::collections::HashMap::with_capacity(member_metas.len());
    for (
        pool_code,
        channel_id,
        role,
        enabled,
        tags,
        model_filter,
        allowed_clients,
        request_overrides,
        status_code_mapping,
        advanced_routes,
    ) in member_metas
    {
        let tags: Vec<String> = serde_json::from_value(tags).unwrap_or_default();
        let model_filter: Option<Vec<String>> =
            model_filter.and_then(|v| serde_json::from_value(v).ok());
        let allowed_clients: Vec<String> = allowed_clients
            .and_then(|v| {
                if v.is_null() {
                    return Some(Vec::new());
                }
                serde_json::from_value(v)
                    .inspect_err(|error| {
                        tracing::warn!(channel_id, %error, "settings.allowed_clients is not a string list; ignored");
                    })
                    .ok()
            })
            .unwrap_or_default();
        meta_map.insert(
            (pool_code, channel_id),
            MemberMeta {
                role,
                enabled,
                tags,
                model_filter,
                allowed_clients,
                request_overrides: request_overrides.unwrap_or(serde_json::Value::Null),
                status_code_mapping: status_code_mapping.unwrap_or(serde_json::Value::Null),
                advanced_routes: advanced_routes.unwrap_or(serde_json::Value::Null),
            },
        );
    }

    // 同一把 key 经两个池各出一行：先跳过在当前池被摘流（enabled = false）的行，
    // 再保留池序靠前的那行（SQL 已按池序排好），这样在主池摘流不影响其在降级池继续服务。
    let mut seen = std::collections::HashSet::new();
    // 故障隔离与路由快照（routing_snapshot::load）一致：单把凭证或代理密文解不开的 key 只摘掉这一行
    // 并记错误日志；只有全部候选行都解不开（例如 master_key 缺失或配错）才向上报错。
    let mut candidate_rows = 0_usize;
    let mut first_row_error: Option<StoreError> = None;
    let candidates: Vec<ChannelCandidate> = rows
        .into_iter()
        .filter_map(|r| {
            let pool_code = usize::try_from(r.pool_rank)
                .ok()
                .and_then(|idx| chain.get(idx))
                .map_or(DEFAULT_POOL, String::as_str);
            let meta = meta_map.get(&(pool_code.to_owned(), r.channel_id));
            if meta.is_some_and(|m| !m.enabled) {
                return None;
            }
            if !seen.insert(r.channel_key_id) {
                return None;
            }
            let (
                pool_role,
                pool_tags,
                pool_model_filter,
                allowed_clients,
                request_overrides,
                status_code_mapping,
                advanced_routes,
            ) = meta.map_or_else(
                || {
                    (
                        "primary".to_owned(),
                        Vec::new(),
                        None,
                        Vec::new(),
                        serde_json::Value::Null,
                        serde_json::Value::Null,
                        serde_json::Value::Null,
                    )
                },
                |m| {
                    (
                        m.role.clone(),
                        m.tags.clone(),
                        m.model_filter.clone(),
                        m.allowed_clients.clone(),
                        m.request_overrides.clone(),
                        m.status_code_mapping.clone(),
                        m.advanced_routes.clone(),
                    )
                },
            );
            Some((
                r,
                pool_role,
                pool_tags,
                pool_model_filter,
                allowed_clients,
                request_overrides,
                status_code_mapping,
                advanced_routes,
            ))
        })
        .filter_map(
            |(
                r,
                pool_role,
                pool_tags,
                pool_model_filter,
                allowed_clients,
                request_overrides,
                status_code_mapping,
                advanced_routes,
            )| {
            candidate_rows += 1;
            let credential = match crate::credential::open(master_key, &r.credential_ciphertext) {
                Ok(credential) => credential,
                Err(error) => {
                    tracing::error!(
                        channel_id = r.channel_id,
                        channel_key_id = r.channel_key_id,
                        %error,
                        "skipping unreadable channel key credential in candidate lookup"
                    );
                    first_row_error.get_or_insert(error);
                    return None;
                }
            };
            let responses_native = responses_native_for(&r.provider, r.responses_native);
            let (same_key_retries, first_output_timeout_secs) =
                retry_knobs(r.retry_policy.as_ref());
            let (proxy_url, egress_proxy_id) = match crate::egress::resolved(
                master_key,
                &r.egress_mode,
                r.egress_proxy_id,
                r.egress_url.as_deref(),
            ) {
                Ok(Resolved::Proxy { id, url }) => (Some(url), Some(id)),
                Ok(Resolved::Direct | Resolved::Unavailable) => (None, None),
                Err(error) => {
                    tracing::error!(
                        channel_id = r.channel_id,
                        channel_key_id = r.channel_key_id,
                        %error,
                        "skipping channel key with unreadable egress credential in candidate lookup"
                    );
                    first_row_error.get_or_insert(error);
                    return None;
                }
            };
            let egress_rotation = match r
                .egress_members
                .map(|members| rotation_members(master_key, members))
                .transpose()
            {
                Ok(members) => members.filter(|m| !m.is_empty()).map(Arc::from),
                Err(error) => {
                    tracing::error!(
                        channel_id = r.channel_id,
                        channel_key_id = r.channel_key_id,
                        %error,
                        "skipping channel key with unreadable rotation egress in candidate lookup"
                    );
                    first_row_error.get_or_insert(error);
                    return None;
                }
            };
            Some(ChannelCandidate {
                channel_id: r.channel_id,
                channel_key_id: r.channel_key_id,
                config: Arc::new(ChannelStaticConfig {
                    channel_name: r.channel_name,
                    provider: r.provider,
                    api_base: r.api_base,
                    model_mapping: r.model_mapping,
                    strip_request_fields: r
                        .strip_request_fields
                        .and_then(|v| {
                            serde_json::from_value(v)
                                .inspect_err(|error| {
                                    // 控制台写入时已校验；读到坏值说明行被改过，按「不剥」走但要留痕
                                    tracing::warn!(channel_id = r.channel_id, %error, "settings.strip_request_fields is not a string list; ignored");
                                })
                                .ok()
                        })
                        .unwrap_or_default(),
                    allowed_clients,
                    inject_request_fields: r
                        .inject_request_fields
                        .and_then(|v| v.as_object().cloned())
                        .unwrap_or_default(),
                    request_overrides,
                    status_code_mapping,
                    advanced_routes,
                    tool_loss_policy: r.tool_loss_policy,
                    api_version: r.api_version,
                    aws_region: r.aws_region,
                    oauth_token_url: r.oauth_token_url,
                    extensions: r.extensions.unwrap_or_default(),
                    extra_headers: extra_headers_from(r.extra_headers),
                    capabilities: r.capabilities,
                    pool_role,
                    pool_tags,
                    pool_model_filter,
                }),
                credential,
                priority: r.priority,
                weight: r.weight,
                trust_upstream_usage: r.trust_upstream_usage,
                max_concurrency: r.max_concurrency,
                rpm_limit: r.rpm_limit,
                daily_spend_cap_micro: r.daily_spend_cap_micro,
                thinking_to_content: r.thinking_to_content,
                bill_by_response_model: r.bill_by_response_model,
                responses_native,
                proxy_url,
                egress_proxy_id,
                egress_max_concurrency: egress_proxy_id.and(r.egress_max_concurrency),
                egress_rotation,
                cost_milli: r.cost_milli,
                same_key_retries,
                first_output_timeout_secs,
                pool_rank: r.pool_rank,
                count_in_flight: false,
                warm_affinity: false,
            })
        })
        .collect();
    if candidate_rows > 0
        && candidates.is_empty()
        && let Some(err) = first_row_error
    {
        return Err(err);
    }
    Ok(candidates)
}

/// `channels.retry_policy` 的两个生效值：(同 key 重试次数, 首字窗口秒)。
pub(crate) fn retry_knobs(policy: Option<&serde_json::Value>) -> (i16, u64) {
    // 已 clamp 进 [min, max]，窄化不可能失败；try_from 只是免掉 `as` 的静默截断
    let same_key_retries =
        i16::try_from(retry_policy_i64(policy, "same_key_retries", 1, 0, 3)).unwrap_or(1);
    let first_output_timeout_secs = u64::try_from(retry_policy_i64(
        policy,
        "first_output_timeout_secs",
        30,
        5,
        300,
    ))
    .unwrap_or(30);
    (same_key_retries, first_output_timeout_secs)
}

/// `settings.responses_native` 的生效值：显式配置只在说 OpenAI 方言的渠道上有意义，
/// anthropic / gemini / custom_pass 渠道无论写什么都走降级链（它们根本没有 /responses）。
#[must_use]
pub fn responses_native_for(provider: &str, configured: Option<bool>) -> bool {
    okapi_domain::provider_contract::native_responses_for(provider).enabled(configured)
}

/// 从 `channels.retry_policy` 取一个整数项，并夹在 [min, max]。
///
/// 夹取而不是照单全收：这是渠道级配置，写错一个 0 或多一个零，代价分别是
/// "永不重试"和"一个坏渠道把请求吊死几分钟"。缺省值 = 夹取前的历史常数，
/// 未配置的渠道行为一字不变。
fn retry_policy_i64(
    policy: Option<&serde_json::Value>,
    key: &str,
    default: i64,
    min: i64,
    max: i64,
) -> i64 {
    policy
        .and_then(|p| p.get(key))
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(default)
        .clamp(min, max)
}

/// custom_pass 渠道点查结果。
pub struct PassChannel {
    pub key_id: i64,
    /// 渠道相对成本（千分比，缺省 1000）：选定渠道时冻结进账单，与候选查询同口径。
    pub cost_milli: i64,
    pub max_concurrency: Option<i32>,
    pub rpm_limit: Option<i32>,
    pub daily_spend_cap_micro: Option<i64>,
    pub api_base: String,
    pub credential: String,
    pub settings: serde_json::Value,
    /// 出口代理（已解密，§11.41）；None = 直连。
    pub proxy_url: Option<String>,
    pub egress_proxy_id: Option<i64>,
    pub egress_max_concurrency: Option<i32>,
}

/// custom_pass 渠道点查（可见性矩阵与候选查询同语义）。
/// videos 任务回源点查结果（channel_key_id → 连接信息）。
#[derive(Debug)]
pub struct ChannelKeyRef {
    pub channel_id: i64,
    pub api_base: Option<String>,
    pub credential: String,
    pub proxy_url: Option<String>,
    pub extra_headers: Vec<(String, String)>,
}

/// videos 轮询/下载回源：按 channel_key_id 点查渠道连接信息（低频路径）。
/// 可见性不复查（任务映射已绑定创建者 user_id）；渠道/key 停用即拒（返回 None）。
pub async fn channel_key_ref(
    pool: &PgPool,
    channel_key_id: i64,
    master_key: Option<&str>,
) -> Result<Option<ChannelKeyRef>, StoreError> {
    let row = sqlx::query!(
        r#"
        SELECT c.id AS channel_id, c.api_base, ck.credential_ciphertext,
               ep.mode AS "egress_mode!", ep.proxy_id AS "egress_proxy_id?",
               ep.url_ciphertext AS "egress_url?",
               c.settings -> 'extra_headers' AS extra_headers
        FROM channel_keys ck
        JOIN channels c ON c.id = ck.channel_id
        CROSS JOIN LATERAL egress_pick(c.id, ck.id, false) ep
        WHERE ck.id = $1 AND ck.status = 1 AND c.status = 1 AND c.deleted_at IS NULL
        "#,
        channel_key_id
    )
    .fetch_optional(pool)
    .await?;
    // 曾经是 from_utf8_lossy：解不出就悄悄发一串替换字符给上游，只会换来一个
    // 难查的 401。信封化后一律走 open，失败即 Err。
    // 回源与创建任务同一出口；出口不可用即视同渠道不可用（返回 None），绝不改走直连
    let Some(r) = row else {
        return Ok(None);
    };
    let proxy_url = match crate::egress::resolved(
        master_key,
        &r.egress_mode,
        r.egress_proxy_id,
        r.egress_url.as_deref(),
    )? {
        Resolved::Direct => None,
        Resolved::Proxy { url, .. } => Some(url),
        Resolved::Unavailable => return Ok(None),
    };
    Ok(Some(ChannelKeyRef {
        channel_id: r.channel_id,
        api_base: r.api_base,
        credential: crate::credential::open(master_key, &r.credential_ciphertext)?,
        proxy_url,
        extra_headers: extra_headers_from(r.extra_headers),
    }))
}

pub async fn custom_pass_channel(
    pool: &PgPool,
    channel_id: i64,
    pools: &[&str],
    master_key: Option<&str>,
) -> Result<Option<PassChannel>, StoreError> {
    #[derive(sqlx::FromRow)]
    struct PassChannelRow {
        api_base: Option<String>,
        settings: serde_json::Value,
        credential_ciphertext: Vec<u8>,
        key_id: i64,
        cost_milli: i64,
        max_concurrency: Option<i32>,
        rpm_limit: Option<i32>,
        daily_spend_cap_micro: Option<i64>,
        egress_mode: String,
        egress_proxy_id: Option<i64>,
        egress_url: Option<Vec<u8>>,
        egress_max_concurrency: Option<i32>,
    }
    let chain: Vec<String> = if pools.is_empty() {
        vec![DEFAULT_POOL.to_owned()]
    } else {
        pools.iter().map(|p| (*p).to_owned()).collect()
    };
    let row = sqlx::query_as::<_, PassChannelRow>(
        r"
        SELECT c.api_base, c.settings, ck.credential_ciphertext, ck.id AS key_id,
               GREATEST(COALESCE((c.upstream_unit_cost ->> 'relative_cost_milli')::bigint, 1000), 0) AS cost_milli,
               ck.max_concurrency, ck.rpm_limit, ck.daily_spend_cap_micro,
               ep.mode AS egress_mode, ep.proxy_id AS egress_proxy_id,
               ep.url_ciphertext AS egress_url, ep.max_concurrency AS egress_max_concurrency
        FROM channels c
        JOIN channel_keys ck ON ck.channel_id = c.id
        CROSS JOIN LATERAL egress_pick(c.id, ck.id, true) ep
        WHERE c.id = $1
          AND c.provider = 'custom_pass'
          AND c.status = 1
          AND c.deleted_at IS NULL
          AND ck.status = 1
          AND (ep.mode = 'direct' OR ep.proxy_id IS NOT NULL)
          -- 可见性与候选查询同一条规则：渠道只服务它所在的池（链内任一池即可）
          AND EXISTS (
                SELECT 1 FROM pool_channels pc
                WHERE pc.channel_id = c.id AND pc.pool_code = ANY($2::varchar[])
          )
        ORDER BY ck.id
        LIMIT 1
        ",
    )
    .bind(channel_id)
    .bind(&chain)
    .fetch_optional(pool)
    .await?;
    row.map(|r| {
        let credential = crate::credential::open(master_key, &r.credential_ciphertext)?;
        let (proxy_url, egress_proxy_id) = match crate::egress::resolved(
            master_key,
            &r.egress_mode,
            r.egress_proxy_id,
            r.egress_url.as_deref(),
        )? {
            Resolved::Proxy { id, url } => (Some(url), Some(id)),
            Resolved::Direct | Resolved::Unavailable => (None, None),
        };
        Ok(PassChannel {
            key_id: r.key_id,
            cost_milli: r.cost_milli,
            max_concurrency: r.max_concurrency,
            rpm_limit: r.rpm_limit,
            daily_spend_cap_micro: r.daily_spend_cap_micro,
            api_base: r.api_base.unwrap_or_default(),
            credential,
            settings: r.settings,
            proxy_url,
            egress_proxy_id,
            egress_max_concurrency: egress_proxy_id.and(r.egress_max_concurrency),
        })
    })
    .transpose()
}

/// 检查模型是否存在且处于启用状态（`status = 1`）。
pub async fn model_is_active(pool: &PgPool, model_name: &str) -> Result<bool, StoreError> {
    let active = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM models WHERE model_name = $1 AND status = 1)",
    )
    .bind(model_name)
    .fetch_one(pool)
    .await?;
    Ok(active)
}

/// 读取启用且未删除渠道的 `settings` JSON（供账号控制策略缓存回源）。
pub async fn enabled_channel_settings(
    pool: &PgPool,
    channel_id: i64,
) -> Result<Option<serde_json::Value>, StoreError> {
    let settings = sqlx::query_scalar::<_, serde_json::Value>(
        "SELECT settings FROM channels WHERE id = $1 AND deleted_at IS NULL AND status = 1",
    )
    .bind(channel_id)
    .fetch_optional(pool)
    .await?;
    Ok(settings)
}

/// 读取单条渠道 `settings` 中的某个顶层字段（缺失渠道或字段为 NULL 时返回 `None`）。
pub async fn channel_setting_field(
    pool: &PgPool,
    channel_id: i64,
    field: &str,
) -> Result<Option<serde_json::Value>, StoreError> {
    let value: Option<Option<serde_json::Value>> =
        sqlx::query_scalar("SELECT settings -> $2 FROM channels WHERE id = $1")
            .bind(channel_id)
            .bind(field)
            .fetch_optional(pool)
            .await?;
    Ok(value.flatten())
}

/// 读取单条渠道的 `api_base`；返回 `None` 表示渠道不存在，`Some(base)` 表示渠道存在。
pub async fn channel_api_base(
    pool: &PgPool,
    channel_id: i64,
) -> Result<Option<Option<String>>, StoreError> {
    let row: Option<(Option<String>,)> =
        sqlx::query_as("SELECT api_base FROM channels WHERE id = $1")
            .bind(channel_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|(base,)| base))
}

/// 按 `channel_key_id` 反查所属 `channel_id`。
pub async fn channel_id_for_key(
    pool: &PgPool,
    channel_key_id: i64,
) -> Result<Option<i64>, StoreError> {
    let channel_id =
        sqlx::query_scalar::<_, i64>("SELECT channel_id FROM channel_keys WHERE id = $1")
            .bind(channel_key_id)
            .fetch_optional(pool)
            .await?;
    Ok(channel_id)
}

/// 按 `channel_key_id` 反查所属渠道的协议名 `provider`。
pub async fn provider_for_key(
    pool: &PgPool,
    channel_key_id: i64,
) -> Result<Option<String>, StoreError> {
    let provider = sqlx::query_scalar::<_, String>(
        "SELECT c.provider FROM channels c JOIN channel_keys k ON k.channel_id = c.id WHERE k.id = $1",
    )
    .bind(channel_key_id)
    .fetch_optional(pool)
    .await?;
    Ok(provider)
}

mod health;
pub use health::*;
