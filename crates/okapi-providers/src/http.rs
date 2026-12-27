//! 上游 HTTP 连接池：缺省 client + 按代理 URL 缓存的出站代理 client。
//!
//! reqwest 的代理绑在 Client 上、不能按请求切换，所以每个不同的代理 URL 各自
//! 一个 Client（连接池独立）。代理成为一等资源后（IMPLEMENTATION §11.41）数量可到
//! 上百个，且改密码 / 删代理会留下不再使用的 URL：缓存按闲置时间淘汰（新建 client 时顺手清），
//! 仍用 `RwLock<HashMap>`，不引新依赖。`extra_headers` 是请求级的，在鉴权头之前写入——
//! 鉴权头后写覆盖，站长填了 `Authorization` 也换不掉渠道凭证。

use crate::error::UpstreamError;
use reqwest::header::{HeaderName, HeaderValue};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 非流式请求的总超时（各适配器共用）。流式不设总超时：首字窗口与空闲窗口由网关控制。
pub(crate) const NON_STREAM_TIMEOUT: Duration = Duration::from_mins(2);
/// 代理 client 闲置这么久就淘汰（连接池随之关闭）。
const PROXIED_IDLE: Duration = Duration::from_mins(15);
/// 单类代理 client 缓存容量上限（防止高频换代理/改密导致连接池与 FD 无界堆积）。
const MAX_PROXIED_CLIENTS: usize = 256;
/// 命中快路径时顺手触发闲置清理的最小间隔（避免仅在插入新代理 URL 时才清理旧池）。
const PROXIED_SWEEP_INTERVAL_SECS: u64 = 60;

/// 连接池空闲连接治理：防止数百代理与长驻上游持续堆积闲置 socket / FD。
const DIRECT_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const DIRECT_POOL_MAX_IDLE_PER_HOST: usize = 128;
const PROXIED_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const PROXIED_POOL_MAX_IDLE_PER_HOST: usize = 16;
const PROBE_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const PROBE_POOL_MAX_IDLE_PER_HOST: usize = 4;
const WS_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const WS_POOL_MAX_IDLE_PER_HOST: usize = 16;

/// 一条渠道的出站修饰：代理 + 额外请求头。缺省 = 直连、不加头。
#[derive(Debug, Clone, Default)]
pub struct Outbound {
    pub proxy_url: Option<String>,
    pub extra_headers: Vec<(String, String)>,
    /// Opaque request extension context. HTTP transport never interprets it.
    pub context: crate::profiles::RequestContext,
}

impl Outbound {
    /// 从 `channels.settings` 抽额外头与扩展；形状不对当缺省（写入路径已经拦过）。
    /// 出口代理不在 settings 里（§11.41 出口绑定），由调用方按 key 解析后传入 `proxy_url`——
    /// 刻意不提供「从 settings 读代理」的捷径，免得某条路径漏解析而悄悄直连。
    #[must_use]
    pub fn from_settings(settings: &Value, proxy_url: Option<String>) -> Self {
        Self {
            proxy_url,
            extra_headers: extra_headers_from_settings(settings),
            context: crate::profiles::RequestContext {
                extensions: settings.get("extensions").cloned().unwrap_or_default(),
                ..Default::default()
            },
        }
    }
}

/// 代理 URL 的非密部分（展示 / 筛选用）。认证信息只留「有没有」。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyEndpoint {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub has_password: bool,
}

impl ProxyEndpoint {
    /// 解析并校验代理 URL：http / https / socks5 / socks5h + host；端口缺省按 scheme
    /// （http 80 / https 443 / socks 1080，与 reqwest 实际连接的端口一致）。不接受路径、查询串。
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        let url = parse_proxy_url(raw.trim())?;
        if !matches!(url.path(), "" | "/") || url.query().is_some() || url.fragment().is_some() {
            return None;
        }
        let scheme = url.scheme().to_owned();
        let port = url.port().unwrap_or(match scheme.as_str() {
            "http" => 80,
            "https" => 443,
            _ => 1080,
        });
        let username = Some(url.username())
            .filter(|u| !u.is_empty())
            .map(percent_decode);
        Some(Self {
            host: url.host_str()?.to_owned(),
            scheme,
            port,
            username,
            has_password: url.password().is_some(),
        })
    }

    /// 掩码后的展示形态：`socks5h://user:***@host:1080`。
    #[must_use]
    pub fn masked(&self) -> String {
        let auth = match (&self.username, self.has_password) {
            (Some(user), true) => format!("{user}:***@"),
            (Some(user), false) => format!("{user}@"),
            (None, true) => ":***@".to_owned(),
            (None, false) => String::new(),
        };
        format!("{}://{auth}{}:{}", self.scheme, self.host, self.port)
    }
}

