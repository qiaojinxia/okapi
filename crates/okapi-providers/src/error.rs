//! 上游错误分类：对齐 IMPLEMENTATION §3.6 重试矩阵的类别。

use bytes::Bytes;

#[derive(Debug, thiserror::Error)]
pub enum UpstreamError {
    #[error("upstream_connect")]
    Connect(String),

    /// 连接阶段失败（TCP / TLS / 代理隧道 / 连接超时）：请求还没送到上游。
    /// 对外与 `Connect`（超时则与 `Timeout`）同码同语义；单独成类只为把失败归给出口代理
    /// （IMPLEMENTATION §11.41）——`Connect` 还承载凭证解析等非网络的合成原因，不能一并归因。
    /// `proxy_hop`：经代理时错误链能确定坏在代理这一跳（见 [`Self::proxy_hop_failed`]）。
    #[error("upstream_connect")]
    Unreachable {
        timed_out: bool,
        proxy_hop: bool,
        detail: String,
    },

    #[error("upstream_timeout")]
    Timeout,

    /// 非 2xx：body 保留用于 400 类原样转译返回；retry_after 供 429 冷却（§3.4）。
    #[error("upstream_status_{status}")]
    Status {
        status: u16,
        body: Bytes,
        retry_after_secs: Option<i64>,
    },

    /// 建流后传输错误（首字后断流不可回退）。
    #[error("upstream_stream")]
    Stream(String),

    /// A persistent session may already have executed this turn. Never replay it,
    /// even if no output reached the caller before the connection failed.
    #[error("upstream_session")]
    Session {
        reason: &'static str,
        timed_out: bool,
    },

    /// 这份请求组不出发给上游的样子（body 不是对象、协议转换表达不了的内容、渠道覆盖规则拒收……）：
    /// 问题在请求，回客户端 400。渠道自己的毛病用 [`Self::Channel`]，准入被拒用 [`Self::Blocked`]。
    #[error("upstream_build")]
    Build(String),

    /// 渠道在本地就用不了：配置缺项（API 地址、区域、高级路由）、出口代理 / TLS 档案写错、凭证读不出或
    /// 解析失败、OAuth 凭证状态不对。请求还没发出去，问题在渠道不在请求——首字前换下一个渠道；
    /// 全部候选都这样时客户端拿到 502，而不是把锅甩给请求的 400。
    #[error("upstream_channel")]
    Channel(String),

    /// 渠道准入被挡下（并发满、额度窗、渠道停用、并发租约丢失……）：还没发给上游，换下一个候选是安全的；
    /// 对外是 503 `no_available_channel`。原因是不带前缀的短码。
    #[error("no_available_channel")]
    Blocked(String),

    /// 上游回了，但回包用不了（超过大小上限、和适配器对不上）：上游已经处理过，不能换渠道重发；回 502。
    #[error("upstream_response")]
    Response(String),
}

/// reqwest 传输错误的统一分类（各家上游共用）：连接阶段 → `Unreachable`，超时 → `Timeout`，
/// 其余（建流后断开、读体失败）→ `Stream`。
pub(crate) fn classify(e: &reqwest::Error) -> UpstreamError {
    if let Some(unreachable) = UpstreamError::connect_phase(e) {
        unreachable
    } else if e.is_timeout() {
        UpstreamError::Timeout
    } else {
        UpstreamError::Stream(e.to_string())
    }
}

impl UpstreamError {
    /// reqwest 的连接阶段错误 → `Unreachable`；其余返回 None 交给各家自己的分类。
    /// 连接超时同时满足 `is_connect` 与 `is_timeout`，先判连接阶段才不会被归成普通超时。
    #[must_use]
    pub fn connect_phase(e: &reqwest::Error) -> Option<Self> {
        e.is_connect().then(|| Self::Unreachable {
            timed_out: e.is_timeout(),
            proxy_hop: Self::proxy_hop_failed(e),
            detail: e.to_string(),
        })
    }

    /// 经代理的连接失败能否确定是代理这一跳的问题。按 hyper-util 的错误文本识别——它的隧道 /
    /// SOCKS 错误类型不对外公开，没法按类型判断；文本由 `proxy_hop_markers` 单测钉住。
    /// - 连不上代理：TCP / DNS 失败。隧道与 SOCKS 包成 "failed to create underlying connection"；
    ///   http 上游经 HTTP 代理不建隧道，直接是 "tcp connect error" / "dns error"。配了代理时客户端
    ///   只会连代理，这类错误不可能来自目标。
    /// - 代理拒绝认证：HTTP 407、SOCKS5 用户名密码不被接受 / 不支持。
    ///
    /// 其余（隧道或 SOCKS 握手中途断开、代理报目标不可达、目标 TLS 握手失败、超时）分不清是代理
    /// 还是目标：一个上游挂了不能把同一代理上的其他渠道一起熔断，由网关另行核实。
    #[must_use]
    pub fn proxy_hop_failed(e: &reqwest::Error) -> bool {
        const MARKERS: [&str; 8] = [
            "failed to create underlying connection",
            "tcp connect error",
            "tcp open error",
            "dns error",
            "proxy authorization required",
            "credentials not accepted",
            "server does not support user/pass authentication",
            "server implements authentication incorrectly",
        ];
        let mut source = std::error::Error::source(e);
        while let Some(err) = source {
            let text = err.to_string();
            if MARKERS.iter().any(|marker| text.contains(marker)) {
                return true;
            }
            source = err.source();
        }
        false
    }