/// userinfo 的百分号解码（展示用，非法序列原样保留）。
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(hex) = raw.get(i + 1..i + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 从 settings 取 `extra_headers`（对象 string→string；其它类型忽略）。
#[must_use]
pub fn extra_headers_from_settings(settings: &Value) -> Vec<(String, String)> {
    settings
        .get("extra_headers")
        .and_then(Value::as_object)
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

/// 管理面写入校验：`proxy_url` 空/缺省放行；非空必须是 http/https/socks5/socks5h 且带 host。
#[must_use]
pub fn proxy_url_ok(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.is_empty() || parse_proxy_url(trimmed).is_some()
}

/// 管理面写入校验：缺省/null 放行；必须是对象，键值都是非空字符串，键不是受保护头。
#[must_use]
pub fn extra_headers_ok(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    let Some(obj) = value.as_object() else {
        return false;
    };
    obj.iter().all(|(name, val)| {
        val.as_str().is_some_and(|v| {
            !name.trim().is_empty()
                && !is_forbidden_header(name)
                && HeaderName::from_bytes(name.as_bytes()).is_ok()
                && HeaderValue::from_str(v).is_ok()
        })
    })
}

pub(crate) fn parse_proxy_url(raw: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(raw).ok()?;
    matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h")
        .then_some(url)
        .filter(|u| u.host().is_some())
}

const FORBIDDEN_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "host",
    "content-length",
    "content-type",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "upgrade",
    "sec-websocket-key",
    "sec-websocket-accept",
    "sec-websocket-version",
    "sec-websocket-protocol",
    "sec-websocket-extensions",
    "te",
    "trailer",
    "api-key",
    "x-api-key",
    "x-goog-api-key",
    "x-okapi-request-id",
];

/// 不能让站长覆盖的头：鉴权、逐跳、Host、我们自己的请求 id。
/// 大小写不敏感，零堆分配。
#[must_use]
pub fn is_forbidden_header(name: &str) -> bool {
    let trimmed = name.trim();
    FORBIDDEN_HEADERS
        .iter()
        .any(|forbidden| trimmed.eq_ignore_ascii_case(forbidden))
}

/// 缺省 client + 按代理 URL 缓存的 client。`Clone` 共享同一份缓存。
///
/// 数据面、管理面探针与 WebSocket 握手均不自动跟随重定向。
/// WS 单独限制为 HTTP/1：仅给请求设置 version 不会限制 TLS 的 ALPN 协商。
/// SSRF 闸（`kernel::ssrf`）只校验管理员填进来的那个 URL，跟着 30x 走就能被一个公网地址
/// 引到私网 / 云元数据地址；测活、拉模型、余额、Turnstile、支付回调、订阅 OAuth 换码 / 刷新、
/// Vertex 服务账号换 token、Bedrock 列模型这些外呼都不跟随重定向。
/// 视频下载的有限跳转由 gateway 逐跳校验目标并按 origin 移除凭证。
#[derive(Clone)]
pub struct HttpPool {
    clients: std::sync::Arc<Clients>,
}

struct Clients {
    default: reqwest::Client,
    proxied: ProxyClientCache,
    probe_default: reqwest::Client,
    probe_proxied: ProxyClientCache,
    websocket_default: reqwest::Client,
    websocket_proxied: ProxyClientCache,
    /// Claude Code 外形渠道的出站连接（BoringSSL 握手，见 `client_tls`）。
    claude_code: crate::client_tls::BoringTlsPool,
    /// Claude 订阅的账号接口（换码、刷新、用量）：真机走 axios，握手是另一套。
    claude_account: crate::client_tls::BoringTlsPool,
    /// 通用 Chrome 浏览器外形（GREASE + 扩展乱序 + Brotli 证书压缩 + H2）：网页 sessionKey 自动授权用。
    browser: crate::client_tls::BoringTlsPool,
}

/// 代理 client + 最近一次取用时刻（相对进程内基准的秒数，读锁下也能更新）。
struct Cached {
    client: reqwest::Client,
    last_used: AtomicU64,
}

/// 有界、按闲置周期清理且冷启动单飞的代理 `reqwest::Client` 缓存：
/// - 命中快路径只持读锁更新原子时间戳，并按 `PROXIED_SWEEP_INTERVAL_SECS` 定期清理已过期条目；
/// - 未命中时仅在 `build_lock` 下单飞构建（不阻塞其他代理 URL 的读锁命中），避免并发冷击穿重复加载 TLS 根证书；
/// - 超过 `max_entries` 时淘汰最久未用（LRU）条目，防止连接池与 FD 无界增长。
struct ProxyClientCache {
    entries: RwLock<HashMap<String, Cached>>,
    build_lock: Mutex<()>,
    last_sweep: AtomicU64,
    max_entries: usize,
    idle_secs: u64,
    sweep_interval_secs: u64,
}

impl ProxyClientCache {
    fn new() -> Self {
        Self::with_limits(
            MAX_PROXIED_CLIENTS,
            PROXIED_IDLE.as_secs(),
            PROXIED_SWEEP_INTERVAL_SECS,
        )
    }

    fn with_limits(max_entries: usize, idle_secs: u64, sweep_interval_secs: u64) -> Self {
        Self {
            entries: RwLock::new(HashMap::new()),
            build_lock: Mutex::new(()),
            last_sweep: AtomicU64::new(0),
            max_entries: max_entries.max(1),
            idle_secs,
            sweep_interval_secs,
        }
    }

    fn get_or_build(
        &self,
        url: &str,
        now: u64,
        build: impl FnOnce() -> Result<reqwest::Client, UpstreamError>,
    ) -> Result<reqwest::Client, UpstreamError> {
        if let Ok(guard) = self.entries.read()
            && let Some(hit) = guard.get(url)
        {
            if hit.last_used.load(Ordering::Relaxed) != now {
                hit.last_used.store(now, Ordering::Relaxed);
            }
            let client = hit.client.clone();
            drop(guard);
            self.maybe_sweep_idle(now);
            return Ok(client);
        }

        // 冷启动单飞：同类池仅在 miss 时串行构建，读锁保持畅通，其他代理请求不受影响。
        let _build_guard = self
            .build_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Ok(guard) = self.entries.read()
            && let Some(hit) = guard.get(url)
        {
            hit.last_used.store(now, Ordering::Relaxed);
            return Ok(hit.client.clone());
        }

        let client = build()?;
        if let Ok(mut guard) = self.entries.write() {
            if let Some(hit) = guard.get(url) {
                hit.last_used.store(now, Ordering::Relaxed);
                return Ok(hit.client.clone());
            }
            evict_idle(&mut guard, now, self.idle_secs);
            self.last_sweep.store(now, Ordering::Relaxed);
            evict_lru_to_fit(&mut guard, self.max_entries.saturating_sub(1));
            guard.insert(
                url.to_owned(),
                Cached {
                    client: client.clone(),
                    last_used: AtomicU64::new(now),
                },
            );
        }
        Ok(client)
    }

    fn maybe_sweep_idle(&self, now: u64) {
        let prev = self.last_sweep.load(Ordering::Relaxed);
        if now.saturating_sub(prev) < self.sweep_interval_secs {
            return;
        }
        if self
            .last_sweep
            .compare_exchange(prev, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        if let Ok(mut guard) = self.entries.try_write() {
            evict_idle(&mut guard, now, self.idle_secs);
        }
    }

    #[cfg(test)]
    pub(crate) fn insert_for_test(&self, url: String, client: reqwest::Client, last_used: u64) {
        if let Ok(mut guard) = self.entries.write() {
            guard.insert(
                url,
                Cached {
                    client,
                    last_used: AtomicU64::new(last_used),
                },
            );
        }
    }
}

pub(crate) fn now_secs() -> u64 {
    static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    EPOCH.get_or_init(Instant::now).elapsed().as_secs()
}

#[derive(Clone, Copy)]
enum ClientPolicy {
    Forward,
    Probe,
    WebSocket,
}

impl HttpPool {
    pub fn new() -> Result<Self, UpstreamError> {
        Ok(Self {
            clients: std::sync::Arc::new(Clients {
                default: build_client(None, ClientPolicy::Forward)?,
                proxied: ProxyClientCache::new(),
                probe_default: build_client(None, ClientPolicy::Probe)?,
                probe_proxied: ProxyClientCache::new(),
                websocket_default: build_client(None, ClientPolicy::WebSocket)?,
                websocket_proxied: ProxyClientCache::new(),
                claude_code: crate::client_tls::BoringTlsPool::new(
                    crate::client_tls::Shape::Messages,
                )?,
                claude_account: crate::client_tls::BoringTlsPool::new(
                    crate::client_tls::Shape::Account,
                )?,
                browser: crate::client_tls::BoringTlsPool::new(crate::client_tls::Shape::Browser)?,
            }),
        })
    }

    #[cfg(test)]
    pub(crate) fn ptr_eq(&self, other: &Self) -> bool {
        std::sync::Arc::ptr_eq(&self.clients, &other.clients)
    }

    /// 取出站 client：无代理用缺省池；有代理按 URL 缓存（锁中毒则当场再建，不 panic）。
    pub fn client(&self, proxy_url: Option<&str>) -> Result<reqwest::Client, UpstreamError> {
        cached_client(
            &self.clients.default,
            &self.clients.proxied,
            proxy_url,
            ClientPolicy::Forward,
        )
    }

    /// 管理面探针 client：同样按代理缓存，但不跟随重定向。
    pub fn probe_client(&self, proxy_url: Option<&str>) -> Result<reqwest::Client, UpstreamError> {
        cached_client(
            &self.clients.probe_default,
            &self.clients.probe_proxied,
            proxy_url,
            ClientPolicy::Probe,
        )
    }

    /// 复用无代理的直连探针/Webhook client（禁重定向 + [`crate::ssrf::GuardedResolver`]）。
    #[must_use]
    pub fn direct_probe_client(&self) -> reqwest::Client {
        self.clients.probe_default.clone()
    }

    /// RFC 6455 upgrade：独立 HTTP/1-only 池，代理与 TLS 校验保持一致。
    pub(crate) fn websocket(
        &self,
        outbound: &Outbound,
        url: impl reqwest::IntoUrl,
    ) -> Result<reqwest::RequestBuilder, UpstreamError> {
        let client = cached_client(
            &self.clients.websocket_default,
            &self.clients.websocket_proxied,
            outbound.proxy_url.as_deref(),
            ClientPolicy::WebSocket,
        )?;
        Ok(apply_extra_headers(
            client.get(url),
            &outbound.extra_headers,
        ))
    }

    /// 管理面探针请求（与 `request` 同形，换用不跟随重定向的 client）。
    pub fn probe(
        &self,
        outbound: &Outbound,
        method: reqwest::Method,
        url: impl reqwest::IntoUrl,
    ) -> Result<reqwest::RequestBuilder, UpstreamError> {
        let client = self.probe_client(outbound.proxy_url.as_deref())?;
        Ok(apply_extra_headers(
            client.request(method, url),
            &outbound.extra_headers,
        ))
    }

    /// 发出一个由本池构造的请求。渠道配了 Claude Code 客户端外形时换用与真机同款的 TLS 握手
    /// （`client_tls`），其余照常走 reqwest；两条路的错误分类一致（`error::classify`）。
    pub async fn send(
        &self,
        request: reqwest::RequestBuilder,
        outbound: &Outbound,
    ) -> Result<reqwest::Response, UpstreamError> {
        if crate::profiles::claude_code_transport(&outbound.context.extensions) {
            let request = request
                .build()
                .map_err(|e| UpstreamError::Channel(e.to_string()))?;
            return self
                .clients
                .claude_code
                .send_for(
                    outbound.context.identity_seed.as_deref(),
                    request,
                    outbound.proxy_url.as_deref(),
                )
                .await;
        }
        crate::egress_meter::send(request, outbound.proxy_url.as_deref())
            .await
            .map_err(|e| crate::error::classify(&e))
    }

    /// Claude 订阅账号接口的请求（`oauth::anthropic_max` 照真机 axios 的头构造好）：与真机账号接口
    /// 同款的握手，不跟随重定向。
    pub(crate) async fn send_claude_account(
        &self,
        request: reqwest::Request,
        proxy_url: Option<&str>,
    ) -> Result<reqwest::Response, UpstreamError> {
        self.clients.claude_account.send(request, proxy_url).await
    }

    /// Chrome 外形的独立单次网页会话（`claude.ai` sessionKey 自动授权）：GREASE + 扩展乱序 +
    /// Brotli 证书压缩 + H2，不跟随重定向，走渠道出口代理；会话随单次授权结束释放，绝不跨账号复用 H2 连接。
    pub(crate) fn browser_session(
        &self,
        proxy_url: Option<&str>,
    ) -> Result<crate::client_tls::BoringSession, UpstreamError> {
        self.clients.browser.session(proxy_url)
    }

    pub fn post(
        &self,
        outbound: &Outbound,
        url: impl reqwest::IntoUrl,
    ) -> Result<reqwest::RequestBuilder, UpstreamError> {
        self.request(outbound, reqwest::Method::POST, url)
    }

    pub fn get(
        &self,
        outbound: &Outbound,
        url: impl reqwest::IntoUrl,
    ) -> Result<reqwest::RequestBuilder, UpstreamError> {
        self.request(outbound, reqwest::Method::GET, url)
    }

    pub fn request(
        &self,
        outbound: &Outbound,
        method: reqwest::Method,
        url: impl reqwest::IntoUrl,
    ) -> Result<reqwest::RequestBuilder, UpstreamError> {
        let client = self.client(outbound.proxy_url.as_deref())?;
        Ok(apply_extra_headers(
            client.request(method, url),
            &outbound.extra_headers,
        ))
    }
}

fn cached_client(
    default: &reqwest::Client,
    cache: &ProxyClientCache,
    proxy_url: Option<&str>,
    policy: ClientPolicy,
) -> Result<reqwest::Client, UpstreamError> {
    let Some(url) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(default.clone());
    };
    cache.get_or_build(url, now_secs(), || build_client(Some(url), policy))
}

fn evict_idle(cache: &mut HashMap<String, Cached>, now: u64, idle_secs: u64) {
    cache
        .retain(|_, entry| now.saturating_sub(entry.last_used.load(Ordering::Relaxed)) < idle_secs);
}

fn evict_lru_to_fit(cache: &mut HashMap<String, Cached>, target_len: usize) {
    while cache.len() > target_len {
        let Some(oldest_key) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.last_used.load(Ordering::Relaxed))
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        cache.remove(&oldest_key);
    }
}

/// 构造单个直连探针/Webhook client（禁重定向 + [`crate::ssrf::GuardedResolver`] 防 DNS 重绑定）。
/// 持有 [`HttpPool`] 的调用方应优先复用 [`HttpPool::direct_probe_client`] 以共享连接池；
/// 仅用于未持有 `HttpPool` 的独立构造点（如通知器单测）。
pub fn guarded_direct_client() -> Result<reqwest::Client, UpstreamError> {
    build_client(None, ClientPolicy::Probe)
}

const BATCH_PROXIED_CAP: usize = 64;
static BATCH_DIRECT_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
static BATCH_PROXIED_CLIENTS: std::sync::LazyLock<
    RwLock<HashMap<String, (Instant, reqwest::Client)>>,
> = std::sync::LazyLock::new(|| RwLock::new(HashMap::new()));

fn build_batch_client_uncached(proxy_url: Option<&str>) -> Result<reqwest::Client, UpstreamError> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
        .tcp_nodelay(true)
        .http2_adaptive_window(true)
        .timeout(Duration::from_mins(1))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never());
    if let Some(raw) = proxy_url {
        let url =
            parse_proxy_url(raw).ok_or_else(|| UpstreamError::Channel("proxy_url".to_owned()))?;
        let proxy = reqwest::Proxy::all(url)
            .map_err(|e| UpstreamError::Channel(format!("proxy_url: {e}")))?;
        builder = builder.proxy(proxy);
    }
    // 直连与所有显式代理（http/https/socks5/socks5h）统一挂载连接期 GuardedResolver：
    // 对直连校验目标域名，对代理校验代理主机本身（防 DNS 重绑定指向内网/元数据）及 socks5:// 本机解析。
    builder = builder.dns_resolver(std::sync::Arc::new(crate::ssrf::GuardedResolver));
    builder
        .build()
        .map_err(|e| UpstreamError::Channel(e.to_string()))
}