    /// 首字前是否允许 failover 换渠道（§3.6）。402（上游配额/余额耗尽）同样换渠道；
    /// 账号级错误即使被包在 400 一类的请求错误里（见 [`Self::account_fault`]）也换——
    /// 问题在这把 key，不在请求，换个渠道就能成功。
    #[must_use]
    pub fn retriable_before_first_token(&self) -> bool {
        match self {
            Self::Connect(_)
            | Self::Unreachable { .. }
            | Self::Timeout
            | Self::Stream(_)
            | Self::Channel(_)
            | Self::Blocked(_)
            | Self::Status {
                status: 401 | 402 | 403 | 408 | 429 | 500..=599,
                ..
            } => true,
            Self::Status { .. } => {
                self.account_fault().is_some() || self.channel_model_fault().is_some()
            }
            Self::Build(_) | Self::Response(_) | Self::Session { .. } => false,
        }
    }

    /// 仅当前渠道/区域对该模型不可用的故障（如 `model_not_found`、`DeploymentNotFound`、
    /// `unsupported_country_region_territory`、Gemini 地区限制）：允许首字前换渠道且不拉黑整把 key。
    #[must_use]
    pub fn channel_model_fault(&self) -> Option<crate::account_fault::ChannelModelFault> {
        match self {
            Self::Status { status, body, .. } => {
                crate::account_fault::classify_channel_model(*status, body)
            }
            Self::Connect(_)
            | Self::Unreachable { .. }
            | Self::Timeout
            | Self::Stream(_)
            | Self::Build(_)
            | Self::Channel(_)
            | Self::Blocked(_)
            | Self::Response(_)
            | Self::Session { .. } => None,
        }
    }

    /// 正文明说「这把 key / 账号不能用了」（余额耗尽、组织停用、key 无效）的上游错误。
    /// 只读 `Status` 错误的正文，且只认不回显调用方输入的位置（见 [`crate::account_fault`]）。
    #[must_use]
    pub fn account_fault(&self) -> Option<crate::account_fault::AccountFault> {
        match self {
            Self::Status { body, .. } => crate::account_fault::classify(body),
            Self::Connect(_)
            | Self::Unreachable { .. }
            | Self::Timeout
            | Self::Stream(_)
            | Self::Build(_)
            | Self::Channel(_)
            | Self::Blocked(_)
            | Self::Response(_)
            | Self::Session { .. } => None,
        }
    }

    /// 是否为瞬态失败（§3.6：连接/超时/5xx 允许同 key 先重试 1 次再 failover）。
    #[must_use]
    pub fn is_transient(&self) -> bool {
        match self {
            Self::Connect(_) | Self::Unreachable { .. } | Self::Timeout | Self::Stream(_) => true,
            Self::Status { status, .. } => matches!(status, 500..=528 | 530..=599),
            Self::Build(_)
            | Self::Channel(_)
            | Self::Blocked(_)
            | Self::Response(_)
            | Self::Session { .. } => false,
        }
    }

    /// 稳定 error_code（给客户端与账单）。
    #[must_use]
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::Blocked(_) => "no_available_channel",
            Self::Timeout
            | Self::Unreachable {
                timed_out: true, ..
            }
            | Self::Session {
                timed_out: true, ..
            } => "upstream_timeout",
            Self::Connect(_)
            | Self::Unreachable { .. }
            | Self::Stream(_)
            | Self::Build(_)
            | Self::Channel(_)
            | Self::Response(_)
            | Self::Session { .. } => "upstream_error",
            Self::Status { .. } => "upstream_status",
        }
    }

    /// 上游 HTTP 状态（若有）。
    #[must_use]
    pub fn upstream_status(&self) -> Option<i16> {
        match self {
            Self::Status { status, .. } => i16::try_from(*status).ok(),
            Self::Connect(_)
            | Self::Unreachable { .. }
            | Self::Timeout
            | Self::Stream(_)
            | Self::Build(_)
            | Self::Channel(_)
            | Self::Blocked(_)
            | Self::Response(_)
            | Self::Session { .. } => None,
        }
    }

    /// Retry-After（仅 429/5xx 场景可能存在）。响应头没给时，Google 系把等待时间放在正文的
    /// `RetryInfo.retryDelay` 里，退而读那里。
    #[must_use]
    pub fn retry_after_secs(&self) -> Option<i64> {
        match self {
            Self::Status {
                retry_after_secs,
                body,
                ..
            } => retry_after_secs.or_else(|| crate::retry_after::from_body(body)),
            Self::Connect(_)
            | Self::Unreachable { .. }
            | Self::Timeout
            | Self::Stream(_)
            | Self::Build(_)
            | Self::Channel(_)
            | Self::Blocked(_)
            | Self::Response(_)
            | Self::Session { .. } => None,
        }
    }
}

#[cfg(test)]
#[path = "error_tests.rs"]
mod tests;