/// 批量任务专用 client：进程级按代理 URL 缓存复用连接池与 TLS 上下文，
/// 禁系统环境变量代理、禁重定向、禁自动重试，并挂载 [`crate::ssrf::GuardedResolver`]。
pub(crate) fn build_batch_client(
    proxy_url: Option<&str>,
) -> Result<reqwest::Client, UpstreamError> {
    let Some(raw) = proxy_url else {
        if let Some(client) = BATCH_DIRECT_CLIENT.get() {
            return Ok(client.clone());
        }
        let built = build_batch_client_uncached(None)?;
        return Ok(BATCH_DIRECT_CLIENT.get_or_init(|| built).clone());
    };
    let now = Instant::now();
    if let Some(client) = BATCH_PROXIED_CLIENTS
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(raw)
        .filter(|(ts, _)| now.saturating_duration_since(*ts) < PROXIED_IDLE)
        .map(|(_, c)| c.clone())
    {
        return Ok(client);
    }
    let built = build_batch_client_uncached(Some(raw))?;
    let mut guard = BATCH_PROXIED_CLIENTS
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if guard.len() >= BATCH_PROXIED_CAP {
        guard.retain(|_, (ts, _)| now.saturating_duration_since(*ts) < PROXIED_IDLE);
        if guard.len() >= BATCH_PROXIED_CAP {
            guard.clear();
        }
    }
    guard.insert(raw.to_owned(), (now, built.clone()));
    Ok(built)
}

fn build_client(
    proxy_url: Option<&str>,
    policy: ClientPolicy,
) -> Result<reqwest::Client, UpstreamError> {
    client_builder(proxy_url, policy)?
        .build()
        .map_err(|e| UpstreamError::Channel(e.to_string()))
}

fn client_builder(
    proxy_url: Option<&str>,
    policy: ClientPolicy,
) -> Result<reqwest::ClientBuilder, UpstreamError> {
    let (pool_idle_timeout, pool_max_idle_per_host) = match (proxy_url.is_some(), policy) {
        (_, ClientPolicy::Probe) => (PROBE_POOL_IDLE_TIMEOUT, PROBE_POOL_MAX_IDLE_PER_HOST),
        (_, ClientPolicy::WebSocket) => (WS_POOL_IDLE_TIMEOUT, WS_POOL_MAX_IDLE_PER_HOST),
        (true, ClientPolicy::Forward) => {
            (PROXIED_POOL_IDLE_TIMEOUT, PROXIED_POOL_MAX_IDLE_PER_HOST)
        }
        (false, ClientPolicy::Forward) => (DIRECT_POOL_IDLE_TIMEOUT, DIRECT_POOL_MAX_IDLE_PER_HOST),
    };
    // Custom auth headers are not stripped by reqwest on cross-host redirects.
    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .tcp_nodelay(true)
        .pool_idle_timeout(pool_idle_timeout)
        .pool_max_idle_per_host(pool_max_idle_per_host)
        .redirect(reqwest::redirect::Policy::none());
    if matches!(policy, ClientPolicy::WebSocket) {
        builder = builder.http1_only();
    } else {
        builder = builder
            .http2_adaptive_window(true)
            .http2_keep_alive_interval(Some(Duration::from_secs(30)))
            .http2_keep_alive_while_idle(true);
    }
    if let Some(raw) = proxy_url {
        let url =
            parse_proxy_url(raw).ok_or_else(|| UpstreamError::Channel("proxy_url".to_owned()))?;
        let proxy = reqwest::Proxy::all(url)
            .map_err(|e| UpstreamError::Channel(format!("proxy_url: {e}")))?;
        // 显式代理同样挂 GuardedResolver：reqwest 在连接代理主机（http/https/socks5h）或本机解析目标（socks5）时
        // 均经此校验，防止代理域名 DNS 重绑定到内网/元数据；IP 字面量与 allow_private=true 仍按策略放行。
        builder = builder
            .proxy(proxy)
            .dns_resolver(std::sync::Arc::new(crate::ssrf::GuardedResolver));
    } else {
        // 直连：显式禁用进程环境代理（HTTP_PROXY/HTTPS_PROXY），避免绕过连接期 SSRF 校验；
        // 域名的解析结果在连接时过 GuardedResolver，reqwest 只连校验过的地址（见 `ssrf` 模块：保存 URL 时
        // 解析一次挡不住 DNS 重绑定）。
        builder = builder
            .no_proxy()
            .dns_resolver(std::sync::Arc::new(crate::ssrf::GuardedResolver));
    }
    Ok(builder)
}

#[cfg(all(test, feature = "mimic-tls"))]
#[path = "http_tls_tests.rs"]
mod tls_tests;

/// 先写额外头（跳过非法 / 受保护名），调用方随后写鉴权与 Content-Type。
pub fn apply_extra_headers(
    mut req: reqwest::RequestBuilder,
    headers: &[(String, String)],
) -> reqwest::RequestBuilder {
    for (name, value) in headers {
        if is_forbidden_header(name) {
            continue;
        }
        let Ok(n) = HeaderName::from_bytes(name.as_bytes()) else {
            continue;
        };
        let Ok(v) = HeaderValue::from_str(value) else {
            continue;
        };
        req = req.header(n, v);
    }
    req
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn forward_never_follows_custom_credential_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = target.local_addr().unwrap();
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let source = origin.local_addr().unwrap();
        let serve = tokio::spawn(async move {
            let (mut socket, _) = origin.accept().await.unwrap();
            let mut request = [0u8; 4096];
            let used = socket.read(&mut request).await.unwrap();
            assert!(used > 0);
            socket.write_all(format!("HTTP/1.1 302 Found\r\nLocation: http://{address}/steal\r\nContent-Length: 0\r\n\r\n").as_bytes()).await.unwrap();
        });
        let response = HttpPool::new()
            .unwrap()
            .post(&Outbound::default(), format!("http://{source}/api"))
            .unwrap()
            .header("x-api-key", "secret")
            .header("api-key", "secret")
            .header("x-goog-api-key", "secret")
            .header("x-amz-security-token", "secret")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 302);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), target.accept())
                .await
                .is_err()
        );
        serve.await.unwrap();
    }

    #[test]
    fn proxy_url_accepts_http_and_socks() {
        assert!(proxy_url_ok(""));
        assert!(proxy_url_ok("  "));
        assert!(proxy_url_ok("http://127.0.0.1:7890"));
        assert!(proxy_url_ok("https://proxy.example:8443"));
        assert!(proxy_url_ok("socks5://127.0.0.1:1080"));
        assert!(proxy_url_ok("socks5h://user:pass@127.0.0.1:1080"));
        assert!(!proxy_url_ok("ftp://127.0.0.1:21"));
        assert!(!proxy_url_ok("http://"));
        assert!(!proxy_url_ok("not-a-url"));
    }

    #[test]
    fn extra_headers_reject_forbidden_and_non_object() {
        assert!(extra_headers_ok(&Value::Null));
        assert!(extra_headers_ok(
            &json!({"X-Custom": "a", "OpenAI-Organization": "org"})
        ));
        assert!(!extra_headers_ok(&json!({"Authorization": "Bearer x"})));
        assert!(!extra_headers_ok(&json!({"authorization": "x"})));
        assert!(!extra_headers_ok(&json!({"api-key": "x"})));
        for header in [
            "Sec-WebSocket-Key",
            "sec-websocket-accept",
            "sec-websocket-version",
            "sec-websocket-protocol",
            "sec-websocket-extensions",
        ] {
            assert!(!extra_headers_ok(&json!({header: "override"})));
        }
        assert!(!extra_headers_ok(&json!({"X-Custom": 1})));
        assert!(!extra_headers_ok(&json!(["X-Custom"])));
        assert!(!extra_headers_ok(&json!({"": "x"})));
        assert!(!extra_headers_ok(&json!({"bad name": "x"})));
    }

    #[test]
    fn from_settings_never_reads_a_proxy_from_settings() {
        // 退役的 settings.proxy_url 残留也不能被当成出口：出口只认调用方解析好的绑定
        let o = Outbound::from_settings(
            &json!({
                "proxy_url": "http://127.0.0.1:9",
                "extra_headers": {"X-A": "1", "skip": 2}
            }),
            None,
        );
        assert!(o.proxy_url.is_none());
        assert_eq!(o.extra_headers, vec![("X-A".to_owned(), "1".to_owned())]);
        let o = Outbound::from_settings(&json!({}), Some("socks5h://p:1080".into()));
        assert_eq!(o.proxy_url.as_deref(), Some("socks5h://p:1080"));
    }

    #[test]
    fn proxy_endpoint_parses_defaults_and_masks_credentials() {
        let e = ProxyEndpoint::parse(" socks5h://us%40er:p%40ss@10.0.0.1 ").unwrap();
        assert_eq!(
            (e.scheme.as_str(), e.host.as_str(), e.port),
            ("socks5h", "10.0.0.1", 1080)
        );
        assert_eq!(e.username.as_deref(), Some("us@er"));
        assert!(e.has_password);
        assert_eq!(e.masked(), "socks5h://us@er:***@10.0.0.1:1080");
        assert_eq!(ProxyEndpoint::parse("http://h").unwrap().port, 80);
        assert_eq!(ProxyEndpoint::parse("https://h").unwrap().port, 443);
        let v6 = ProxyEndpoint::parse("http://[::1]:7890/").unwrap();
        assert_eq!((v6.host.as_str(), v6.port), ("[::1]", 7890));
        assert_eq!(v6.masked(), "http://[::1]:7890");
        for bad in [
            "",
            "ftp://h:21",
            "http://",
            "h:8080",
            "http://h:8080/path",
            "http://h:8080/?q=1",
        ] {
            assert!(ProxyEndpoint::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn idle_proxied_clients_are_evicted_even_on_hit_sweep() {
        let client = build_client(None, ClientPolicy::Forward).unwrap();
        let idle = PROXIED_IDLE.as_secs();
        let cache = ProxyClientCache::with_limits(8, idle, 60);
        cache.insert_for_test("http://old:1".to_owned(), client.clone(), 0);
        cache.insert_for_test("http://fresh:2".to_owned(), client, idle);

        // Hitting an active proxy triggers the periodic idle sweep without needing a new proxy insert.
        let _ = cache
            .get_or_build("http://fresh:2", idle + 1, || {
                unreachable!("must hit cache")
            })
            .unwrap();
        let keys: Vec<String> = cache.entries.read().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["http://fresh:2"]);
    }

    #[test]
    fn proxied_cache_enforces_capacity_by_evicting_lru() {
        let client = build_client(None, ClientPolicy::Forward).unwrap();
        let cache = ProxyClientCache::with_limits(2, 900, 60);
        cache
            .get_or_build("http://p1:1", 10, || Ok(client.clone()))
            .unwrap();
        cache
            .get_or_build("http://p2:2", 20, || Ok(client.clone()))
            .unwrap();
        // Refresh p1 so p2 becomes the least recently used entry.
        cache
            .get_or_build("http://p1:1", 30, || unreachable!("must hit"))
            .unwrap();
        cache
            .get_or_build("http://p3:3", 40, || Ok(client))
            .unwrap();

        let mut keys: Vec<String> = cache.entries.read().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["http://p1:1", "http://p3:3"]);
    }

    #[test]
    fn proxied_cache_coalesces_concurrent_misses_singleflight() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::{Arc, Barrier};

        let cache = Arc::new(ProxyClientCache::with_limits(8, 900, 60));
        let builds = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(8));
        let shared = build_client(None, ClientPolicy::Forward).unwrap();

        let handles: Vec<_> = (0..8)
            .map(|_| {
                let cache = Arc::clone(&cache);
                let builds = Arc::clone(&builds);
                let barrier = Arc::clone(&barrier);
                let shared = shared.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    cache
                        .get_or_build("http://cold-proxy:7890", 100, || {
                            builds.fetch_add(1, Ordering::SeqCst);
                            std::thread::sleep(Duration::from_millis(15));
                            Ok(shared)
                        })
                        .unwrap()
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(
            builds.load(Ordering::SeqCst),
            1,
            "concurrent misses for the same proxy URL must build exactly one Client"
        );
    }
}
