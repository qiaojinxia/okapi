# Okapi 实施文档

> 状态：定稿 v1（2026-08-29）
> 前置阅读：[DESIGN.md](DESIGN.md)（调研结论与倍率计费模型 v3）
> 存储层唯一权威：[docs/database.md](docs/database.md)
> 本文所有「定案」为冻结决策，改动需走文档 PR 说明理由。

## 0. 文档分工

| 文档 | 内容 |
| --- | --- |
| DESIGN.md | 调研（new-api / Sub2API / UI 流派）、计费模型 v3、命名、前端设计 |
| 本文 | 选型定案、3 角色架构与时序、调度/计费/权限/MCP/i18n 实施规范、issue 吸收清单、容量与故障、M0–M4 里程碑与验收、部署附录 |
| docs/database.md | PG 全量 DDL、Redis 键空间与 Lua 契约、ClickHouse 表与 MV、NATS 拓扑 |

## 1. 选型定案

### 1.1 后端（Rust，全新实现）

| 层 | 定案 | 理由 |
| --- | --- | --- |
| 运行时/HTTP | tokio + axum + tower（hyper 1.x，rustls） | TensorZero / Helicone 同款，中间件生态最全 |
| 上游客户端 | reqwest 流式（HTTP/2 连接池）；Claude Code 外形的渠道与 Claude 订阅账号接口走 BoringSSL + hyper HTTP/1.1（`client_tls`，§11.42） | SSE 透传，超时/重试分层控制；握手与真机一致 |
| PostgreSQL | sqlx | 编译期 SQL 校验，契合 fail-fast 文化 |
| Redis | fred | Cluster / pipeline / Lua 脚本缓存支持最好 |
| ClickHouse | clickhouse crate | RowBinary 批写 + async_insert。**M2 过渡**：自研 HTTP JSONEachRow 薄客户端（store::ch，接口已封装），官方 crate 为 M3 性能项 |
| 消息 | async-nats（JetStream） | 官方维护 |
| 金额 | 自研 i64 micro-USD newtype | 计费路径禁浮点，编译期保证；rust_decimal 仅展示层 |
| 状态机 | enum + 穷举 match | 非法状态转移变成编译错误 |
| 配置热更 | arc-swap（PriceBook）+ moka | 读路径无锁零 IO |
| token 计数 | tiktoken-rs（增量） | 流式路径 CPU 可控。**M2 过渡**：预扣估算用 chars/4 启发式（结算以上游 usage 为准），tiktoken 复核随 M3 接入 |
| 限流 | governor（本地兜底）+ Redis GCRA（全局） | 两级限流 |
| 可观测 | tracing + OTLP + metrics-exporter-prometheus | 对齐 Jaeger/Prom |
| API 文档 | utoipa | OpenAPI 自动生成 |
| 工程组织 | cargo workspace：6 crate（domain / pricing / ledger / providers / store / api）+ 单二进制 `okapi gateway\|console\|worker\|all` | 布局见 DESIGN §8.3 |

身份体系补充依赖（M3，§6.4 落地随附）：`argon2`（argon2id 密码散列）、`hmac` + `sha1`（RFC 6238 TOTP）、`aes-gcm`（TOTP 密钥信封加密）、`base32`（otpauth 编码）。支付补充依赖（M4，§11.2）：`md-5`（易支付协议签名，协议既定算法）。Realtime 补充依赖（M4，§4.4）：`tokio-tungstenite`（上游 WS 客户端）+ axum `ws` feature（入口升级）。邮件补充依赖（M4，§11.27）：`lettre`（SMTP 客户端，`tokio1-rustls-tls` + `builder`，不启 native-tls / pool——与 WS 客户端同属"协议客户端"档，不是框架级依赖；此前 SMTP 列 backlog 的理由是"不引冻结外依赖"，§11.27 说明为何改判）。

### 1.2 前端

Vite + React 19 + TS、TanStack Router/Query/Table、Tailwind v4 + shadcn/ui、Recharts(+VChart)、@lobehub/icons、next-themes 多主题（含科技风）、i18next、rust-embed 嵌入二进制。选型论证与信息架构见 DESIGN §9。

### 1.3 存储（定案：PG-only）

| 组件 | 角色 | 可选性 |
| --- | --- | --- |
| PostgreSQL 16+ | 唯一真理源（用户/渠道/定价/计费事件溯源 + outbox） | 必须 |
| Redis 7+ | 余额热账本（Lua reserve/commit）、限流、KPI 秒级计数 | 必须 |
| ClickHouse | 请求明细 + 聚合 MV | 可选；关闭时统计接口 fail-closed 返回 501 |
| NATS JetStream | 计费事件总线 | 分布式必须；单机 `okapi all` 可省略（outbox 由内嵌 worker SKIP LOCKED 直接消费） |

最低部署形态 = PG + Redis 两个容器 + okapi 单二进制。**不支持 MySQL/SQLite**（sqlx 编译期校验绑定单方言；new-api 系 SQLite 用户迁移走 compose 一键 PG）。

### 1.4 明确放弃项

| 放弃 | 理由 |
| --- | --- |
| Consul / 服务注册中心 | 3 角色无服务间常驻调用，K8s DNS / 静态配置足够 |
| 服务间 gRPC | 控制面→数据面通过 PG + NATS epoch 广播通信 |
| MySQL / SQLite 多方言 | 见 §1.3 |
| Semi Design / MUI | 存量流派，new-api 官方已迁出（DESIGN §9.1） |
| 统一协议中间 IR | LiteLLM 式 IR 追不上上游字段变更，按方向拆转换模块（§4.1） |
| 订阅账号转售模式 | Sub2API 商业模式踩 ToS 红线，只吸收其工程设计。**站长把自己的订阅登录进来自用**（§11.36：单用户 / 私有部署，Claude Code / Codex 经网关切换自己的账号）不在此列——那是 §4.3 预留的 `oauth_refresh` 凭证类型 |
| 跨区多活 | 单区 HA 足够，超出目标范围 |

## 2. 系统架构：3 角色

### 2.1 角色与职责

| 角色 | 职责 | 扩缩容 |
| --- | --- | --- |
| **gateway**（数据面） | 鉴权、限流、预扣/结算、渠道调度、SSE 透传、KPI 计数；热路径零跨服务调用（只碰 Redis + 上游） | 按连接数/CPU HPA，无状态 |
| **console**（控制面） | 管理后台 + 用户门户 API、定价 CRUD、PriceBook epoch 编译发布、内置 MCP 端点 | 2 副本 |
| **worker**（异步面） | outbox relay、chsink 写 CH、DLQ、对账 reconciler、通知、分区维护/过期任务 | 按 JetStream consumer 分区 |

模块图见 DESIGN §8.2。

### 2.2 一次请求的完整时序

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant G as gateway
    participant R as Redis
    participant U as 上游 LLM
    participant P as PostgreSQL
    participant N as NATS
    C->>G: POST /v1/chat/completions（stream）
    G->>R: 鉴权缓存 auth:key:{hash}（miss 回源 PG 回填）
    G->>G: 别名解析 + 能力检查 + PriceBook L1 估价（0 IO）
    G->>R: Lua reserve：余额预扣 + RPM/TPM/RPD + 用户并发（同槽原子）
    G->>G: 渠道选择：粘性 L1/L2 → 打分 L3
    G->>R: channel_key 并发信号量 acquire
    G->>U: 转发（首字前只缓冲、不写响应头）
    alt 首字前失败（网络/401/429/5xx）
        G->>G: 重试矩阵 → failover 下一渠道（客户端无感，回到步骤5）
    end
    U-->>G: SSE 首字
    G-->>C: 开始透传（增量 token 计数）
    U-->>G: usage / [DONE]
    G->>R: Lua commit：多退少补（KPI 走同连接 pipeline）
    G->>P: 同事务：billing_records + billing_events + outbox
    G->>N: publish billing.completed（100ms 微批，失败由 outbox 兜底）
    G-->>C: 流结束
    Note over P,N: worker：outbox relay 重投 / chsink 批写 CH / 对账
```

失败分支：上游全部候选失败或空回复 → Lua refund 全额释放 → 记错误日志（log_type=错误，进 CH 可查）→ 返回标准 error_code。

### 2.3 部署形态矩阵

| 形态 | 进程 | 依赖 | 适用 |
| --- | --- | --- | --- |
| 单机 | `okapi all`（一进程含三角色） | PG + Redis（NATS/CH 可选） | 个人站长，≤千万/日裕量充足 |
| Compose 多容器 | gateway ×2 + console + worker | PG + Redis + NATS + CH | 中型站 |
| K8s | gateway HPA、console ×2、worker 按 consumer 分区 | 全量 + PG HA + Redis Cluster | 档位二/三（§12） |

任一形态间迁移只改部署不改代码。

### 2.4 控制面 → 数据面通信

- 定价发布：console 事务内 epoch+1 并写 PriceBook 快照 → NATS `pricing.epoch` 广播 → gateway ArcSwap 原子替换；广播丢失兜底：L1 每 30s 对 `pb:epoch` 轻量校验。
- 鉴权/配置失效：console 直接 DEL Redis 缓存键 + 短 TTL 兜底。
- console 宕机不影响数据面（PriceBook L1 副本继续服务）——故障隔离是 3 角色拆分的核心收益。

## 3. 渠道调度设计

### 3.1 渠道选择流水线

```
候选渠道 = 全部渠道
  → 可见性过滤（用户所属组的 group_channel_bindings 并集；严格隔离开关见 §6.3）
  → 模型过滤（channels.models ∋ canonical model）
  → 能力过滤（请求带 tools/vision/audio 时要求 channels.capabilities 支持，#4066）
  → 状态过滤（channel_keys 非 cooling/rate_limited/quota_exhausted/banned/invalid）
  → 粘性命中（L1/L2，命中直接返回该 channel_key）
  → 按 priority 分层，同层内打分取最优（L3）
```

### 3.2 三层粘性（Sub2API 吸收项 1）

| 层 | 键 | TTL | 语义 |
| --- | --- | --- | --- |
| L1 response_id 绑定（HTTP） | `stick:resp:{uid}:v2:<api_key_id>:<sha256(response_id)>` | 30 天固定 | 原生 JSON/SSE ID → 渠道/key/账号摘要；生成、compact、计数共用，未知或不可用时拒绝，不跨账号/模型降级。契约与边界见 [历史路由](docs/responses-history-routing.md) |
| L2 session 亲和 | `stick:sess:{uid}:v1:<session_hash>` | 1h 滑动 | 会话前缀哈希 → 同 channel_key，提升上游 prompt cache 命中率（直接降低用户账单的 cache_ratio 部分） |
| L3 打分兜底 | — | — | 无粘性时进入 §3.3 |

- L2 键优先取客户端自报的会话 ID：Claude Code 的 `x-claude-code-session-id` 头 → Anthropic 请求体 `metadata.user_id` 里的 session（新版 JSON 串 / 旧版 `_session_<uuid>` 后缀）→ Responses 请求体的 `prompt_cache_key`（Codex CLI 填会话 id）→ 通用会话头（`session_id` / `session-id`（Codex CLI 0.160 起）/ `x-session-id`），都没有才回退前两条消息规范化文本哈希（开场相同的会话会撞键、压缩上下文后同一会话会换键，只是近似）。当前实现哈希 = SHA-256 前 8 字节（xxhash64 为 M3 性能项）。注意 Nginx 默认丢弃带下划线的请求头，部署模板须加 `underscores_in_headers on`（§14.1）。
- 键内嵌哈希算法版本号 `v1`；升级时双写双读一个 TTL 周期后下线旧版。
- L2 亲和目标 key 不可用时走 L3 并刷新映射；L1 历史目标不可用时必须报错，不可替换为另一账号。

### 3.3 打分负载均衡（L3）

```
score = w_err  × EMA(错误率)
      + w_ttft × norm(TTFT p95)
      + w_load × (在途并发 / max_concurrency)
      + w_cost × norm(渠道单位成本 upstream_unit_cost)     ← 成本感知，默认 w_cost=0（#6950）
取同优先级层内 score 最低者；权重全局可配（settings）
```

数据源：gateway 本地滑动窗口 + Redis `ch:stat:{channel_id}` 共享 EMA（5min TTL），CH `mv_channel_5min` 做事后校准展示。

### 3.4 渠道 key 状态机（Sub2API 吸收项 3）

状态：`active / cooling / rate_limited / quota_exhausted / banned / invalid`

| 触发 | 转移 | 恢复 |
| --- | --- | --- |
| 连续 3 次上游 5xx/空回复 | active → cooling（指数退避：60s×2ⁿ，封顶 2h） | 到期自动回 active |
| 请求级连接失败/超时、资源级 403 | 不改变 key 健康状态 | 按重试矩阵回退，避免出口故障禁掉整批凭证 |
| 429 | active → rate_limited（读 Retry-After 秒数或 HTTP 日期、Anthropic/Codex 耗尽窗口重置头；无头 API key 默认 60s，OAuth 默认 5s；显式期限上限 7 天） | 到期自动回 active |
| 529 overloaded | active → rate_limited（显式 Retry-After 优先，无则 600s） | 到期自动回 active |
| OAuth API 401 | 同一账号锁内强制刷新被拒的 token，首字前仅重试一次；仍失败暂时冷却 30s | invalid_grant/缺 refresh_token 仍 invalid；不得覆盖人工封禁或已 invalid 状态 |
| 上游配额/余额耗尽（402 或 429+insufficient_quota body） | active → quota_exhausted | 冷却到次日 0 点（UTC）自动恢复，或人工 |
| 401/403 且凭证刷新失败 | active → invalid | 仅人工（告警通知） |
| 人工封禁/上游封号标志 | → banned | 仅人工 |

状态与 `cooldown_until` 持久化在 PG `channel_keys`，运行态镜像在 Redis `ch:cool:*`；每次状态转移写 audit_logs。

首字后逐个上游事件重置空闲计时，超时终止流并按已产出结算，不重放；客户端心跳不刷新上游计时。全局 `settings.streaming_policy` 可设 `idle_timeout_secs`（1–480，默认 120）及 `heartbeat_secs`（1–60，默认 15），总预算仍为 8 分钟，设置非法时管理写入拒绝，存量非法值回退默认。失败登记不得把人工 banned 或 invalid key 改回临时冷却。

### 3.5 双层并发控制

| 层 | 键 | 说明 |
| --- | --- | --- |
| 用户级 | `conc:{uid}`（并入 reserve Lua，同槽原子） | 上限 = 用户/Key 配置，超限返回 429 error_code |
| 渠道 key 级 | `conc:ck:<channel_key_id>` | 信号量 acquire/release，防单 key 被打挂；泄漏由 TTL + 对账清理 |

### 3.6 重试矩阵（#6722，全局默认 + 渠道级 `retry_policy` 覆盖）

| 错误类别 | 同 key 重试 | failover 换渠道 | 状态机动作 | 计费 |
| --- | --- | --- | --- | --- |
| 连接失败/首字前超时 | 1 次 | 是 | 不计 key 失败次数 | 不计费 |
| 401 / 凭证级 403 | OAuth 401 首字前锁内刷新重试 1 次；其它否 | 是 | API key invalid；OAuth 暂时冷却，invalid_grant/缺刷新凭证 invalid | 不计费 |
| 资源级 403 | 否 | 是 | 不改变 key 状态 | 不计费 |
| 529 | 否 | 是 | 冷却 600s（显式重置时间优先） | 不计费 |
| 429 | 否 | 是 | → rate_limited | 不计费 |
| 上游配额耗尽 | 否 | 是 | → quota_exhausted | 不计费 |
| 5xx | 1 次 | 是 | 计入错误率/冷却计数 | 不计费 |
| 400 参数错误 | 否 | 否 | — | 不计费，原样转译返回 |
| 内容策略拒绝 | 否 | 可配（默认否） | — | 不计费 |
| 首字后断流 | 不可回退 | 否 | 记切换率指标 | 按已产出计费（全局开关可改为不计费） |

#### 3.6.1 请求可靠性对标取舍（2026-10-01）

对照 [sub2api 错误策略](https://github.com/Wei-Shaw/sub2api/blob/main/backend/internal/service/ratelimit_service.go) 与 [new-api 重试策略](https://github.com/QuantumNous/new-api/blob/main/service/relay_error.go)，先落实上述空闲超时、请求级健康归因、OAuth 401 单次恢复、精确冷却与固定窗 Retry-After。现有 worker 已有 `channel_cooldown` 通知，本次扩为 status=2/3/4/6，载荷附最多 20 个 `channel_key_ids`，继续沿用订阅和去重频率闸，人工 banned 不告警。

取舍：
- usage 每帧累积并合并先前快照，末帧缺 usage 无须另加“倒数第二帧”兜底。首字前可重试错误已转网关稳定错误码；400 等不可重试状态保留现有协议转译契约。
- 不添加 429→200 状态映射（SDK 会把失败视为成功），不默认加按 IP 的数据面限流（代理/NAT 会合并合法用户）。
- 文件/文本 batches、通用异步任务、旧 completions/moderations 与 Gemini countTokens 后置，须以实际客户端需求确定鉴权、模型授权以及必要的计费或异步退款契约，不能靠端点直通绕开这些边界。
- 成功响应的订阅窗口采样/调度避让、粘性目标排队、可配置重试矩阵及测试成功自动恢复值得后续独立迭代。恢复必须针对实际模型成功探测，并防止旧探测结果覆盖更新的禁用状态；只测 /models 不足以自动复活 key。

### 3.7 SSE 转发器行为规范（Sub2API 吸收项 2，M1 核心）

1. **首字前只缓冲**：收到上游首个内容事件前，不向客户端写状态码/响应头；此窗口内失败可无痕 failover。
2. **空回复不计费**：流结束但零内容 token → 走 refund 路径并记错误日志。
3. 心跳：透传期间按 `settings.streaming_policy.heartbeat_secs` 注入 `: ping` 注释帧（默认 15s），防中间层空闲断连；首字后上游事件空闲期限独立计算（默认 120s），超时走部分产出结算。固定窗 429 在三种协议错误壳中带 `Retry-After`（该窗剩余秒数）；并发与永久额度失败不伪造重置时间。
4. 增量 token 计数（tiktoken-rs），`trust_upstream_usage=true` 的渠道跳过本地复核直接采用上游 usage（#1790-19）。
5. prompt cache 相关请求/响应头与 usage 字段（`cached_tokens` 等）**原样透传**，parity 套件含专项用例（#3389：Codex CLI 经中转 cache 失效导致费用暴涨）。
6. 客户端提前断开：取消上游请求，按已产出 usage 结算。
7. 行缓冲上限：SSE 扫描器单行缓冲设上限（默认 64MB 可配），防上游超大 base64 图像行耗尽内存。【状态：依赖 eventsource-stream 暂无上限配置，随 M3 自实现 SSE 解析时落地】
8. 请求体上限：32MB（网关不解压请求体，即为有效字节上限；超限 413），防超大体/zip bomb。【已实现】
9. **响应头白名单**（Sub2API 吸收）：【现状（最严形态）】上游响应头默认**全部剥离**，仅重建 content-type 与 SSE 语义头——上游身份/组织/rate-limit 头零泄漏（比可配白名单更严）；cache 与 usage 语义经 body 字段透传（第 5 条），upstream request-id 内录 billing_records 不透出。可配透传名单（settings.response_header_whitelist）列 backlog：现有形态未发现客户端兼容性问题前不放宽。

### 3.8 能力感知路由与成本感知权重（M3 已实现）

- **能力感知**：请求特征探测（tools 数组非空 → needs_tools；消息含图像部件 → needs_vision）；
  渠道 `capabilities` JSONB **显式 `false` 才排除**（未声明 = 放行，迁移友好；如
  `{"tools": false}` 的渠道不再接到带工具请求）。
- **成本感知权重**：同 priority 层内 `有效权重 = weight × 1000 / relative_cost_milli`
  （`channels.upstream_unit_cost.relative_cost_milli`，整数千分比，缺省 1000 = 中性；
  越便宜权重越大）。只影响层内抽样概率，不跨层；非计费路径，不碰金额语义。

## 4. providers crate 规范

### 4.1 模块组织：按方向拆文件（Sub2API 吸收项 5）

```
okapi-providers/src/
├── openai/            # 原生 OpenAI（含 Responses API）
├── anthropic/
├── gemini/
├── deepseek/          # OpenAI 兼容薄封装（兼容通道兜底一切长尾 provider）
├── custom_pass/       # 透传渠道：任意上游路径透明代理（M3，#1454）
├── convert/           # 显式方向转换函数，不做统一 IR
│   ├── openai_to_anthropic.rs
│   ├── anthropic_to_openai.rs
│   ├── openai_to_gemini.rs
│   └── responses_to_chat.rs      # Responses → ChatCompletions 降级（M3，#5209）
└── credentials/       # static_key / oauth_refresh / cloud_sts
```

**内容块转换规则（2026-10-07）**：对端表达得了的照转——内联 PDF 转成 Anthropic `document` 块 /
Gemini `inlineData` / chat `file`，音频转成 Gemini `inlineData`；表达不了的（按 file_id / URL 引用的文件、
对端不收的媒体、未知类型）直接 400 `bad_request`，param = `unsupported_content:<类型>`，**不静默丢弃**——
丢掉后模型在看不到附件的情况下作答，整条 user turn 被丢时还会把上一条 assistant 当成预填续写。
解析不出对象的 tool_call 参数（典型是上一轮被 max_tokens 截断）原文放进 `_raw_arguments`，不换成 `{}`。
**同一条原则的几处边角（2026-10-21）**：①空串消息（Anthropic `"content": ""`）照转成空 chat 消息，只有
末尾的空 assistant（等于没有预填）不下发，否则两条 user 相邻会改变上游看到的轮次；②chat `tool` 消息
在 Gemini 方向必须有函数名——按 `tool_call_id` 对回 assistant 的调用，对不上再认消息自带的 `name`，
都没有就 400 `unsupported_content:tool_call_id`，不把 `functionResponse.name = ""` 送上游；③`tool_use` 缺
`input`（或 null）的 `arguments` 是 `{}`，不是空串；④`thinking_to_content` 遇到分段数组 `content` 时把
`<think>` 块作为首个 `{type:"text"}` 片段插进去、原有片段不动，认不得的 content 形状原样放行。

### 4.2 核心 trait

**2026-10-01 第一批架构落地**：编译期适配器注册表、独立凭证管理与能力执行计划的
具体契约见 [编程客户端与上游适配架构](docs/provider-architecture.md)。下面的 trait 是
早期接口示意；实际继续保留原生请求字节和显式方向转换，执行计划不引入统一 IR。

```rust
#[async_trait]
pub trait Provider: Send + Sync {
    fn id(&self) -> ProviderId;
    fn capabilities(&self) -> &Capabilities;          // tools / vision / audio / cache ...
    fn count_tokens(&self, req: &ChatRequest) -> TokenEstimate;   // 预扣估算
    async fn chat(&self, req: ChatRequest, cred: Credential, cx: CallCx)
        -> Result<ChatStream, ProviderError>;         // 统一 SSE 事件流
}

#[async_trait]
pub trait CredentialProvider: Send + Sync {
    async fn get(&self, key: &ChannelKey) -> Result<Credential, CredError>;
    async fn refresh(&self, key: &ChannelKey) -> Result<Credential, CredError>;
}
```

### 4.3 凭证刷新四步锁（Sub2API 吸收项 4，多副本必需）

```
进程内锁（同实例去重）→ Redis 分布式锁 lock:cred:<key_id>（跨副本去重）
→ 加锁后 DB 重读（他副本可能已刷新）→ 刷新；invalid_grant 时二次重读做竞争恢复
```

主线实现 static_key；`oauth_refresh`（会轮转的 refresh token）于 §11.36 兑现——渠道 key 的凭证是一份
JSON（access / refresh / expires_at），刷新按上面四步走：进程内单飞 → Redis `lock:cred:<key_id>` →
加锁后重读 DB（他副本可能已刷）→ 刷新并按原密文字节条件回写；`invalid_grant` 也仅作废仍匹配
原凭证的 key。请求、后台预刷新与手动刷新共用随机持有者租约，释放时比较持有者。
**临界区有界（2026-10-21）**：租约 90 秒，临界区里每一步都有上限——重读 ≤ 10 秒、上游刷新 ≤ 45 秒、
回写每次 ≤ 10 秒；刷新一成功就续满租约。上游已经让旧 refresh token 作废（Codex 等强制单次轮换），
所以新凭据回写失败时按 200ms / 800ms 间隔再试两次（每次仍以旧值做 CAS：前一次其实已落盘、只是应答丢了，
重试返回 false，`replaced_credential` 读到的就是我们自己写进去的那份）——不重试的话，一次连接抖动就把新三件套
丢掉，下次刷新撞 invalid_grant，账号只能人工重登。token 端点的 `invalid_request` 只有说明里点名
refresh token / grant 才算终态（形状错不能把全部订阅 key 一次性判死）。
策略与重新授权详见 `docs/provider-architecture.md`。Vertex 服务账号（§11.35）不属于这一类：SA 私钥是静态凭证，access token 是它的无状态
派生物，每个 pod 自铸、进程内缓存、不落库，不需要四步锁。

### 4.4 协议覆盖矩阵（2026-08 与 new-api / Sub2API README 核对）

| 端点 | 里程碑 |
| --- | --- |
| /v1/chat/completions（流式+非流式） | M1 |
| /v1/models、/v1/embeddings【已实现：prompt-only 计费 + failover】 | M2 |
| `POST /v1/responses/input_tokens` | 独立鉴权/选路/限流预检，不走生成或消费结算；默认原生，可显式选择 auto/estimate，估算来源必须标记。原生保留工具、多模态与历史引用，本地估算拒绝不透明上下文；协议、限额与边界见 [计数接口说明](docs/responses-token-counting.md)，实际测试结果见 [验证记录](docs/core-api-verification.md) |
| Anthropic /v1/messages（双向：入口协议 + 上游方向）【已实现：`convert/{openai_to_anthropic,anthropic_to_openai}.rs` + 原生客户端 + x-api-key 鉴权；四象限用例全绿。**`POST /v1/messages/count_tokens`**：鉴权 + 模型可见性，**不计费**；有 anthropic 候选则代理上游 `/messages/count_tokens`（tokenizer 对齐 Claude Code），否则本地 `estimate_prompt_tokens`；错误壳 Anthropic】 | M3 |
| Gemini generateContent（双向：入口协议 + 上游方向）【已实现。**上游方向**：`gemini.rs` + `convert/openai_to_gemini.rs`（thoughts 归 reasoning、promptTokenCount 含缓存口径）。**入口**（`gateway/chat.rs::gemini_generate`）：`POST /v1beta/models/{model}:generateContent|streamGenerateContent`，模型名与流式与否都在路径上；鉴权认 Bearer / `x-goog-api-key` / `?key=` 三态（Gemini SDK、gemini-cli 直连）；流式一律 SSE 形态（`alt=sse`，不提供 JSON 数组流），出口无 `[DONE]`；错误壳 google.rpc.Status（`error.{code,message,status}`）。gemini 渠道同方言直转（只重写 URL 模型名，`thinkingConfig` / 内置工具等私有字段全保住；`gemini.rs::MetaScanner` 从 usageMetadata 取 usage）；openai/anthropic 渠道走 `convert/gemini_to_openai.rs`（systemInstruction→system、parts 文本/inlineData/functionCall/functionResponse↔chat 形状、generationConfig→温度/上限/stop、tools functionDeclarations↔chat tools；响应侧 chat→GenerateContentResponse、chat SSE→gemini chunk 流，finishReason+usageMetadata 落最后一个 chunk），anthropic 为两跳 gemini→chat→anthropic。`GET /v1beta/models` 给 `models.list` 形状。backlog：`countTokens`、`embedContent`、`cachedContents` 子资源；`promptTokensDetails` 按 modality 拆分】 | M3 |
| /v1/responses（原生直转 + 降级 ChatCompletions）【已实现。**直转**（`responses.rs`）：渠道 `settings.responses_native`（openai 缺省 true / openai_compat 缺省 false / 其它协议恒降级）时请求只重写 model 原样送上游 `/responses`——previous_response_id / store / include / 内置工具 / `reasoning.{effort,summary}` 全保住（Codex CLI 续聊与推理项依赖这些，降级链会静默丢），事件原文透出、usage 取 response.completed（含 cached / reasoning 细分）；reasoning 后缀注入为 `reasoning.effort`；上游 404/405 = 没有 /responses → 同候选就地改走降级链（不计 failover、不标 key 失败）。**降级**（`convert/responses_to_chat.rs`，#5209）：事件骨架合成 + 两跳（responses→chat→anthropic/gemini）；带 `previous_response_id` / `conversation` 的请求在降级链上 400 `unsupported_content:<字段>`，不静默丢上下文；指名 `tool_choice` 改写成 chat 形状，内置工具的选择 400；上游 `refusal` 以 refusal part / `response.refusal.*` 事件给出。backlog：`GET/DELETE /v1/responses/{id}`、`/input_items`、`/cancel` 子资源（store:false 的 Codex 不需要）】 | M3 |
| /v1/rerank（#1117）、图像/音频/视频（/v1/images、/v1/audio、/v1/videos/*，媒体计费） | M3【images/generations **与 images/edits** 已实现：per_call 按请求 n 预扣、按实际返回张数结算（n=1..10，非法值拒绝），乘数落 pricing_snapshot.media_units；edits 支持 JSON 的 images/mask 引用，以及 multipart 的 image / image[] / mask / prompt；图片 POST 不跟随重定向，超时/5xx 不自动重发，响应上限 64 MiB。流式、Token 定价和 file_id 生命周期仍有缺口，详见 [图片契约](docs/images-contract.md)；仅 openai / openai_compat / azure。rerank 已实现（Jina/Cohere 形状，prompt-only 计费，与 embeddings 共用泛化中继）；audio 已实现——**speech：输入字符数独立存储，定价入口按字符走原 ratio/tiered（站长配置字符价）或 per_call，Token 计数不混入字符；transcriptions：per_call 模式必须（时长无法本地解码），上游 verbose_json 的 duration 若在则记入快照供审计**；multipart 经解析重组转发（boundary 重生成，上游无感）；**videos 已实现（M4 补齐）**：POST /v1/videos 提交即 per_call × seconds 计费（缺省 4s、clamp 1..60，乘数落 pricing_snapshot.media_units；时长无法本地验证，与 transcriptions 立场一致），上游失败退款；GET /v1/videos/{id} 轮询与 /content 流式下载按创建时渠道映射回源（Redis video:task:* 48h，键含 user_id 隔离），不计费；JSON 提交，multipart input_reference 列 backlog】 |
| custom_pass 透传【已实现，语义定案：`/pass/{channel_id}/{*path}`（任意方法）；渠道 provider=custom_pass；settings 必填 `allowed_paths`（前缀白名单，空拒绝——SSRF 第二道闸，第一道是 api_base 固定）与 `billing_model`（models 表 per_call 模型，按次预扣/结算，禁零费裸透传）；可选 `auth_header`/`auth_scheme`（缺省 Authorization: Bearer）；请求体/查询串原样，响应流式回传仅透 content-type】 | M3 |
| thinking-to-content 转换（客户端不支持 reasoning 输出时转正文）【已实现：渠道 settings.thinking_to_content，流式+非流式】 | M3 |
| reasoning effort 模型名后缀（-high/-medium/-low、-thinking、-thinking-128 预算 → 请求参数改写，接在别名解析旁）【已实现：全名直命中优先；openai→reasoning_effort / anthropic→thinking 预算（自动抬 max_tokens）/ gemini→thinkingConfig；计费落基名】 | M3 |
| OpenAI Realtime API（WebSocket 双向 + 音频 token 计费；WS 治理见 §14.4） | M4【实现定案：入口 `GET /v1/realtime?model=`（升级 WS；鉴权 Bearer 头或 `openai-insecure-api-key.<key>` 子协议）；上游 = openai 渠道 api_base 的 ws(s) 形态；**计费时机**：连接时按模型 max_output 预扣一笔，会话内逐 `response.done` 累计 usage（text+audio tokens 合并按模型倍率，audio 独立倍率列 backlog、细分进快照），断开时按累计 commit（无产出全额退款）；治理：per-key WS 连接租约（ZSET 60s 租约/20s 续期，崩溃自然滚出，docs/database.md §2.1 ws:lease:k:*）、上游握手（TCP/TLS 到 101）10s、首消息 30s、空闲 5min、会话上限 8 分钟。**第三轮评审后补**：上游握手 10s 限时放在 `responses_ws::connect_raw` 里（此前只有会话级的 30s 兜底，收了连接不回 101 的慢死上游要占会话槽 30s），超时与建连超时回 `upstream_timeout`；客户端发违规帧（未掩码 / 帧或消息超限 / 非法 UTF-8）时，Realtime 与 Responses WS 两个入口回带状态码的关闭帧（1002 / 1009 / 1007 + 短原因），不再是没有状态码的空关闭；**不校验 Origin**（凭据只有请求头与 `openai-insecure-api-key.` 子协议，没有会被浏览器自动带上的 cookie 会话，CSWSH 不适用，浏览器直连是受支持用法）；会话内余额不足断开时按累计用量 commit，透支最多最后一个 response，是 §4.4 既定取舍。四用例已验收（双向泵计费/零产出退款/限连 429/子协议鉴权）】 |
| Responses WebSocket 入口 | 原生 GET `/v1/responses`、逐轮鉴权/预扣/结算与固定账号连接已实现；14 项模拟上游网关集成测试通过。HTTP/SSE 桥接与 native/http/auto 协议选择已接入，15 项桥接集成测试通过；中途干预和真实供应商联调仍待补齐。契约与实测记录见 `docs/responses-websocket.md`、`docs/core-api-verification.md` |
| Azure OpenAI 上游类型（provider=`azure`：`{endpoint}/openai/deployments/{deployment}/…?api-version=` + `api-key` 头；部署名 = model_mapping 值）【已实现，见 §11.29；chat / embeddings / images / audio 四类端点覆盖；videos / realtime 不路由 azure】 | M4 |
| Bedrock / Vertex AI 上游类型（provider=`bedrock`：InvokeModel + SigV4 / Bedrock API key，Anthropic 方言；provider=`vertex`：服务账号 OAuth，Claude 走 rawPredict、Gemini 走 generateContent） | M4【已实现，见 §11.35（推翻 §11.29 的"不做"）：两家都是"已有方言 + 新传输"，chat 族四入口全覆盖；embeddings / images / audio / videos / realtime 不路由；Bedrock 非 Anthropic 模型（Converse 转换）列 backlog】 |
| 任务型异步中转（Midjourney / Suno / 异步图像/视频：submit → poll/callback → 完成时结算） | **图片生成/编辑的本地持久异步队列已实现**：`/v1/images/generations/async`、`/v1/images/edits/async`、tasks 查询/取消/私有下载；PG 队列、租约、结果与账单原子提交、Redis 待结算恢复，默认关闭创建，需 worker。外部 URL 尚不转存，S3 / 原生 Batch / 通用供应商任务适配仍开放，详见 [图片契约](docs/images-contract.md) 与 database.md §1.8 |

| 自用订阅凭证（provider=`anthropic_max` / `codex`：站长自己的 Claude Pro/Max、ChatGPT 订阅经 OAuth 登录进网关，`oauth_refresh` 凭证四步锁刷新） | M4【已实现，见 §11.38；**实验性**：依赖各家私有客户端 OAuth，上游收口即 key 进 invalid；只路由 chat 族；Antigravity / Grok 无可靠来源不做】 |

不做：Dify ChatFlow 专属模式（OpenAI 兼容通道覆盖）、订阅型上游**转售**账号池（Grok OAuth / Antigravity 等，见 §1.4；自用登录见 §11.38）。

## 5. 计费执行链

计费公式、修饰器栈、PriceBook 编译与失效见 DESIGN §3（不重复）。执行链定案：

### 5.1 关键规则

- 预扣估算 = tiktoken 估算 prompt + `max_tokens`（缺省用模型默认上限）× 补全倍率，按 PriceBook 当前 epoch 计价。
- reserve 与 commit 可能跨 epoch：**结算一律以 reserve 时刻的 epoch 快照计价**（请求内一致性），pricing_snapshot 记录 epoch。
- 余额可短暂为负（流超预估），下一笔请求在 reserve 处拒绝。
- 免费模型（model_ratio=0 或 group_ratio=0）跳过 reserve/commit，仍记 billing_records（金额 0）与统计。
- 每笔 billing_records 带 `amount / original_amount / discount / upstream_cost` 四金额列，全链路（PG + CH）一致。

### 5.2 用户心智双层（定案）

| 层 | 呈现 | 数据 |
| --- | --- | --- |
| 价格认知层 | 价格页只显示 模型倍率 / 补全倍率 ×（所在分组倍率），附 $/1M 换算列；个人 multiplier 与规则折扣**不进标价** | model_pricing + price_groups |
| 账单明细层 | 每笔展开逐步算式（账单解释器，DESIGN §9.4）；优惠行徽章；用户端聚合「本月已为你节省 Σdiscount」【已实现：门户总览"已为你节省"KPI 卡，§11.12】；站长端让利成本报表（Σdiscount by rule_code） | pricing_snapshot + discount 列 |

### 5.3 退款与调整（事件溯源自然支持，#1790-10 / #2891）

- 管理员按日志退款：`billing_events(event_type=refund, request_id, payload.reason)`，账单与统计自动一致（CH sink 消费 refund 事件冲销）。
- 批量退款：按筛选条件生成事件批。
- 额度调整打标签：`event_type=adjust, payload.tags=[compensation|goodwill|correction]`，报表按标签聚合。
- 全部经权限点 `billing.refund` / `user.balance_adjust` + audit_logs。

## 6. 角色系统与 RBAC

### 6.1 主体链与统一四件套

主体链：**User → API Key** 为基础；**Team** 层可选启用（M4：Team → Member → Key，老 ok-api 子账户并入 Team Member）。每层主体统一四件套，执行复用 Redis 分层计数器，不新增机制：

> **轻量合作商模式（M2 已实现）**：Team 层落地前，"合作商 + 员工子账户"用 *key 即子账户* 承接——合作商 = 钱包主体 user，每位员工一把独立 key（名称/限速/日 token 上限独立）；门户 `/api/me/usage`、`/api/me/stats/breakdown`、`/api/me/logs` **统一**默认 `scope=key`（员工只见自己；logs 端点的这一缺省于 2026-09-01 补齐，此前员工可翻到同钱包全部请求），`scope=user` 为合作商汇总（日志汇总视角带 key 名列以分辨发起者），`/api/me/keys` 按 key 分账（mv_apikey_day）。与 Team 层的差别：员工无独立登录身份、钱包不隔离。

> **Team 层（M4 已实现）**——设计定案：**team 即 user 主体**（`users.kind='team'`，无登录凭证），
> 钱包/预扣/结算/限流/统计全线复用既有 user 机制，热路径零新分支；成员是真实用户
> （`team_members`：owner/admin/member 三角色 + `monthly_spend_limit_micro`）。
> 成员在团内自助发 key：key 归属 team 用户（`api_keys.user_id = team`，扣团钱包），
> `api_keys.member_user_id` 记归属成员（分账与限额锚点）。
> **成员月度限额**：Redis 计数器 `spend:tm:{team}:{member}:{yyyymm}`（40d TTL）——
> gateway 结算 commit 后累加，reserve 前读取比较（结算后计数的软实时语义：
> 并发窗口内可能小幅超限，账不受影响，文档明示）；超限返回 `member_limit_exceeded`。
> 管理面（web session 鉴权）：`POST /api/teams`（建团+入 owner）、
> `POST /api/teams/{id}/members`（owner/admin 加人/调限额）、
> `POST /api/teams/{id}/keys`（成员给自己发 key，明文一次）、
> `GET /api/teams/{id}/usage`（按成员分账：mv_apikey_day × member 映射）。
> OIDC group→team 映射仍留后续（依赖各 IdP 的 claim 形状）。

1. 余额/预算　2. 限速（RPM/TPM/RPD、日 token 上限，#6458/#5252）　3. 模型白名单　4. 渠道可见性

### 6.2 平台 RBAC

- 内置角色：`super_admin(100) / admin(10) / user(1)`——值对齐 new-api，迁移零成本。
- admin 的能力 = 权限点集合（`admin_roles.permissions`），支持自定义子角色（渠道管理员/财务只读/客服）。
- 权限点命名：`{资源}.{动作}[.{范围}]`，范围 `own|all`（资源表带 owner_id，#6267）：

```
channel.read[.own] / channel.write[.own] / channel.test
user.manage / user.assist（代客查看与修正令牌/分组，#1790-2，强审计）/ user.balance_adjust
pricing.read / pricing.write / pricing.publish
billing.read / billing.refund
logs.read / logs.content_read（内容审计，独立授权）
settings.write / cache.flush / dlq.manage / mcp.write
role.manage（自定义角色的创建与指派；实现上强制 super_admin，防自我提权）
```

### 6.3 分组解耦（#6623 / #6977）

group 一个实体、两种绑定：

- **定价**：price_groups.group_ratio（已有）；user↔group 多对多（user_groups），**定价取优先级最高组**。
- **渠道可见性**：group_channel_bindings 矩阵，**可见性取用户所有组的并集**。
- 全局开关 `strict_group_isolation`：开 = 未绑定渠道对该组不可见（企业硬隔离）；关 = 绑定为空视为全可见（单站长零配置）。

### 6.4 身份接入矩阵

| 方式 | 里程碑 |
| --- | --- |
| 邮箱密码（argon2id）+ 邮箱验证 | M1 |
| GitHub / LinuxDO / Telegram / Discord OAuth | M3【已实现（Telegram 除外——其登录部件非标 OAuth，M4 复评）：**配置驱动通用 authorization-code 模块**（`console/oauth.rs`），内置 github/discord/linuxdo 预设（settings.oauth_providers 只填 client_id/secret），任意标准 OAuth2/OIDC 上游可自定义 authorize/token/userinfo 三 URL 接入；state 走 Redis 一次性键；首登自动注册并绑定 (provider, subject)，回调发 web session → 前端兑 key】 |
| 通用 OIDC（含 group→role/team 映射，#1106） | M3【userinfo 模式已随上覆盖；group→role/team 映射 M4 随 Team 层】 |
| TOTP 两步验证（2FA，密钥 AES-GCM 加密落库）、Turnstile 注册风控 | M3【邮箱密码+会话+TOTP 已实现；实现定案：**web session（Redis `sess:web:*`，HttpOnly cookie）只服务 `/auth/*` 自助面**——注册/登录/2FA/兑换 key；门户与数据面保持 API key 单轨（登录成功经 `/auth/session-key` 兑换**绑定该会话的登录 key**，前端仍以 key 驱动；2026-10-06 改：此前经 `/auth/keys` 每次登录新建一把永久 key、退出 / 吊销 / 改密码都不碰它，key 越积越多且会话管控对门户形同虚设。现在登录 key 记 `api_keys.session_hash`（sid 的 sha256），鉴权时要求请求带着该会话 cookie 且会话有效（顺带续期）——退出、被踢、全部吊销、改密码、超出在线上限、过期即失效，被偷到别处也用不了；同一会话重复兑换作废上一把，兑换时顺手作废该用户死会话的登录 key，退出时删掉本会话的；门户密钥列表不显示登录 key；迁移 0039 作废旧的无绑定登录 key。当前请求自己用的 key 不能经门户删除 / 停用（409 `current_key_in_use`）；登录 key 在别处失效时前端经 `/api/me` 复核后回登录页）。会话索引 `sess:idx:<uid>` + 元数据 `sess:meta:<sid>` 支持门户列举 / 单条吊销 / 一键全吊 / **会话数上限**（`settings.web_session_limit`，缺省 0=不限；登录与 OAuth 回调建会话后超限即踢最早的，刚建的永不被踢，§11.37）；密码重置、封禁、删除用户一律清空该用户 web 会话。TOTP 密钥 AES-256-GCM 加密（`OKAPI_MASTER_KEY`），RFC 6238 HMAC-SHA1 30s 窗 ±1；Turnstile 经 settings.turnstile_secret 配置，未配置即跳过（缺省关）】 |
| LDAP（#5703）、OIDC-IdP 反向输出（#6572） | 企业阶段（M4 后） |
| 手机注册（#6207） | SMS provider trait 扩展点，不进主线 |

### 6.5 单用户模式（M1，#1105）

配置开关 `single_user_mode`：跳过注册登录、启动时自动生成 root key 打印到日志、隐藏用户管理界面。承接「纯网关」人群，M1 顺带简化联调。

release 构建下启用本模式须同时设 `OKAPI_SINGLE_USER_CONFIRM=true`（M2，Sub2API Simple Mode 同款护栏）：防生产误开——本模式 root key 进日志且无用户管理，误暴露公网代价高。

### 6.6 内容审计三态（#924 / #417）

`content_logging = off（默认）/ user_opt_in（用户自愿）/ forced（全局强制，站长须页面明示）`。内容引用落 billing_records.content_ref，读取需 `logs.content_read` 权限点。

## 7. 内置 MCP 服务（AI 远程管理）

### 7.1 形态

- console 角色内置 `/mcp` 端点：MCP Streamable HTTP（POST JSON-RPC，单响应 `application/json` 模式，spec 2025-06-18 兼容），零额外进程（对比 new-api 生态的外挂 Go 进程方案）。
- 鉴权复用 Okapi API key；工具可见性 = key 所属用户 RBAC 权限点过滤；审计 actor 记 `mcp:{key_id}`；独立限流。
- 【M3 实现注记】只读工具面以内建 JSON-RPC 处理器实现（`console/mcp.rs`，无 session/SSE——只读单发无此需求）；rmcp SDK（官方 `StreamableHttpService`）迁移在 M4 写工具引入时复评：其 service-factory 形态与我们"每请求 API key → RBAC 过滤"的注入模式需确认匹配（session 化后 per-request 鉴权上下文）。

### 7.2 精选工具面（~25 个，不做 OpenAPI 自动生成）

| 组 | 工具 | 里程碑 |
| --- | --- | --- |
| 用户级 | query_balance / query_usage / list_my_keys / list_models_pricing / **explain_bill**（吃 pricing_snapshot，AI 向用户逐笔解释账单） | M3【已实现】 |
| 管理查询 | platform_kpi / channel_health / **usage_stats**（参数化维度模板查 CH MV，不暴露裸 SQL，继承 15s/2GiB 护栏）/ search_logs / reconciliation_status / dlq_list | M3【已实现】 |
| 管理写 | channel_create / channel_update / channel_toggle / channel_test / user_adjust_balance / user_ban / **simulate_pricing → apply_pricing**（先模拟后生效）/ redemption_create / dlq_requeue / cache_flush | M4【已实现（channel_update 并入 create/toggle 语义、redemption_create 随兑换码体系顺延）：三道闸 = settings.mcp_write_enabled（默认 OFF，关时工具隐藏）+ mcp.write 权限点 + 资源权限；user_adjust_balance/user_ban/apply_pricing/dlq_requeue 均 confirm 两段式。dlq_requeue 与 HTTP `/admin/dlq/requeue` 共用 `console::dlq::requeue`（2026-09-01，§11.12）】 |
| 诊断 | diagnose（全链路健康检查，对标老仓库 make diagnose / billing-check） | M4【已实现：PG/Redis/CH/NATS 可达 + outbox 积压 + DLQ 深度 + 冷却 key 数 + PriceBook epoch；2026-09-01 起同一函数经 `GET /admin/diagnose` 供后台落地页使用，§11.12】 |

### 7.3 安全三道闸

1. 写工具全局开关（默认 OFF）；2. RBAC 权限点（`mcp.write` + 对应资源权限）；3. 危险操作 dry_run/confirm 两段式。删除类操作**不经 MCP 暴露**。

远期开放项（不进主线）：MCP 服务转发/分发按次计费（per_call 计费模式天然支持）。

## 8. i18n 工程规范（定案，非可选项）

1. 全部界面文案 key 化，禁止硬编码中英文；CI lint（前端 ESLint 规则 + 后端 guard 脚本）拦截裸文案。
2. 语言包按命名空间分块：每种语言一份通用包 `frontend/src/locales/{lang}.ts`（admin 以外的命名空间，首屏按当前语言下载）
   加一份 `{lang}.admin.ts`（随 /admin 路由下载）；/admin 以外的页面不许用 admin 键，`guard-i18n-keys.py` 会查（§11.64）。
3. 首发 zh-CN + en；默认跟随浏览器，用户偏好落库 `users.language`。
4. **后端 API 只返回 `error_code` + 参数**，由前端语言包映射；禁止后端拼接人类语言（吸取 new-api 中文错误直传国际用户的教训）。
5. 邮件/站内通知模板按用户语言双套。
6. 公开价格页/状态页同样 i18n（获客页面）+ hreflang。
7. 日期/数字/货币用 Intl + dayjs locale。

## 9. 前端实施补充（对 DESIGN §9 的增量）

- **倍率对比与合并工作台**（M3，#1790-13）：与 new-api 默认倍率表 / 上游价格 diff、选择性合并、epoch 版本历史（配合 JSON 导入）。
- client_type 看板下钻（M3，#5277）：UA 解析 Claude Code / Codex / LobeChat 等。
- 用户消耗排行榜（#1790-11）、数据保留策略配置页（#1790-1）、通知多路配置页（#1790-8）：**M4 已实现**——`/admin/ops` 运维页三卡（排行 GET /admin/leaderboard = CH mv_user_day 聚合 + PG 补用户名，7/30/90 天切换；保留策略 settings.retention_months + worker 超期分区裁剪；通知 settings.notify_channels JSON 编辑），配套 GET /admin/settings/{key} 单键回显端点。
- 仪表盘均值类指标一律 token 加权（§10）。

## 10. 统计指标字典

| 指标 | 口径 | 来源 | 展示位 |
| --- | --- | --- | --- |
| QPS / 在途 SSE | 1s 计数 / gauge | Redis KPI + Prom | 运营仪表盘【QPS 已实现：kpi:* 秒桶 + /admin/stats/realtime + 仪表盘实时条，§11.12】 |
| RPM / TPM | 最近 60s 秒桶求和（带过滤退化 CH 60s 窗） | Redis / CH | 日志页统计条（对齐 new-api /log/stat 语义）【已实现：/admin/logs/stat】 |
| 错误码分布 | Σerrors by error_code + argMax 高发渠道/模型 | CH mv_error_hour | 统计页错误分布页签【已实现，§11.12】 |
| 资金流入 | 充值/兑换补偿/扣减/过期 四桶 | PG billing_events | 收入页签资金流入行【已实现，§11.12】 |
| 分组经营 | Σamount/Σdiscount/错误率 by group_code + 分组倍率 | CH mv_group_day + PG price_groups | 收入页签按分组表【已实现，§11.12】 |
| 系统健康 | 组件可达 / outbox 积压 / DLQ 深度 / 冷却 key | PG + Redis + CH ping | 落地页"需要注意"面板 + 状态芯片【已实现，§11.12】 |
| 消耗趋势 / Top 模型 | Σcost by day / model | CH mv_user_day / mv_model_hour | 用户概览 |
| 渠道错误率 | errors/requests per 5min | CH mv_channel_5min | 渠道健康红绿灯 |
| TTFT p50/p95/p99 | quantiles(ttft_ms) | CH mv_channel_5min | 渠道健康 |
| 生成速度 | Σcompletion_tokens / Σduration（**token 加权**，#5029） | CH | 模型/渠道页 |
| 粘性命中率 | sticky_layer 分布 | CH mv_channel_5min | 调度诊断 |
| 渠道切换率 | failover_count>0 占比 | CH | 调度诊断 |
| 毛利 / 让利 | Σ(amount−upstream_cost) / Σdiscount by rule | CH | 经营报表（new-api 均缺失） |
| 本月节省 | Σdiscount by user | CH mv_user_day | 用户账单页 |
| 消耗排行 Top N | Σamount by user | CH mv_user_day | 管理排行榜 |
| client_type 分布 | UA 解析列 → Σrequests/uniq users by client_type | CH mv_client_day | 统计页客户端分布页签【已实现，§11.12】 |
| 上游配额余量 | 被动采集 rate-limit 响应头 | channel_keys.quota_snapshot | 渠道页 |
| **任意维度过滤下的趋势 / 拆分 / 流向** | 过滤（user/key/channel/model/group 可组合）→ 按时间桶 / 按另一维度 / 五阶段桑基；每行占比 + 环比（同长上一窗口）+ 上期名次 | CH **mv_cube_hour** | 用量分析页（§11.13）【已实现：/admin/stats/trend（可 stack）/ breakdown / flow】 |
| 站点规模 | 用户 total/active/今日新增；key total/active/7 日用过；渠道 healthy/无可用 key/自动停用；渠道 key 六态；模型 total/priced/served | PG 计数 | 落地页站点规模条【已实现，无 CH 可用】 |
| 列表行内用量 | 今日 / 窗口消费 + 请求数 + 最近活跃日，按当页 id 批量 | mv_user_day / mv_apikey_day | 用户与密钥列表"近期用量"列【已实现：/admin/stats/entity-usage】 |
| 单渠道健康时间线 | 5 分钟桶请求 / 失败 / TTFT p50·p95 / 切换 | mv_channel_5min | 渠道页 24h 徽章 → 抽屉【已实现：/admin/stats/channels/{id}/timeline】 |
| 余额可用天数（Runway） | 余额 ÷ 钱包级窗口日均消费；与到期清零日取更近者 | mv_user_day（breakdown.wallet_window_spend_micro） | 门户余额卡副行【已实现，new-api summary cards 口径】 |

## 11. Issue 吸收清单 → 设计落点

| 来源 | 吸收点 | 落点 | 里程碑 |
| --- | --- | --- | --- |
| new-api #1790-10 / #2891 | 按日志退款、批量退款、调整打标签 | billing_events refund/adjust + tags（§5.3） | M2 |
| #1790-19 | 渠道级信任上游 usage | channels.trust_upstream_usage | M1 |
| #3389 | prompt cache 透传正确性 | parity 专项用例（§3.7-5） | M1 |
| one-api #1105 | 单用户模式 | §6.5 | M1 |
| #3001 | 模型别名/通配符 + 优先级 | model_aliases | M2 |
| #6722 | 精细化重试矩阵 | §3.6 retry_policy | M2 |
| #6267 | 渠道属主与 own/all 权限 | owner_id + 权限点范围 | M2 |
| #6623 / #6977 | user↔group 多对多、严格隔离 | user_groups + group_channel_bindings（§6.3） | M2 |
| #924 / #417 | 内容记录 | 三态开关（§6.6） | M2 |
| #6458 / #5252 / #4971 | key 级 RPD/日 token 上限、按 key 统计 | api_keys 限额列 + mv_apikey_day | M2 |
| #1790-2 / #4126 | 管理员代客操作 | user.assist 权限点 + 审计 | M2 |
| #1790-7 | 缓存清理 | console + MCP cache_flush | M2 |
| #1790-1 | 日志保留策略 | CH TTL + PG 分区滚动（M2 内置，M4 界面） | M2/M4 |
| #4066 | 能力感知路由 | §3.1 能力过滤 | M3 |
| #6950 | 成本感知调度 | §3.3 w_cost | M3 |
| #1454 | 自定义透传渠道 | custom_pass | M3 |
| #5209 / #1117 | Responses 降级、rerank/embeddings | convert 模块（§4.4） | M3 |
| #5277 | client_type 识别 | CH 列（M2 预留）+ 看板 | M2/M3 |
| #1790-13 | 倍率对比合并工作台 | §9 | M3 |
| #1790-11 / #5029 | 排行榜、token 加权均值 | §10 | M3 |
| #1790-5 / #2845 / #3388 | 兑换码增强（限用户/限 IP/兑套餐）、套餐×分组 | redemption_codes + plans | M4【已实现：plans 表（grant/加组/余额有效期三语义）+ POST /admin/plans；兑换码可绑 plan_code（核销金额取 grant 覆盖面值）/bind_user_id（他人 404 防探测）/max_per_ip（Redis 批次×IP 7d 计数，预查-闸-翻转-回退时序）；套餐附带失败不回滚入账（日志人工跟进）；max_uses 多次核销列 backlog。**订阅形态**（`plans.kind=1`）见 §11.28：兑换码绑订阅套餐 = 核销即激活/续期，面值忽略】 |
| new-api Wallet & Subscriptions | 订阅套餐：自助购买 + 有效期 + 日/周/月配额窗 + 附加分组 | plans.kind=1 + user_subscriptions + Redis `bal.sub` 第二池 | M4【已实现（§11.28）：购买走 recharge_orders.plan_id（回调激活不入钱包）/ 兑换码 / 管理员发放三途径；reserve 选池"订阅优先、允许单笔越界"；worker 60s 滚窗 + 到期收组；两池分别对账；门户套餐页 + 概览订阅行；升降级 / 多订阅并存 / 余额优先偏好列 backlog】 |
| #1790-6 | 余额有效期 | users.balance_expires_at + worker 冻结任务 | M4【已实现：worker 5min 扫描到期用户，Redis Lua 原子 drain 可用余额（在途预扣按各自路径终结）→ expire 事件（delta 负、actor=system:worker）→ 重置 NULL 幂等防重扫；console POST /admin/users/{id}/balance-expiry 设置/取消；充值不自动延期（延期策略 backlog）】 |
| #1790-8 | 通知多路 + 事件订阅矩阵 + 频率限制 | settings.notify_channels（worker/notify.rs） | M4【已实现：webhook 通道 + email 通道（§11.27，走 settings.smtp），事件 drift（对账差异）/channel_cooldown（冷却 key 数）/balance_low（阈值 settings.balance_low_threshold_micro，降序 20 上限）/margin_breaker（负毛利熔断新增对，§11.34），频率闸 Redis notify:mute:* SET NX per-通道×事件（缺省 300s），失败仅日志不阻主循环】 |
| #6502 | CDN trusted-header-secret | 部署附录 §14.2 | M2 |

不吸收：长尾 provider 专属渠道（OpenAI 兼容通道覆盖）、纯 UI 细节（浮动按钮等，进前端 backlog）。

### 11.1 README 功能对照新增吸收（2026-08 核对 new-api / Sub2API README）

| 功能 | 来源 | 落点 | 里程碑 |
| --- | --- | --- | --- |
| Realtime WebSocket、任务型异步中转、视频端点、thinking-to-content、reasoning 后缀 | new-api / Sub2API | §4.4 协议矩阵 | M3–M4 |
| L2 粘性优先客户端会话头 + `underscores_in_headers` 部署项 | Sub2API | §3.2 / §14.1 | M2 |
| SSE 行缓冲上限、请求体解压后上限 | new-api 环境变量 | §3.7 | M1【请求体 ✓；SSE 行缓冲随自实现解析器（backlog，见 §3.7-7 状态）】 |
| Discord OAuth、TOTP 2FA、Turnstile 注册风控 | new-api / Sub2API | §6.4 | M3 |
| 用户×模型级限流（Redis key 后缀扩展，机制复用） | new-api | database.md §2.1 | M3【已实现：settings.model_rpm_limits + rl:{uid}:m:* 分钟桶（尽力语义），60s settings 进程缓存】 |
| 上游 URL SSRF 校验（channels.api_base） | Sub2API url_allowlist | §14.4 | M2【已实现：console/MCP 写入口校验，渠道 API 地址缺省收 http / https（§11.52），其余出站地址缺省仅 https，私网/环回/localhost 一律要 `allow_private`；settings.ssrf_policy 放开内网场景；DNS rebinding 深化 backlog】 |
| 邀请返利 aff（aff_code / inviter_id + adjust 事件 tag=aff_rebate） | 行业标配（new-api / done-hub） | database.md users 列 + §5.3 | M4【已实现：GET /api/me/aff 惰性生成 8 位邀请码 + 邀请人数/累计返利；注册带 aff_code 绑定 inviter_id（无效/自邀静默忽略不阻注册）；充值核销后按 settings.aff_percent_bp（基点，缺省 0=关闭）给邀请人 credit，事件 adjust actor=system:aff；兑换码核销不返利防套利】 |
| 敏感词/内容安全中间件（可选，与 §6.6 三态联动） | one-api 系 | settings + gateway 中间件 | M4 |
| Setup 初始化向导、key 余额公开查询端点 | new-api / Sub2API | console | M3【Setup ✓；余额查询 ✓：/v1/dashboard/billing/subscription + /usage（new-api/OpenAI 生态口径，客户端差值显示剩余）】 |
| 后台一键自升级 | Sub2API | 不吸收（单二进制 + 编排升级足够，规避自改风险） | — |

### 11.2 Sub2API README 深读二次吸收（2026-08-29 核对 Wei-Shaw/sub2api）

> 深读其 README 功能/部署/安全区后的增量结论；§11.1 已列项不重复。「已覆盖」行为审计结论，防止重复调研。

| 功能 | 来源 | 落点 | 里程碑 |
| --- | --- | --- | --- |
| 上游响应头白名单过滤（防上游身份泄漏、防上游 rate-limit 头误导客户端） | Sub2API response_headers | §3.7-9 | M2 |
| CDN 客户端 IP 头名可配列表（`True-Client-IP` 等，按序取首个有效值） | Sub2API forwarded_client_ip_headers | §14.2 | M2【已实现（常量优先序 true-client-ip/cf-connecting-ip/x-real-ip/x-forwarded-for，取首个合法 IP 落 billing/CH client_ip 列；名单可配列 backlog）】 |
| Responses WebSocket 入口（Codex CLI 生态）→ 上游 HTTP/SSE 桥接 + 协议回退开关 | Sub2API openai_ws / http_bridge / force_http | §4.4 / §14.4 | M4 |
| 自助充值支付闭环：支付 provider trait（epay 聚合覆盖支付宝/微信 + Stripe 首发）、回调幂等（order_no 唯一 + 订单状态机单向） | Sub2API 内置支付（new-api 同有） | recharge_orders（表已建）+ console 充值模块 + §13-M4 | M4 |
| 单用户模式生产二次确认（release 下须显式 `OKAPI_SINGLE_USER_CONFIRM=true`） | Sub2API Simple Mode 护栏 | §6.5 | M2【已实现：release 构建启动强制校验】 |
| 异步任务端点形状对齐 `/v1/images/generations/async` + `/v1/images/tasks/{task_id}`（生态兼容） | Sub2API 异步图片任务 | §4.4 任务型异步行 | 随原行 |
| Composite Groups（多 provider 组内模型 → 具体渠道解析） | Sub2API | **已覆盖**：§3.1 过滤流水线 + channels.model_mapping + model_aliases，不新增 | — |
| 管理后台 iframe 嵌外部系统；一键安装脚本 / Apple container；订阅账号媒体资格探测 | Sub2API | 不吸收（前端 backlog；compose/K8s 模板已覆盖；订阅模式 §1.4 已排除） | — |

### 11.3 三方复核增量（2026-08-30 核对 new-api rc.22–27 / Sub2API 0.1.164–183）

| 功能 | 来源 | 结论 |
| --- | --- | --- |
| 渠道上游模型发现（拉上游 /models 回填）+ 响应大小上限（默认 8MB） | new-api #6184/#5971 + Sub2API 0.1.180 | **本次实现**：`GET /admin/channels/{id}/fetch-models`（按协议探测，返回列表由管理员确认写入，不自动改配置） |
| 按上游响应模型计费（渠道可选实际返回模型为计费基准） | Sub2API 0.1.175 | **已实现**：channels.settings.bill_by_response_model（缺省关）；响应模型（非流式 body.model / 流式首个报告 model 的 chunk，opt-in 才解析零常态开销）≠ 请求模型且价簿有其精确名定价 → 按其算价并记账（billing_records.model_name 同步）；无价/同名回退请求 canonical（fail-open 不拒付）；别名解析不参与（结算不回 PG）。4 用例（流式/非流式/回退/关断） |
| service_tier（fast/flex）价格轴 | Sub2API 0.1.179/180 | **已实现**（DESIGN §3-4.5）：model_pricing.tier_ratios（JSONB 档位倍率表，upsert_model 可配）；有效 model_ratio ×= tier_ratio，per_call 同乘；结算档 = 请求声明档与上游响应报告档中倍率较低者（**只降不升**：不为未享受档位付费、上游擅自升档不多收）；预扣按请求档估；快照记 service_tier/tier_ratio；响应档采集与 resp_model 共用元数据通路（模型配了档位才解析，缺省零开销）。4 用例 |
| 管理接口独立限流（access token / 转账路由） | new-api rc.24 | **已实现**：login/register/totp/redeem 四爆破面每 IP 60s 固定窗（缺省 10/5/10/10 次；settings.critical_rate_limits 覆写，0=关）；**数据面无效 key** 同机制（scope=`invalid_api_key`，缺省 60 次/分）：缺 token / 哈希未命中才计数，鉴权成功后的模型/IP 白名单失败不计；超限 429 `rate_limited` param=`invalid_api_key`（与 401 分开，避免扫 key 打满 401）。IP 取 §14.2 信任闸；Redis 故障放行 |
| 渠道请求字段透传控制（管理员选择透传字段） | new-api rc.23 #6847 | **已实现**：channels.settings.strip_request_fields（字符串数组）——dispatch 前剥除请求顶层字段；**inject_request_fields**（对象）在 strip 之后浅合并，用来强制覆盖/注入上游参数。二者均方言无关、对入口原文生效；model/messages/stream（及 inject 的 provider）受保护；缺省空配置零解析开销 |
| （对拍）时间规则区间恒真 bug | new-api rc.27 #6934 修复 | 我方无同类缺陷：minute_in_window 回绕正确、start==end 为空窗永不命中（绝不退化全天折扣）；已加回归用例钉死语义 |
| （复核 2026-08-30 下午）rc.27 沙盒 JS 插件系统 / GLM responses / Ollama 透传；Sub2API 公开说明停在 0.1.183（镜像 0.1.192 无 notes） | — | 插件运行时不吸收（§1 冻结外的框架依赖 + 热路径纯净）；GLM/Ollama 为 openai_compat 通道覆盖面，无需专门模块 |

### 11.4 老 ok-api API 面核对（2026-08-30，源码 zip 到手后完成）

架构对照：老 ok-api = Go 7 微服务（api-gateway/admin/auth/user/proxy/billing/notification，gRPC 内联），
Okapi = Rust 3 角色单二进制。核心概念同源且已继承：Redis 热路径（~5 ops/req）、NATS JetStream + outbox
SKIP LOCKED 重投、CH AggregatingMergeTree MV、查询缓存。其性能基线（3-6k QPS、15-25k in-flight SSE）
已被 Okapi 容器复测超越（10.4-10.9k RPS、2 万 SSE 零掉线缩尺）。

| 老 ok-api 能力 | Okapi 处置 |
| --- | --- |
| chat/embeddings/rerank/responses/realtime/images/audio(speech+stt)/messages/gemini、epay+Stripe、兑换码、子账户、计费试算、outbox/DLQ 管理、OAuth、TOTP、生效价查询 | **已覆盖**（语义等价或超集） |
| /v1/audio/translations | **本次补齐**（与 transcriptions 同构 per_call） |
| /v1/completions（legacy） | backlog：转 chat 降级实现，老客户端存量场景按需 |
| /v1/images/edits | **已实现，2026-09-26 补齐**：JSON 图片引用、multipart 多图输入；与 generations 共用严格张数校验和实际张数结算。流式/文件引用归属仍未完成，见 [图片契约](docs/images-contract.md) |
| 出站代理池（proxy-groups/ips/nodes 全家桶 + 测试/统计/异常） | 节点测速市场 / IP 采购等全家桶仍不吸收；出口本身 **已实现**（§11.41，取代 §11.30 的 `settings.proxy_url`）：代理 / 代理组成为一等资源，渠道按继承 / 直连 / 单个代理 / 代理组绑定，固定分配一号一 IP、被动熔断、全局默认出口 |
| 计费规则绑定（users/tags/model-groups 维度） | users/models/groups 维度 pricing_rules.scope 已支持 ✓；tags 维度随用户标签 backlog |
| model-groups（模型分组 + key 绑定组） | 等价能力已有（key model_allowlist + 渠道组可见性），不吸收结构 |
| 公告系统（admin CRUD + 公开端点） | **已实现**（2026-09-01，§11.12）：settings.site_notice + `GET /api/notice` + 全站横幅，不新增表；**2026-11-13 改成多条列表 + 弹窗 + 未读红点（§11.78）** |
| 密码找回、邮件验证码、邮件通知 | **已实现**（2026-09-05，§11.27）：`settings.smtp` + `lettre`；注册验证码 / 找回密码 / notify_channels `email` 通道 |
| 用户标签/批量操作、外观/api-docs 设置、短信通知、billing 告警收件箱 | backlog（SMS 依赖决策维持：不引 §1 冻结外依赖，webhook + 邮件已可用） |
| dashboard 细分图表端点（latency-percentiles/ttft-stats/error-trends/channel-load…） | CH MV 数据面已备（mv_channel_5min 等），端点+图表随前端 dashboard 迭代 backlog |
| 模型价格历史（price-history） | pricing_epochs 已存快照，查询端点 backlog |
| 插件市场（plugins/remote） | 不吸收（对齐 rc.27 插件系统同类决策） |
| 数据迁移 | **已实现** `okapi migrate okapi-old`（五表 JSONL；bcrypt 密码双轨 + key_encrypted 解密重哈希 + 单价→倍率，详见 §13-M4 表行） |
| 任务适配器 JS 插件沙箱 | new-api rc.27 | 不吸收（任务型异步中转为开放项，插件沙箱架构差异大） |
| 订阅账号生态（OAuth 池/设备指纹/订阅档位/重置卡/自适应协议账号） | Sub2API 主线 | 不吸收（§1.4 既有定案：不做订阅型上游） |
| quota int64 / 兑换码精度 / thinking 预算 / Composite 分组 / 分时与阶梯定价 | 双方 | 已覆盖（原生 i64 micro / code_hash 整数 / -thinking-N / §3.1+别名 / time+tiered 规则） |

### 11.5 计费心智对拍与价格轴论证（2026-08-30，直读 new-api main 源码）

**结论一：用户心智口径与主流完全一致，无需改动。**
new-api `web/src/features/pricing/lib/price.ts` 的 `calculateTokenPrice`：
`base = model_ratio × 2 × groupRatio`，输出价 `= base × completion_ratio`。
我们 `perMillionMicro = ratio × factor × 2_000_000` 与 DESIGN §3.2 的 `base_unit = $2/1M`
逐字对齐；其官方文档倍率表（gpt-4o 1.25 ↔ $2.5/1M、o1 7.5 ↔ $15/1M）反解基准恒为 $2/1M，
三层倍率（模型/补全/分组）+ 用户专属倍率的优先级链也与我们 §3.4 同构。
**定案：用户端只暴露倍率 + 由倍率派生的 $/1M 单价，不引入第二套计价心智。**

**结论二：价格轴数量是真实缺口，且缺的那根是钱。**
new-api `web/src/features/pricing/types.ts` 的 `PricingModel` 完整价格面（逐字段核对）：
`quota_type`（按量/按次）、`model_ratio`、`completion_ratio`、`model_price`（按次价）、
`cache_ratio`、`create_cache_ratio`、`image_ratio`、`audio_ratio`、`audio_completion_ratio`、
`group_ratio`、`usable_group`（模型 → 可用分组 + desc + ratio）。
即 7 根 token 轴 + 分组轴，我们原有 3 根。逐根论证后本轮补 `create_cache`
（本站命名 `cache_write_ratio`，见 §13-M4 与 DESIGN §3.2）：Anthropic 缓存**写入**官方
1.25×@5m TTL，与缓存**读取** 0.1× 方向相反；单轴无法同时表达，写入段被混入常规输入按 1.0×
计费，实测每笔漏收 ~20%（回归断言锁定 2250 micro 差额）。
余下 image / audio / audio_completion 三轴**已于 2026-08-31 补齐**（迁移 0014）：
以 gpt-4o-audio-preview 官方价对拍（text in $2.5/1M、audio in $40/1M、audio out $80/1M
→ model 1.25 / completion 4 / audio 16 / audio_completion 2），逐段核算 178000 micro
与引擎输出完全一致；同一请求若不分轴只收 35000 micro，**漏收 80%**（断言锁定差额）。

usage 解析无需起别名：`PromptTokensDetails` 的 `audio_tokens` / `image_tokens` /
`cache_write_tokens` 与 OpenAI 官方字段（openai-python `completion_usage.py`）**同名**，
上游响应可直接反序列化。Anthropic 无模态细分（图片并入 input_tokens）；
Gemini 的 `promptTokensDetails` 是带 modality 的数组，解析待接入（当前填 0，
即按文本计——保守方向，不会少收）。

实现中被测试抓出一处语义陷阱并修正：**模态轴缺省 1.0 并非零影响**。文本输出走
completion_ratio（如 4×），而音频输出走 audio × audio_completion（缺省 1×），
会把既有音频输出悄悄打折。故音频输出倍率在两轴均未配置时**回落为 completion_ratio**，
用例断言"三轴全 1 时账单与无模态分轴完全一致"。

另一处设计决策：用户专属**绝对价**覆盖时，模态轴从模型级**继承**而非退化为 1.0——
audio_ratio 表达"音频相对文本的倍数"，属模型固有属性（gpt-4o-audio 音频恒为文本 16×），
不因用户而变；若退化为 1.0，签了专属价的大客户用音频会严重少收。
另 `usable_group`（每模型的可用分组清单及倍率）**已于 2026-09-01 收口**：
`/api/pricing` 按池可见性矩阵折算每模型可用分组（入池模型仅指池分组、未入池模型仅
无池分组、strict 下无池分组无候选——与 candidates_for_model 同规则的静态视图，
key 级健康属瞬态不入价格页）；前端模型格挂分组徽章（code ×倍率），分组视角下
打不到的模型置灰 + "该分组不可用"标记而非隐藏——存在但不可用正是升级分组的动机。
验收 console_portal_pages::public_pricing_reports_usable_groups 三断言
（入池即专属 / 无池互斥 / 零渠道为空）。

**结论三：架构层面我们是超集，不向 new-api 对齐。**
其技术架构图（docs/assets/technical-architecture.svg）为单体 Go：
`Router → Controllers → Services → Models` + `Relay Router → Handlers → Model Adapters`，
存储仅 DB + Redis，部署仅 Docker/Compose。我们的 3 角色单二进制 + CH 明细/MV + NATS
JetStream + K8s HPA 是其严格超集（海量数据分析与横向扩缩是本项目立项差异点），
**故只吸收其"生态接口形状与用户心智"，架构不回退。**

**结论四（回答"管理端要灵活、用户端要简单"）：所有灵活性必须坍缩成一根有效倍率。**
这是本项目相对两者的结构性优势，也是后续加任何活动/套餐的硬约束：
后台可任意叠加分组、专属价、时段/量级/负载规则、service_tier 档位，但
① 每笔账必须产出 `pricing_snapshot`（规则链每步乘数 + final 单价，DESIGN §3.4），
② 用户端只呈现"有效倍率 = 基础 × 分组 × 活动 × 个人"及其展开。
new-api 的倍率是**配置态**（改价后历史账单口径随之漂移），我们的快照是**执行态**
（历史账单永久可回放）——加功能不会污染用户心智，因为出口只有一个。
运营灵活性三缺口（老 ok-api `pricing_rules` 更强的三项）**已于 2026-09-01 补齐**，
均在现有 rules 框架内扩 `params`、未新增表：
① `stacking_mode`（stackable/exclusive/best_for_user）——移植老 ok-api 的**桶内裁决**
语义并转为乘法版（engine `apply_modifiers` 两遍扫描）：stackable 桶全数连乘（历史行为，
缺省），exclusive 桶只留 priority 最大一条，best_for_user 桶只留乘数最小一条，平手取
code 字典序小者；三桶胜者按编译期固定序统一施加，快照顺序可审计。"双十一 8 折 × 新人
9 折 = 0.72"的失控由站长把两条活动都标 best_for_user 解决。未知值装载期整行拒绝
（fail-closed，静默当 stackable 会让排他活动错误叠加——老 ok-api 同一决策）；
② `weekdays`（time_based 星期掩码，0=周日…6=周六，缺省每天）——与分钟窗同为机器本地钟源
（`weekday_local` 从 now_unix 与请求捕获的机器 UTC 偏移推导）；空列表/非法值在
console 与装载器双双拒绝（空掩码=永不命中，与 start==end 空窗同理）；
③ `min_monthly_spend_micro`（volume 消费额轴）——与 token 轴 AND、至少一项；输入走
Redis `usd:{uid}:<yyyymm>`（与 tok 同构，独立门控 `has_spend_rules`，只用 token 阈值的
站点零新增往返）。验收：okapi-pricing 单测（桶裁决 ×3/双轴 AND/星期锚点）+
gateway_pricing_rules 端到端（消费额轴三笔递进命中、best_for_user 只乘 0.8、
console 校验拒非法星期与未知 stacking）。老库的 `user_tag` / `model_group` 两个绑定维度
**不吸收**：price_groups 与 models 列表（可加前缀通配）已能表达，引入第二套用户/模型维度
只会增加认知负担。订阅制套餐（new-api `subscription_plans` + `user_subscriptions`：独立额度池
+ 周期重置 + 升降级分组 + 限购）曾是我们 `plans`（仅兑换码充值模板）未覆盖的**商业模式级**缺口，
已于 §11.28 落地（`plans.kind=1` + `user_subscriptions` + Redis 第二池；升降级列 backlog）。

**吸收判据（三方对照的统一口径）**：以 new-api 的成熟形状定生态兼容面（端点路径、错误体、
dashboard/subscription 响应形状、ratio JSON 导入），因为存量客户端和运维习惯都长在这上面；
以 Sub2API 与老 ok-api 定内部机制的取舍——**取语义、弃结构**。三条红线：
① 不引入与 §1 冻结选型冲突的依赖（故 SMS/插件沙箱/JS 引擎一律不进；SMTP 于 §11.27 以"协议客户端"档补入 §1，与 tokio-tungstenite 同理）；
② 不把别人的表结构照搬进 PG——同等语义能用现有维度表达就不新增表（老库 pricing_rules
五表 → price_groups + user_pricing + tier_ratios；model_groups → key allowlist + 渠道可见性矩阵）；
③ 热路径只认 Redis + 上游，任何"看起来有用"的旁路能力（代理池全家桶、内容词表）都不进 gateway。
迁移工具是这套判据的实例：老库 key 级路由属性（base_url/weight/priority per key）是好设计，
按 key 展开成 channel 吸收进来；老库 bcrypt 存 key 哈希是坏设计（不可逆、每请求一次 bcrypt），
不迁就该形状，改走密文解密重算 SHA-256，解不出的宁缺毋滥。

### 11.6 控制面接口清单（六类面 + 权限分级，2026-08-31 补齐 CRUD 闭环）

验收口径：中转站可用性 = 管理员**不必直连数据库**即可完成全部日常运维。故每类资源
都要有"增/查（列表）/改/删"的闭环，且列表带占用计数以支撑安全删除。
路由按域拆分在 `crates/okapi-console/src/lib.rs`（`channel_routes` / `pricing_routes` /
`user_admin_routes` / `ops_routes` / `portal_routes` / `auth_routes`），与下表逐行对应。

列表分页约定（2026-09-27 后端统一）：渠道 / 模型 / 分组 / 池 / 套餐 / 规则 / 角色 /
门户令牌 / 团队 / 管理令牌 / 兑换码 / 用户通过 `?limit=&offset=` 分页，**缺省每页 20 条**。
只传 offset 也保留缺省页宽；显式 limit 夹到 `[1, MAX_PAGE=200]`，负 offset 按 0。
响应一律附过滤后的 `total`，越界返回空 data 而不清零 total；完整选项调用方须逐页读取。
渠道支持 `q`（名称 / 地址）、`provider`、`status`；模型支持 `q`（模型名 / 展示名）、
`unpriced`；现有用户、令牌、兑换码过滤继续先过滤再分页。store 的 `Slice::ALL` 仅用于
内部配置加载，HTTP 的 `PageQuery` 不再产生无上限切片；内部全量取时可省 COUNT。
查询串统一由 `console::query::PageQuery` 承载，非法查询串（如 `limit=abc`）回 400
`bad_request` + `param=query`——`gateway::extract::Query`
提取器替代 axum 缺省的纯文本拒绝，保住"错误只回 error_code"，gateway（`/v1/realtime?model=`）
与 console 共用。前端统一经 `usePagination()` +
`<Pagination>` 翻页（`frontend/src/hooks/use-pagination.ts`），列表表格一律 `stickyHeader`
限高页内滚动。

分页与过滤状态驻留在路由 search（2026-09-05）：所有列表路由 `validateSearch` 里带
`pageSearch()`（`?page=`（1 起算，第一页不写）+ `?limit=`（缺省档不写，不在本页档位内当没写）），
带过滤器的页面把过滤条件一起放进 search（渠道 `q`/`provider`、模型 `q`/`unpriced`、令牌
`q`/`user_id`、用户 `q`、兑换码 `status`、日志既有全套过滤 + 分页），解析一律走
`lib/search-params.ts` 的 `text / posInt / flag / oneOf`，非法值视为未设置而非报错。
刷新、贴链接、从抽屉深链出去再后退都回到原来那一页。历史语义：翻页 / 换页宽 `replace`
（翻页像滚动，不在历史里堆一串 `page=2,3,4`）；过滤器提交 `push`，且与 `page` 清零在**同一次**
`navigate` 里完成——数据请求只按"新条件 + 第一页"发一次，不会先按旧页码空跑。搜索框的
草稿值经 `useDraft(applied)` 跟随地址（后退 / 深链时输入框显示地址里的词）。

| 接口面 | 端点 | 状态 |
| --- | --- | --- |
| **供应商接入**（渠道） | `POST/GET /admin/channels`、`PATCH/DELETE /admin/channels/{id}`、`POST {id}/credential`（凭证轮换）、`PATCH {id}/keys/{key_id}`、`POST {id}/status`、`POST {id}/groups`、`POST {id}/test`、`GET {id}/fetch-models`、`GET {id}/balance`（上游余额，§11.33）、`POST /admin/channels/batch`（enable/disable/delete）、`POST {id}/duplicate`、`GET /admin/diagnose/route`（路由诊断，§11.11） | 完整 |
| **模型配置与定价** | `POST/GET /admin/models`、`DELETE /admin/models/{model}`、`POST/GET /admin/groups`、`DELETE /admin/groups/{code}`、`POST/GET /admin/plans`、`DELETE /admin/plans/{code}`、`POST/GET /admin/redemptions`、`DELETE /admin/redemptions/{batch}`（停用未核销）、`POST/GET /admin/pricing/rules`、`DELETE /admin/pricing/rules/{code}`、`POST {code}/toggle`（活动上下线）、`POST /admin/pricing/publish`、`POST /admin/pricing/import-newapi`、`POST /admin/pricing/sync/{fetch,apply}`（上游倍率在线同步，§11.36） | 完整 |
| **用户与令牌** | `GET /admin/users`（分页+搜索；`user.read` 即可，2026-09-02 与导航/文档对齐）、`POST /admin/users/{id}/manage`（ban/unban/promote/demote/delete，吸收 new-api 统一动作端点）、`POST {id}/groups`、`POST {id}/credit`、`POST {id}/balance-expiry`、`POST {id}/role`、`GET {id}/overview`、`GET {id}/usage`（代客用量 + 余额变动史，§11.12）、`GET /admin/keys`、`PATCH/DELETE /admin/keys/{id}` | 完整 |
| **统计** | `GET /admin/stats/overview`（今日/昨日/窗口三档 KPI + 毛利 + 活跃用户）、`/stats/models`、`/stats/channels`、`/stats/margin`（按日趋势 + 毛利率）、`/stats/realtime`（Redis 秒桶实时 QPS/RPM/TPM，§11.12）、`/stats/errors`（错误码分布，mv_error_hour）、`/stats/cashflow`（资金流入四桶，PG-only）、`/stats/model-trend`（按模型堆叠消耗趋势，Top N + 折叠）、`/stats/clients`（客户端类型分布，mv_client_day）、`/stats/groups`（分组经营，mv_group_day）、`GET /admin/diagnose`（全链路健康，与 MCP diagnose 同源）、`GET /admin/leaderboard`、`GET /api/me/stats/daily`（用户自助按日）、`/stats/trend`·`/stats/breakdown`·`/stats/flow`（任意维度过滤的趋势 / 拆分 / 流向，mv_cube_hour，§11.13）、`/stats/inventory`（站点规模，PG）、`/stats/entity-usage`（列表行内用量）、`/stats/channels/{id}/timeline`（单渠道时间线） | 完整 |
| **审计** | `GET /admin/audit`（四维过滤 + 游标翻页 + 操作者回填）、`GET /admin/audit/actions`、`GET /api/me/logins`（用户自视登录记录）；权限点 `audit.read`（§11.15） | 完整 |
| **全站日志** | `GET /admin/logs`（CH raw 全维检索：user/key/channel/model/group/error_code/request_id/上游 ID/log_type/errors_only + 名字回填）、`GET /admin/logs/stat`（统计条：窗口累计 + RPM/TPM 双数据源） | 完整 |
| **系统设置** | `POST/GET /admin/settings`（GET 全量，敏感键脱敏；POST 同键失效进程缓存）、`GET /admin/settings/{key}`、`GET /api/notice`（公开：站点公告，白名单字段）、`POST /admin/cache/flush`、`GET /admin/reconciliation`、`GET /admin/dlq` + `POST /admin/dlq/{requeue,discard}`（死信处置，§11.12）、`POST /admin/billing/refund`、`GET /admin/margin-breaker` + `POST /admin/margin-breaker/lift`（负毛利熔断，§11.34） | 完整 |
| **权限分级** | `POST/GET /admin/roles`（POST 按 role_code upsert，写后全量失效鉴权缓存）、`DELETE /admin/roles/{code}`、`GET /admin/permissions`（权限点清单，前端角色编辑器数据源） | 完整 |
| **用户自助**（门户） | `GET /api/me`、`/api/me/usage`（MCP query_usage 同源）、`/api/me/stats/daily`、`/api/me/stats/breakdown`（门户看板单一数据源：day×model×token 四轴 + 限流器当前速率，§11.12）、`GET /api/me/keys`、`PATCH/DELETE /api/me/keys/{id}`、`/api/me/logs`（scope 缺省 key / model / errors_only 过滤 + before 游标；回填 key 名与 ttft）、`/api/me/ledger`（账户流水：非消费动账事件 + 变动后余额）、`/api/me/orders`（充值订单含未支付态）、`POST /api/me/redeem`、`GET /api/me/aff`、`POST /api/me/topup`、`GET /api/pricing`（公开）、`POST /api/me/playground/chat`（同源流式中继，§11.39）、`GET /api/playground/presets`（公开：站点聊天预设） | 完整 |

**权限点读写分离**（`crates/okapi-api/src/permissions.rs`，全量清单由 `ALL` 常量导出并有
用例把关"新增常量必须登记"）：新增 `pricing.read` / `user.read` / `settings.read` 三个只读点，
使"只读运营角色"可查看模型定价与用户列表而不能改动。统计沿用 `billing.read`——统计即账务读，
不另立 `stats.read` 以免同一类资源出现两套权限点。

**删除语义定案**（`crates/okapi-store/src/mutate.rs`）：
- **软删**（channels / api_keys / users）：`billing_records` 引用这些 id，硬删会让历史账单
  失去可解释性；软删同时停用从属资源（删渠道连带停用其 key，防调度器取到孤儿 key；
  封禁/删用户连带吊销令牌并刷新鉴权缓存，否则缓存 TTL 内已发出的 key 仍能打数据面）。
- **配置类硬删 + 占用检查**（models / groups / plans / roles）：删除前查引用，被占用返回
  **409 + error_code**（`group_in_use` / `plan_in_use` / `role_in_use` / `group_is_default`）
  要求管理端先解绑——**不静默级联**，避免用户悄悄掉回默认组导致计费口径突变。
  - **【2026-09-08】"占用"只算活着的引用**：软删主体（users / api_keys）身上指向配置表的外键列
    都是无 `ON DELETE` 的，软删只置 `deleted_at`、绑定原样留着；而占用检查一律带 `deleted_at IS NULL`。
    两者一撞，墓碑上的死引用就成了"既不算占用、又拦得住硬删"——报 `internal_error` 500，而且这个
    配置项从此**永远删不掉**。按 `0001_init.sql` 的 `REFERENCES` 列逐个排查，命中三处，全部按同一
    形状修：`delete_role`（`users.admin_role_id`）、`delete_price_group`（`api_keys.group_override`）、
    `delete_channel_pool`（`api_keys.pool_override`）——确认没有活着的引用之后，**在同一事务里**把软删
    主体上的那一列置 NULL 再硬删。这不违背"不静默级联"：那条规矩防的是活人被悄悄改了计费口径，
    而软删主体已经 `status=2`、令牌全停，绑定不产生任何权限或计费效果。活人引用仍是 409，一个不放。
    其余 `REFERENCES` 列要么指向不软删的表（`plans` / `models` / `channel_pools` 之间），要么已带
    `ON DELETE CASCADE`（`user_groups` / `team_members`），不在此列。**新加配置类硬删时照此办理**：
    占用检查滤掉软删行的，就必须在同一事务里把那些行的引用列清掉。
- 定价类变更响应带 `requires_publish: true`，提示需发布新 epoch（PriceBook 是编译期快照）。

**前端接入状态**（2026-08-31）：管理后台已覆盖六类接口面——
渠道页（编辑/删除/测活/复制/批量启停删/上游模型发现/凭证轮换/**可见性矩阵勾选**）、
定价页（模型列表含四轴倍率与"未定价"高亮 + 删除、分组新建/列表/删除含占用计数、
规则启停与删除）、用户页（统一管理动作、分组覆盖、余额有效期、余额调整、角色分配）、
令牌管理页 `/admin/keys`（跨用户检索 + 停用/删除）、兑换码页（列表按状态过滤 + 按批次停用、
套餐列表与删除）、统计页（站点 KPI 概览卡 + 渠道健康 + 模型延迟 + 营收曲线）、
运维页（排行榜 + 保留策略 + 通知 + **系统设置全量表**，敏感键显示"已配置"占位）；
角色卡的权限点由 `GET /admin/permissions` 驱动为**勾选清单**（此前手输逗号分隔字符串，
易与后端漂移）并支持删除角色；门户已接自助令牌管理（改名/启停/删除）与
按模型消费分布（走 `mv_user_model_day`，与按日曲线互补：曲线答"何时花"、分布答"花在哪"）。

e2e 覆盖"权限分级"链路：普通用户 key 对六类管理面一律 403，且前端在 403 下呈现可读错误而非白屏。

Team 层 UI 已接入门户 `/portal/teams`（建团/成员增改与月度上限/自助发团 key/按成员分账），
并**补齐后端缺失的 `GET /api/teams`**——此前只有 `POST`，前端无从知道自己属于哪些团，
属 UI 驱动出的接口缺口；展示名从 `team:{name}:{短uuid}` 反解（取中间段，容忍团名含 `:`）。
Team 全部端点为 web session 鉴权（成员自助，与门户 key 单轨不同），故页面对 401
降级为"请改用邮箱密码登录"提示而非显示空列表；用例覆盖成员/非成员可见性与无会话 401。
按日志退款已接入运维页（幂等，重复提交回 already_refunded）；渠道 key 级权重与并发
已接入渠道编辑面板（并发留空提交 null = 解除上限，与"不改"区分；为此给
`ChannelKeyRow` 补上 `weight` 字段——加权随机的核心调度参数此前管理端不可见）。

TOTP 自助绑定已接入门户 `/portal/security`（两段式：取密钥 → 验证码确认；otpauth 链接以
只读输入框供手动录入，不渲染二维码——那需要引入前端库而 §1 选型已冻结，为单个绑定流程
加依赖不划算）。与 Team 层同受 session 约束，401 时统一降级为"请改用邮箱密码登录"，
e2e 有专项断言覆盖这条降级路径（避免退化成空列表或哑按钮）。

**至此六类接口面的后端与 UI 均已闭环**，管理员与用户的日常操作无需再直连数据库或 curl
（取证：74 个控制面端点逐一比对前端调用，未接入者为 0；`/pay/callback/*` 与
`/auth/oauth/*/callback` 属服务端回调，本不该由前端调用）。

该比对顺带查出一个安全缺口并已修复：**前端登出此前只清本地 key，未请服务端清
session**。邮箱密码登录会建 Redis session（Team / TOTP 页面靠它鉴权），残留 session
在共享设备上可被下一个人继续使用。现登出先调 `POST /auth/logout` 再清本地，
服务端清理失败不阻塞本地登出；e2e 有断言锁定"登出后 session 鉴权端点须回 401"。

**安全约束**：`/admin/users/{id}/manage` 不可作用于自己（`self_target`）、不可作用于
super_admin（`super_admin_protected`，防互踢导致站点失去最高权限）；批量渠道操作要求
`all` 属主范围（own 范围逐条校验会放大误操作面）；设置列表对含
secret/key/token/password/webhook/credential 的键只回 `configured` 布尔占位，明文永不出接口。

### 11.7 核心链路开箱体验（供应商 → 模型 → 渠道，2026-08-31）

对照 new-api 的"渠道配置 → 模型绑定"链路补齐两处开箱缺口。链路本身早已通
（建渠道 → 配定价 → 发布 epoch → 生效），差的是**少手填、少拼错**。

**模型名 → 供应商自动归类**（`crates/okapi-store/src/vendor.rs`）。new-api 把供应商
建成独立 `Vendor` 表并在启动时自动 upsert；我们**不新增表**——`models.vendor` 已是
字符串列，供应商在本系统只用于展示分组与筛选，没有需外键约束的属性（图标属前端资源），
符合 §11.4 吸收判据②。归类仅在 vendor 为空时生效，管理员显式值永不被覆盖。

规则不凭印象罗列：以 LiteLLM `model_prices_and_context_window.json`（3400+ 条真实
模型清单）反查覆盖率，初版只有 **76.7%**，据此补齐后达 **98.4%**。该过程暴露一个
凭印象绝对想不到的缺陷——**Bedrock/Vertex 的区域前缀**（`us.` / `eu.` / `apac.` /
`global.`）会让 `us.amazon.nova-lite-v1:0` 匹配不上任何规则，这不是加规则能解决的，
必须先剥离前缀。快照固化在 `crates/okapi-store/tests/fixtures/model_catalog.txt`，
`coverage_over_real_model_catalog` 用例把覆盖率纪律钉住（阈值 95%，留清单波动余量），
新增厂商系列漏登记会被它拦下。匹配取**最长命中**而非声明顺序首次命中，否则
`chatglm` 会被 `glm` 抢走、加规则时极易踩顺序坑。

**渠道创建时的模型选择器**：从已配定价的模型按供应商分组勾选，未定价者标红
（建了渠道却没定价，请求同样被拒）。手输框保留为兜底——上游有而本站未定价的模型
仍可手打。此前只能手输逗号分隔字符串，而模型名拼错的后果是请求直接 404 且不易排查。

**顺带修掉的测试基建缺陷**：`cargo test` 并行时每个测试二进制各建两个连接池
（setup + build_state），默认 16 连接 × 十余个池 > PG 的 100 上限，导致 `build_state`
偶发失败、测试随机红。已把 `dev-deps.sh` 的 PG `max_connections` 提到 300，
并在 `.env.example` 给出 `OKAPI_PG_POOL=6` 的本地建议值。这类随机失败比真失败更坏
——它会训练人忽略红灯。

### 11.8 后台布局与信息架构（2026-08-31）

对齐主流中转后台的三区结构（new-api 前端亦拆为 `app-sidebar` / `app-header` /
`nav-group` / `mobile-drawer`）：

- **左侧分组导航**：功能一多，平铺列表就找不着东西。管理端按运维动线分组——
  总览 → 供应商接入 → 模型与定价 → 用户与权限 → 数据统计 → 系统；门户按用户
  关心的三件事分组——用得怎么样 / 额度与账单 / 账号与协作。每项带 lucide 图标。
- **顶部栏**：当前页标题（取最长匹配的导航项，避免 `/admin` 抢走 `/admin/channels`）
  \+ 常驻身份区（余额与价格组——中转后台最常被问的两个问题，放常驻位省一次跳转）
  \+ 语言/主题/登出。
- **窄屏折叠为抽屉**（`md` 断点 + 遮罩）：渠道故障常在手机上临时处置，折叠比横向
  滚动可用得多。

**页签化拆解（2026-09-01）**：新增 `components/ui/tabs.tsx`（受控页签，无新依赖），
把"一屏堆一堆"的五处拆开——原则是**常驻上下文 + 一次只看一块**：
- 统计页：KPI 概览常驻，渠道健康/模型延迟/营收/排行四张卡改页签。此前五卡全挂，
  一进页面并发五组 CH 查询且滚动无尽头；页签后仅激活卡挂载，查询随切随发；
- 运维页：退款/对账/保留三个**不可逆动作**各自页签——同屏堆三个提交按钮正是
  误点的温床；系统设置页同理拆 全量设置表/通知 两签；
- 渠道抽屉：新建收敛为"接入/凭证/模型"三段极简线性表单（行为开关与调度参数
  走缺省——建渠道时用户根本还不知道要不要 thinking 转正文，问了也是瞎选）；
  编辑按 接入/模型/调度/行为 分页签，表单状态提升在抽屉层、切签不丢改动，
  底部"保存"提交全部页签字段，独立端点（轮换/池/每 key 参数）仍在所属页签内单独提交；
- 用户抽屉：概览常驻（改任何东西前先看清对象），状态动作/角色/余额/分组分页签
  ——此前调余额要先滚过封禁按钮，误触面太大。
页签标签全部复用既有卡片/分段的文案键，零新增文案。

**界面翻新（2026-09-02，无新依赖）**：全站过一遍"展示与操作是否原始"，分三层收口。
- **令牌与外壳**：`index.css` 补 popover/accent/sidebar 一组色、三档阴影、入场动画
  （fill-mode 一律 none——终态带 transform 会把抽屉内的 fixed 弹层困住）、等宽数字、细滚动条；
  主题持久化（`lib/theme.ts`，亮/暗/跟随系统，`index.html` 内联脚本首屏前挂类防闪）。
  外壳：侧栏可收成图标栏（localStorage 记忆，窄屏仍是全宽抽屉）、品牌标（`components/brand.tsx`
  内联 SVG 走令牌）、底部身份卡（角色/用户号/分组）、顶栏语言与主题改下拉菜单；
  余额徽章与登出按钮保持常驻（e2e 依赖其可见）。
- **共享组件**（`components/ui/`）：`toast`（模块级队列，`<Toaster/>` 挂路由根——此前每页一行
  12px 灰字当反馈，成功失败长得一样且不消失）、`tooltip`（portal，替代慢一拍的原生 title）、
  `segmented`（互斥短选项；替代"几个实心按钮并排"——那像一排动作而不是单选；仍是 `<button
  aria-pressed>`，不与 role=tab 混）、`skeleton`/`TableSkeleton`（加载不再闪一下空态）、
  `stat`/`InlineStat`（总览/门户/实时条/日志统计条四处手写的 KPI 卡合一）、`menu`、
  `copy-button`（五处静默 `clipboard.writeText` 补反馈）、`alert`、`search-input`、
  `selection-bar`（批量动作从顶部工具栏改为选中后底部浮起——勾到第 20 行时按钮不该在屏幕顶上）、
  `field`、`password-input`。既有组件只做加法：Button `loading`/`secondary`/`link`；Badge `dot`；
  Table `dense`/`stickyHeader`/`numeric`/`Tr selected`；Drawer portal + 锁滚动 + 自动聚焦 + 三档宽；
  Confirm 动画 + 回车确认；Tabs `underline` 变体 + 图标/计数；Pagination 页码；EmptyState 可带动作。
- **页面**：登录/注册/初始化改双栏品牌面 + 真 `<form>`（回车提交、密码管理器可用、显隐密码）；
  设置键值表按前缀分组 + 编辑改抽屉（此前编辑表单出现在整表**底部**）；门户充值/安全/邀请/团队
  四页补页头与结构（团队详情改抽屉，安全改两步流程）；密钥新建/改名改抽屉；日志两页行展开改为
  分区网格 + 可复制 ID；渠道/用户/模型/令牌列表页统一搜索框形态、结果计数、筛选空态与骨架屏；
  公开价格页补公共页头/页脚、搜索与粘性表头。列表页与运维卡的 `msg` 状态全部改 toast。
  e2e 冒烟 10/10 绿，四道前端守卫全绿。

**顺带修掉的 e2e 可重复性缺陷**：每个用例各注册一个用户，而 `/auth/register` 有
每 IP 限流（默认 5/分钟），反复跑必然撞 429 而红——那种红会掩盖真实回归。三处改动：
① 全文件共用一个测试账号（登出用例也复用其邮箱密码：同一账号可多次登录建新 session，
其余用例走 API key 不受登出影响）；② 注册/登录请求带轮换的 `x-real-ip`，使每轮独立
计数（限流本就按 IP，后端限流用例同样这么做）；③ 断言失败消息带上状态码，
撞限流时一眼可辨而非只看到 `Received: false`。改后连跑五轮均 6/6 绿。

### 11.9 渠道 / 模型 / key 关系五方对照与定案（2026-08-31）

对照 new-api（QuantumNous main 源码）、Sub2API、LiteLLM Router、老 ok-api（zip 源码）
与本项目。完整对照表与逐项论证见 `docs/database.md` §3.7；此处只记决策与理由。

**保留本项目原有的两处优势**

1. `channel(1) → channel_keys(N)` 建表。new-api 把每把 key 的状态存在按数组下标索引的
   JSON map（`ChannelInfo.MultiKeyStatusList map[int]int`）里，删一把 key 下标即错位，
   也无法按 key 查冷却、出统计；Sub2API（account）、LiteLLM（deployment）、
   老 ok-api（provider_api_keys）都以凭证为调度单元，20 把同端点 key 要重复 20 份
   base_url 与模型清单。建表方案两个问题都没有。
2. 全局唯一模型名 + 一等定价。老 ok-api 的 `UNIQUE(provider_id, model_code)` 让同一个
   gpt-4o 跨两家上游成为两行、要定价两次，用户侧模型名还会歧义。

**改掉的一处：`price_groups` 兼任两职**

`group_ratio` 定价 + `group_channel_bindings` 定可见性，两件事无内在关联。
"同价不同池"（stable / fast 同价）或"同池不同价"（限时促销）都得复制分组并手工
同步倍率；更要紧的是**没有任何一张表拥有"怎么在候选里选"**，导致 least_latency、
模型级 fallback 这类能力无处安放。故拆出 `channel_pools`（池 = 一组渠道 + 选路策略），
`price_groups.pool_code` 与 `api_keys.pool_override` 引用之。

可见性两侧同时约束，与改造前语义一致：**有池 = 只看池内渠道；无池 = 只看未被任何池
认领的渠道**（strict_group_isolation=true 时无候选）。"入池即专属"是刻意的——
第一版只按用户侧过滤（无池 = 全部可见），结果把高价渠道放进 vip 池后免费用户照样
打得到，池退化成标签而非隔离手段；`console_visibility` 用例正是在这里报红。
**【2026-09-02 被 §11.14 取代】**：这套三态在复核中暴露出"vip 组看不到任何公共渠道"
的不对称与 UI 文案相反两处缺陷，收敛为单一规则 + 内置 default 池，见 §11.14。

**借入的四项能力（各有出处）**

| 能力 | 出处 | 落点 |
| --- | --- | --- |
| per-key RPM 上限 | 老 ok-api `provider_api_keys.rate_limit_rpm` | `channel_keys.rpm_limit` + Redis `rpm:ck:*`；超限**摘出候选**而非拒绝请求，同渠道其它 key 仍承接 |
| per-key 日消费上限 | Sub2API account 级限额 | `channel_keys.daily_spend_cap_micro` + Redis `spend:ck:*`（结算后累加，软实时） |
| per-key 模型子集 | 老 ok-api `supported_models` | `channel_keys.model_subset`（null = 继承渠道）；同组织两把 key 的模型权限常不一致，此前只能靠拆渠道表达 |
| 可配路由策略 | 老 ok-api `routing_mode` / LiteLLM `routing_strategy` | `channel_pools.routing_strategy`：`priority_weighted`（默认，历史行为）/ `least_latency` / `least_usage` / `least_concurrency` / `soonest_reset`（2026-10-20） |

`least_latency` 落到实处而非只存一个字符串：结算侧按 `new = old*0.7 + sample*0.3`
写 Redis `lat:ck:*`（只采成功请求，失败请求的耗时多是超时，混进去会把刚恢复的 key
长期压在队尾），层内按 EWMA 升序；**无样本的 key 按本层中位数参与**——给 0 会让新 key
抢下全部流量，给极大值则永远排不上。priority 分层在两种策略下都严格生效：层是运维
显式表达的"先用谁"，不该被时延推翻。

热路径成本：默认池零额外 Redis 往返；`least_latency` 池才逐 key 取 EWMA；
RPM 与日消费闸仅在该 key 配了上限时才发起 Redis 调用。

**【2026-10-20】按使用量 / 最少并发**（迁移 `0002_pool_load_strategies`）：池策略加 `least_usage`、
`least_concurrency`，与 `least_latency` 一样只用于对话类入口（chat / messages / responses / gemini；2026-11-07 起媒体端点也按池策略排，
见 §11.72），只排层内先后，priority 分层与主池 / 降级池顺序照旧。
- `least_usage`：读数是 key 当日消费 `spend:ck:*`（日消费上限闸那份计数，UTC 零点清零）。多个订阅账号放同一池时
  用它把用量摊平，少撞单个账号的限额。
- `least_concurrency`：读数是 key 未到期的在途租约数 `conc:ck:*`（并发上限那套租约）。此前只有配了上限的 key
  才登记；该策略的调度队列发出的候选带 `count_in_flight`，没设上限也登记一份上限为 `i32::MAX` 的只计数租约。
  它登记不上、续不上都只是少计这一次，不拦请求、不中断流（不触发 `concurrency_lease_lost`）。同一把 key 经别的
  策略的池转发、又没设上限时不登记，这部分在途读不到。
- 排序键是「读数 ÷ 权重」，权重仍表达分流份额；读数相同（包括空闲时都为 0）按 `priority_weighted` 的同一
  抽样随机排，不会永远先给输入序第一把 key。没有读数的 key 按 0：当日没花过钱、眼下没有在途，本来就该先用它。
  读 Redis 失败时整份读数为空，退化为按权重随机。
- 每个请求多一次 Redis 往返（管道里逐 key GET / ZCOUNT）；`least_concurrency` 另有租约登记、续租与退回。
- 验收：`scheduler` 单测（层内按读数 ÷ 权重排、层间不被推翻、读数相同按权重抽样、只有该队列打标）、
  `channel_permit` 单测（只计数租约不拦、续租、退回归零、丢失不判过期）、`gateway_m2_sched` 两个端到端用例
  （消费多的 key 让路；两把无上限 key 上第一个慢请求在途时第二个分到另一把，结束后在途归零）、
  `console_write_receipts`（新取值能存能读、未知值 400）、前端 `write-forms` 池抽屉。

**【2026-10-20】额度余量不再推翻池策略；加 `soonest_reset`**（迁移 `0003_pool_soonest_reset`）：
- 问题：`account_control::retain_available` 在池策略排好序之后，又按订阅账号的额度余量（精确到 1%）把同层重排一遍。
  订阅账号都有观测、余量各不相同，所以任何策略都被它覆盖，新会话全去余量最大的那个账号；余量每 5 分钟才观测一次，
  两次观测之间同一个账号连续吃下所有新会话（线上按小时看，4 个账号常常只有 1–2 个在接）。
- 现在额度观测怎样参与排序由池策略决定（`QuotaOrder`，排除在任何策略下都照旧生效）：
  `priority_weighted` 按余量分三档（≥50 / 20–49 / <20，没有观测按中档），档内保持加权随机；
  `least_latency` / `least_usage` / `least_concurrency` 只筛不排；新策略 `soonest_reset` 层内按最近一次窗口重置升序
  （`Snapshot::next_reset`，先用快要重置、过期作废的额度；没有观测的按本层中位数）。层与主池 / 降级池顺序都不被推翻。
- 诊断里被跳过的候选（`excluded`）带结构化原因：`rule`（`exhausted` / `threshold` / `window_limit`）、窗口、
  用量、上限、重置时刻；管理端日志详情新增「跳过的候选」一段直接渲染（门户的诊断白名单不含它）。
- 验收：`account_control` 单测（原因字段、分档保持层内顺序、只筛不排、soonest_reset 的中位数）、`Snapshot::next_reset`
  单测、`console_write_receipts` 新取值、前端 `logs` 诊断抽屉。

**明确不借**：老 ok-api 的 provider 分域模型（定价重复 + 名字歧义）、绝对价存储
（倍率心智已与主流对齐，§11.5）、new-api 的物化 `abilities` 表——候选查询当前不是
瓶颈，物化要额外维护一致性；待真成瓶颈再议（届时池已把可见性收敛为一次 join）。

**开放项（2026-09-01 已实现）**：`models.fallback_models`（模型级降级链）按 DESIGN
§3.4.1 定案落地。触发点收敛为 `no_available_channel` 一处（候选为空或全被
RPM/日消费/并发闸摘除，即 `try_model` 零 attempted）——上游 4xx/5xx 是"打过了没
打通"，绝不降级；单跳由"降级请求携带空链"结构性保证（`fallback_billing` 置
`fallback_models = []`，不递归消费降级模型自己的链）。计费按实际服务模型重建
`CalcContext`（价簿无价的环直接跳过，否则结算 fail-closed 退款让用户白等），
`pricing_snapshot` 仅降级时追加 `requested_model`；降级目标同样受 key
`model_allowlist` 约束（在 handle_chat 过滤，降级不是白名单后门）。配套：console
upsert 校验链条目须为已存在模型（≤8、去重去自引用），删除模型时被引用回 409
`model_in_fallback_chain`（静默删链等于兜底悄悄变短）；前端模型抽屉 TagInput 编辑。
验收 `gateway_fallback.rs` 五用例：零候选降级计费口径（2× 倍率 + 快照）/ 4xx 不触发 /
单跳 / 跳过幽灵与无价环 / 白名单闸。

### 11.10 迁移压平与开发环境重置（2026-08-31）

发布前把 `migrations/0001–0016` 压成单文件。理由：项目无生产部署，16 个增量里一半
是"加一列"，且 0015 把 0004 建的表整张替换掉——保留链条只会让新读者沿着已被推翻的
中间态读一遍。

压平的等价性用机器验证而非肉眼 diff：按增量链条建的库与按压平文件建的库逐项对拍
列定义 / 索引 / 约束（328 列、74 约束全等，唯一差异是一个索引名——旧路径先建 `code`
列再改名 `code_hash`，索引名留在了旧名上，压平后名字反而与列一致）。此后由
`crates/okapi-store/tests/schema_shape.rs` 长期守形状：关键列在、废弃表不在、明文列不在、
池策略 CHECK 生效；该守卫做过变异验证（故意加一个不存在的必需列与一张废弃表，
两处都被抓出）。

**`scripts/dev-reset.sh`**：改 0001 后已应用的库会因校验和不符报
`Migrate(VersionMismatch)`；而只重建 PG 又会让 Redis 与 ClickHouse 里旧 user_id 的
存量数据串味——PG 的 id 从 1 重新开始，旧聚合会被算进新用户的账，表现为对账与 CH
用例莫名失败（本轮实际踩到两次）。故三处必须一起清，脚本一条命令完成重置并灌注
演示数据（超管 / 模型含多模态轴 / 三个池 / 五条渠道 / 分组绑池 / 发布 epoch）。

**第二次压平（2026-10-06）**：应用户要求把 `0001–0038` 连同当时只在本地跑过、没入库的 0039（会话绑定登录 key）
压成单个 `migrations/0001_baseline.sql`
（文档里出现的 00xx 都是历史编号，演进见 git 历史）。基线由完整迁移后库的 `pg_dump --schema-only`
整理而来：按业务分区（身份 / 设置与审计 / 定价 / 订阅充值 / 渠道 / 出口代理 / 计费账本 / 媒体任务），
主键、唯一约束、自增列收进建表语句，外键统一放在最后，视图与函数按依赖排序，种子只有默认池与默认分组。
等价性同样机器验证：两个空库分别跑旧链条与基线，`pg_dump` 结构逐字一致、种子数据一致（时间戳归一）；
`col IN (...)` 形式的 CHECK 按原写法还原，否则 pg_dump 的展开式重新解析后存储树不同。
只对旧数据有意义的修补随之去掉：渠道 token 累计的历史回填（0035）、Claude Code 旧配置改写（0036）、
`settings.proxy_url` 转代理（0037）、作废无绑定的旧登录 key（0039）；相应两条重放旧迁移的用例改为
直接验证仍然存在的逻辑（`channel_token_totals_follow_settled_records` 测触发器，
`retired_mimic_switch_is_rejected_and_old_revisions_run_as_latest` 测运行时与写入拒绝）。
项目仍在开发、没有部署，**不做历史兼容**：压平前建的库启动会报 `VersionMissing / VersionMismatch`，直接
`scripts/dev-reset.sh` 重建。本机开发库当时已跑到 0039、结构与基线一致，所以只把 `_sqlx_migrations` 收成了一行
（删 2–39，版本 1 的 description 改为 `baseline`、checksum 改为基线文件的 SHA-384）；按 git 历史建的库最多到 0038，
缺 0039 的列，不能照此只改记录。

**第三次压平（2026-10-19）**：把基线之后的 0003–0008（倍率精度与非负约束、热路径与准入维护索引、`billing_outbox`
的 autovacuum / fillfactor、`usage_details` 不压缩、用量明细生成列）并回 `0001_baseline.sql`，迁移目录又只剩一个文件。
各项写回所属表的定义处；`IN (...)` 谓词照原迁移写法，不用 pg_dump 的展开式（理由同上）；`billing_events` 上两个索引
的建立顺序照旧，分区上自动生成的索引名（`…_created_at_idx` / `…_idx1`）才一致；0007 里重写旧压缩值的 UPDATE
只对旧数据有意义，去掉。等价性三重验证：旧链条库与新基线库 `pg_dump --schema-only` 逐字一致（只差 pg_dump 每次随机的
`\restrict` 令牌），种子一致；新基线库补上线上才有的 `pg_stat_statements`、`_sqlx_migrations` 与 worker 建的下月分区后，
与线上库的 pg_dump 也逐字一致。这次已有线上库（45.158.23.170，有真实数据），不能重建：结构本就与基线一致，只把
`_sqlx_migrations` 收成一行（删 3–8，版本 1 的 checksum 换成新基线的 SHA-384），在新镜像起来前一刻改，旧二进制不会
在两者之间重启。本机或别处按旧链条建的库同样处理：先确认已跑到 0008，再照改记录；没跑到的直接 `scripts/dev-reset.sh`。


### 11.11 路由诊断器（2026-09-01）

五方调研（§11.9）暴露的共同故障形态是"链路断在中间看不见"：new-api FAQ 的
"无可用渠道"要自查 用户分组/渠道分组/渠道模型 三处，老 ok-api 还多一层
"渠道绑定 vs 自动发现"之谜。Okapi 概念正交化后链路是 令牌→分组→池→渠道→key
四跳，跳数没变少，可见性问题一样存在——故补 `GET /admin/diagnose/route`
（channel.read；入口在渠道页工具栏），一次调用回答"为什么这个请求没有候选"：

- **逐环报告**：模型（别名感知、区分 不存在/已停用/未定价——未定价时有渠道也
  没用，结论必须指向真正的病根）→ 分组与池（`pool` 参数模拟令牌 pool_override，
  优先于分组；报告 strict 开关与选路策略）→ 渠道与 key 全集（含被淘汰者，
  淘汰原因：channel_disabled / not_in_pool / pool_claimed / strict_isolation /
  key 六态 / model_subset_mismatch）→ 降级链逐环可投性预览（与网关
  fallback_billing 同判据）。
- **口径不漂移**：幸存者集合直接复用生产查询 `candidates_for_model`，诊断只负责
  给"没进集合的"找原因（`diagnose_channels` 提供不过滤的事实底座）；用例断言
  诊断结论与生产候选数一致。
- **边界**：只诊断配置层淘汰（占"无可用渠道"工单的绝大多数）；RPM/日消费/并发
  等 Redis 运行期闸只展示已配置的上限，不读实时计数——那些是分钟级自愈的瞬态，
  诊断快照没有行动价值。
- 验收 `console_diagnose.rs` 五用例：池认领 vs 钉池、模型侧三结论、key 级原因、
  降级链预览、权限 403。

### 11.12 统计展示面三方对齐（2026-09-01，new-api §3.5 基线 + 老 ok-api dashboard 源码拆解）

**调研底座**：new-api 的字段级对照此前已在 docs/database.md §3.5 完成（logs 表 +
quota_data 看板 + 日志页 Stat 统计条，2026-08 逐字段核对）——数据列早已是超集，
但**查询出口与展示面存在四处真实缺口**；老 ok-api 的 dashboard 面（zip 源码
`internal/admin/{handler,service}/dashboard*.go`）拆出 11 个端点逐一对照。
本轮把"存了但看不到"的部分补齐：

| 缺口 | 对照来源 | 落点 |
| --- | --- | --- |
| **管理端全站日志页完全缺位**（此前只有门户"我自己的日志"与 MCP search_logs——后者查 PG，没有渠道/TTFT/重试等排障列） | new-api 日志页（运维最高频面） | `GET /admin/logs`（CH raw，全维过滤 + 名字回填）+ 前端 `/admin/logs` 页。时间窗两制：四档相对预设（1h/24h/7d/30d）+ **绝对起止**（`from`/`to` RFC3339，对账"某一天的账"；new-api 日志页同有）——两者互斥，填了起止预设熄灭；地址栏与后端只认 UTC，`datetime-local` 输入在前端换算，避免时区随浏览器漂移；**非法时间 400 而非静默回落相对窗口**（要"8 月 30 日"却拿到"最近 24 小时"比报错糟得多），统计条同一套过滤 |
| **日志页统计条** | new-api /log/stat + docs §3.5 末条定案 | `GET /admin/logs/stat`：窗口累计恒走 CH；RPM/TPM **无过滤走 Redis 秒桶、带过滤退化 CH 60s 窗**（响应带 rate_source 标注，前端徽章区分"实时/60s 窗口"） |
| **Redis KPI 计数从未落地**（docs §2.2 "M2 与看板一起接入"欠账；DESIGN §9 称实时看板是"白送的差异化"，实际连写入方都没有） | 设计自身欠账 | `kpi_record`（单 Lua 四序列秒桶累加，挂在 `settle_write` 收口处——七个计费端点一处全覆盖；只计 log_type 2/5，退款与管理事件不抬流量读数）+ `kpi_window`（MGET 整窗，刻意跳过累加中的当前秒）+ `GET /admin/stats/realtime` + 仪表盘实时条（5s 轮询 + sparkline） |
| **错误分布**（"错误率 3%"不可行动，"三成是某渠道的 429"才可行动） | 老 ok-api error-breakdown / error-trends | 新增 **mv_error_hour**（仅失败行的预聚合：error_code×hour×channel×model）+ `GET /admin/stats/errors`（按码归并 + argMax 高发渠道/模型）+ 统计页"错误分布"页签，错误码可点跳日志页 |
| **资金流入概要**（看板全是"钱怎么花"，没有"钱怎么进"） | 老 ok-api RevenueSummary（deposits/consumption 分列） | `GET /admin/stats/cashflow`（PG billing_events：充值/兑换补偿/管理扣减/过期四桶，**符号进 GROUP BY**——先 SUM 再看符号会让扣减被入账吞掉；PG-only，无 CH 的最小部署也可用）+ 收入页签资金流入行 |
| **环比锚点**（"今日 1485 次"无法判断高低） | 老 ok-api Overview 的 yesterday_* 三字段 | `/admin/stats/overview` 增 `yesterday` 档（整日聚合，前端文案标"昨日"不假装同比）；KPI 卡副行改「昨日 X · 近 N 天 Y」双锚点 |
| **按模型堆叠的消耗趋势**（new-api 数据看板的招牌视图；"钱花在哪个模型、占比怎么变"此前只有全站总量曲线） | new-api 数据看板 / 老 ok-api GetModelConsumptionTrend | `GET /admin/stats/model-trend`（mv_model_hour；单日按小时、多日按天出桶；Top N 按窗口消耗排序、其余 Rust 侧折叠进 `__other`——模型名不进 SQL 省掉 IN 列表转义）+ 统计页"模型消耗"页签（堆叠柱 + Top 8 图例，设为落地页签）。测试教训：用例模型名**取固定值**——随机名每次重跑各铸一对大额"鲸鱼"序列，跑十次挤满 Top 20 造成首跑绿复跑红的自污染；固定名跨跑累加进同两条序列，恒居 Top 2 |
| **client_type 分布**（§9/§10 设计在案、无出口——与 KPI 同类欠账） | new-api #5277 | 新增 **mv_client_day**（含 `uniqState(user_id)`：请求数说"谁在刷"，去重用户数说"谁在用"）+ `GET /admin/stats/clients` + 统计页"客户端分布"页签。顺带修掉 UA 规则表的**数据质量缺陷**：原规则 `openai-python`/`openai-node` 与 Stainless 生成的官方 SDK 真实 UA（`OpenAI/Python 1.x`、`OpenAI/JS 4.x`、`Anthropic/Python`、`Anthropic/JS`）永远匹配不上，分布图里最大的一类流量会全落"未识别"；规则表扩到 30 条并按特异性降序（工具在 SDK 前——Claude Code 的 UA 同时带 anthropic SDK 标识，先匹 SDK 会归错类），三组单测钉死 |
| **用户门户看板**（new-api 数据看板的另一半受众是用户自己；我们门户只有 余额/累计/分组 三卡 + 单色按日柱 + 模型金额条，且 `scope=key` 下没有任何按模型拆分） | new-api 用户看板六卡 + 按模型堆叠趋势 + 模型分布 / 老 ok-api 用户用量页（今日消费 + **当前** RPM/TPM + 趋势/按令牌/按模型/明细四维度）/ Sub2API 的 input·cache·output 拆分 | 新增 **mv_key_model_day**（user × key × model × day + token 四轴 + amount/discount/errors；主键前缀让 key/user 两种视角都是前缀扫描）+ `GET /api/me/stats/breakdown?scope=key\|user&days=`——**一次查询喂全部视图**：六张 KPI（余额 / 窗口消费 / **已为你节省 Σdiscount**（§5.2 设计在案首次呈现）/ 请求数 + 平均 RPM / Tokens + 缓存命中率 / 当前速率）+ 三页签（消费趋势 = 按模型堆叠 Top 6 + 其他；模型分布 = 占比条 + 每次均价 + 缓存命中；**Token 构成** = input·cache read·output·reasoning 互斥四段横条 + 按模型表），切签零请求。**RPM 口径定案**：new-api 的"平均 RPM = 窗口总量 ÷ 分钟数"对个人用户恒为 0.00x（测试实锤：2 笔/2 天千分位截成 0，改百万分位保留为副行文案）；headline 采老 ok-api 的**当前速率**并叠加 Okapi 特有的一层——直接读限流器计数器 `rl:{uid}:k:*:rpm/tpm/rpd:<桶>` 与 key 上限并列显示（"12 / 60"，≥80% 转黄、触顶转红），回答"我离限流还有多远"——事后按 usage 算的速率答不了这个问题；汇总视角无单一上限，退回平均 TPM |
| **用户日志页**（new-api 用户日志页：按令牌/模型过滤、翻页、首字耗时、令牌名列；我们是无过滤固定 100 行、看不出哪把 key 发的） | new-api 用户日志页 / 老 ok-api MyUsageHistoryPage 的 record 维度 | `/api/me/logs` 增 `scope`（**缺省 key**）/`model`/`errors_only` 过滤，回填 `key_name` 与 `ttft_ms`；门户页重做：范围/模型/只看失败过滤 + `useInfiniteQuery` 游标翻页（id 倒序 + before，翻页期间新进记录不会让两页重叠）+ 汇总视角显示 key 名列 + 账单解释器保留。**顺带修掉一处隐私一致性缺陷**：此前只按 user_id 过滤，合作商的员工 key 能翻到同一钱包下所有员工的请求，与 §6.1"门户缺省 scope=key 员工只见自己"相悖；现在 usage / breakdown / logs 三端点同一套 scope 语义。**CSV 导出**（new-api issue 常年诉求）：`lib/csv.ts` 客户端生成（RFC 4180 引号 + BOM 让 Excel 认 UTF-8，金额 USD 六位小数而非 micro——读者是人和 Excel），门户与管理端日志页都接；只导出已加载行，全量导出属报表任务不该由浏览器一次拉完 |
| **账户流水**（每个付费中转站都有、我们没有：new-api 钱包页充值记录 / 老 ok-api transactions / Sub2API 同类；`billing_events` 里充值/兑换/调整/退款/过期全在，用户侧零出口——付费关系里"我的钱去哪了"是信任的第一要素） | new-api 充值记录 / 老 ok-api MyBilling transactions | `GET /api/me/ledger`（billing_events 中 `recharge/adjust/refund/expire` 且 `delta≠0`——网关失败路径的 `refund` 事件 delta=0 只释放预扣不动账，不过滤会让每笔上游失败在流水里冒一条 $0 退款；每条带 `balance_after_micro`；**actor 不原样透出**，`admin:42` 折成 `source=admin`——管理员 id 属内部信息；退款带 request_id 可跳日志核对）+ `GET /api/me/orders`（recharge_orders 含待支付/失败态——"付了钱怎么没到账"要看的是订单状态而非流水；原币种金额按 NUMERIC 文本透出不经浮点）+ 门户 `/portal/ledger` 两页签（余额变动 / 充值订单：未支付单混进流水会让余额列对不上）+ 充值页挂"查看订单与到账记录"链接（付完钱最常见的追问放在提问处）。来源/类型/标签三层文案键化，未知标签原样显示不阻塞 |
| **行内退款**（按日志退款 #1790-10 此前藏在运维页一张卡里：先去日志页复制 request_id、再切运维页粘贴；而管理员正是在看到那条日志时决定要退的） | 人体工程学："看到问题 → 当场处置"，与深链同一原则 | 管理端日志行展开区新增退款动作（`billing.refund` 权限点不足整块不出现；只对成功且扣了钱的消费行显示）：理由输入 → 确认框（复用 `useConfirm`）→ 同一后端端点（幂等，重复回 already_refunded）→ 行内回显结果。运维页退款卡保留——凭工单里贴来的 UUID 退款仍是它的场景 |
| **代客用量视图**（管理员调余额、判退款前要先知道"他平时花多少、上次动过什么账"——抽屉里此前只有静态资料） | 老 ok-api 用户详情 UsageOverviewTab + UsageTrendChart | `GET /admin/users/{id}/usage`（`user.assist` + 审计 `user.assist.usage`）：近 N 天按日消费 + Top 模型（mv_key_model_day 用户前缀）+ 最近 10 条余额变动（billing_events，**含 actor**——与门户端点隐去管理员 id 相反：管理面要看得见谁调的账）。**CH 未启用时用量为空数组而非整体 501**：余额变动史不依赖 CH，不该被连坐（`stats_available` 标注）。用户抽屉新增"用量"页签并设为落地签——处理用户的第一步永远是看行为，动作签在其后；调完余额自动刷新该签 |
| **全链路健康的后台出口**（`diagnose` 此前只有 MCP 出口——AI 巡检能看到组件状态，站长自己的后台反而看不到） | 老 ok-api `make diagnose` / §7.2 诊断组 | `GET /admin/diagnose` 与 MCP 工具**共用同一函数**（AI 与人看到的必须是同一份事实）；落地页"需要注意"面板接入：PG/Redis/CH 不可达为最高优先级待办（账本链路挂了付费请求全部 fail-closed）、DLQ 有死信（统计已漂移）、outbox 积压 ≥1000、冷却 key 数；卡头四枚状态芯片 PG/Redis/CH/NATS——**未启用显示为灰而非红**：单机形态没有 NATS/CH 是正常配置不是故障（后端 `clickhouse: null` 与 `false` 区分） |
| **分组经营**（`mv_group_day` 此前仅 MCP usage_stats 可查，控制面无出口——与最初的 KPI 欠账同类） | 价格分组是站长的商业分层（free / default / vip） | `GET /admin/stats/groups`（分组倍率从 PG 回填 + 收入占比 + 错误率）→ 收入页签"按分组"表：倍率与收入占比同列，才看得出"vip 打 8 折却贡献六成收入"或"free 组占一半请求量却在烧错误率" |
| **余额有效期对用户可见**（#1790-6 是本站独有机制：钱会在某天被清零，而 `/api/me` 不返回那一天——用户看不到自己的钱什么时候没） | 信任问题而非功能缺口 | `/api/me` 增 `balance_expires_at`；门户余额卡副行直说"余额 X 到期清零"顶掉分组文案（钱什么时候没比在哪个分组重要），14 天内转黄、3 天内转红 |
| **站点公告**（§11.4 backlog 项；new-api 系统公告 / 老 ok-api 公告系统；"价格变了没通知"是 new-api issue 高频抱怨，而我们没有任何触达用户的渠道） | new-api 公告 / 老 ok-api announcements | 不新增表（吸收判据②）：`settings.site_notice` JSON（enabled/title/body/level/updated_at）；公开端点 `GET /api/notice` 经 60s 进程缓存读取，**只透出四个白名单字段并做类型收口**（settings 写入口是泛型 key/value，不能假设值形状：level 收敛三档、正文截断 4000 字、多余字段不出）；横幅挂在 Shell（门户+后台所有页）与登录页（停服通知对未登录者同样成立），关闭按 `updated_at` 记忆——同一版不再弹、重新发布再弹，**critical 档不可关闭**；后台设置页新增"站点公告"页签：结构化表单（级别枚举、正文换行）而非 JSON 文本框 + 所见即所得预览。**顺带修掉一处既有缺陷**：`set_setting` 只失效路由缓存不失效 `settings_cache`，同进程内任何设置变更（公告、限流阈值…）都要等 60s TTL 才生效——e2e 里"发布后立刻读"复现为空；写入口补按键失效（本机即时、多副本 TTL 收敛，与鉴权缓存同一取舍） |
| **死信队列的控制面出口**（"需要注意"里的 DLQ 待办文案说"到运维页重投或排查"，而运维页什么都没有——只有 MCP `dlq_list`/`dlq_requeue`；又一个"承诺跳转、落地没有"） | 老 ok-api outbox/DLQ 管理面（§11.4 已覆盖项在 UI 侧的缺口） | `console/dlq.rs`：`GET /admin/dlq`（billing.read；payload 摘要 request_id/用户/模型/金额——只看 id 与错误串没法判断"能不能重投"）、`POST /admin/dlq/requeue`、`POST /admin/dlq/discard`（billing.refund，与 MCP 同门槛）。**MCP 与 HTTP 共用同一 `requeue()` 函数**——AI 与人执行的必须是同一个动作。新增**丢弃**路径：毒消息（payload 本身坏的）重投只会再进 DLQ，此前无解；丢弃只置 `status=2 / resolved_at / resolved_by`（schema 里这三列一直没人用）不删行——审计要看得见"这笔账为什么没进统计"。连带修正 `diagnose` 与 MCP `dlq_list` 的口径：只数/只列 `status=0`，否则处理过的毒消息会让健康面板永远红。运维页新增"死信队列"页签：多选 + 批量（DLQ 一坏就是同一段故障期的一批，逐条点没法用）+ 每批确认（丢弃 = 永久缺席统计，重投 = 再写一次 CH）+ 错误原文不截断 |
| **渠道列表看得见"实际能不能打"**（列表"状态"列只有渠道级启用/停用：一条 3 把 key 全在冷却的渠道照样绿色"启用"——§3.4 六态状态机在最常盯的页面上完全不可见） | new-api 渠道页"自动禁用"状态 / Sub2API 账号状态视图 | 两列新增，零后端改动：**Key 状态**——全部可用静默（不加噪音）、部分不可用黄并列各态计数（冷却/限速/额度耗尽/封禁/凭证无效，hover 见最近错误）+ 最近一把恢复的剩余分钟（"几分钟后自愈"与"要人工介入"是两种事）、一把可用的都没有红"无可用 key"；**近 24h**——错误率徽章（与渠道健康卡同源同阈值）+ 请求数，点击深链到该渠道当日日志（高错误率自动附 errors_only），整表一次查询按 channel_id 分发到各行，CH 未启用静默显示 —。截图验证：`console_stats` 播种的 60 成功 + 20 失败渠道显示 25.0% 红 + 80 次。**最近测试**列（new-api 渠道页"响应时间/测试时间"对齐）：测活结果此前只在点击当下弹一次不留痕；现在 `probe_channel` 把结果写 Redis `ch:test:<id>`（30 天 TTL——提示性信息不进 PG，且会自然过期，列表上不会挂着半年前的"200ms"误导人），列表 MGET 回填：ok 给 ms（>2s 转黄）+ 时刻，失败给 HTTP 状态或 error_code；MCP `channel_test` 走同一函数同样留痕。工具栏增**测试全部启用渠道**（new-api 同有）：前端并发 3 路跑既有端点，逐条失败不中断，汇总"N 可达 / M 失败"。版面：渠道级启用/停用并入状态列（停用时 key 状态无意义直接显示"已停用"，操作列的电源图标已表达开关），名字列与地址同宽截断——长名字不该决定整表宽度；11 列 → 10 列，1440 宽下单行 |
| **看板 → 明细深链**（错误分布卡的"点错误码跳日志页"此前只跳到 `/admin/logs` 不带过滤——承诺未兑现） | 人体工程学："看到问题 → 一键到明细"，不该让人把刚看到的东西再手敲一遍 | `/admin/logs` 的**已提交过滤态 = URL search**（`validateSearch` 类型化：model/user_id/channel_id/error_code/request_id/errors_only/hours；仓内首个 search 路由），草稿为本地表单；地址变化（深链/前进后退）→ 表单跟随。五处看板维度接入：错误分布（错误码 + 同窗口）、渠道健康（渠道名；红/黄灯自动附 errors_only）、模型时延（模型名）、消耗排行（用户 id）、用户抽屉（"查看近 7 天调用明细"）。副产品：过滤后的日志页可刷新、可贴进工单 |

**实现要点**：
- 检索面吃用户输入字符串，与看板端点"只拼 clamp 整数"不同——新增
  `ChClient::query_with_params`（CH 服务端 `{name:String}` 绑定参数），转义交给
  服务端而非 Rust 手写；request_id 按 `{p:UUID}` 绑定，非法输入 fail-fast 而非全表扫。
- 三个 ClickHouse 别名陷阱被测试抓出并钉死：CH 的 WHERE/聚合参数**优先解析
  SELECT 别名**，`toString(ts) AS ts`、`sum(errors) AS errors` + `argMax(_, errors)`、
  `sum(prompt_tokens) AS prompt_tokens` 三种写法全部报错或错义——定式：聚合别名
  永不与原始列同名（JSONEachRow 本就把 DateTime64/UUID 序列化为字符串，toString 多余）。
- KPI 秒桶形态：`kpi:{kpi}:{req|tok|amt|err}:<unix_s>`（每秒 4 小键、TTL 360s、
  hash-tag 同槽使跨秒 MGET 成立），弃设计初稿的 ZSET 滑窗——后者按请求存成员，
  10k RPS × 60s = 60 万成员常驻；秒桶内存与流量无关，读侧一条 MGET 取满窗口。
  写入 fire-and-forget（账本原子、统计尽力，§2.2 末条既有纪律）。
- 权限沿用 `billing.read` 不另立 `logs.read`：日志每行都带金额与倍率快照，
  "能看日志不能看钱"是空档位（与 §11.6"统计不另立 stats.read"同判据）。
- 前端：`/admin/logs` 三段式（统计条 → 过滤器 → 明细表，行展开出工单三件套
  request_id/上游 ID/节点与调度链路）；过滤器草稿/提交两态（输入即查会把模型名
  每个前缀都打到 CH）；仪表盘实时条 CH 关闭时照常工作（只依赖 Redis）、
  拿不到时静默收起不占版面。翻页按"整页=可能有下一页"，不做 count 全扫。
- **不吸收**：老 ok-api 的 cache-stats 独立端点（cache_hit_bp 已并入统计条，
  按"命中 token/输入 token"口径——按请求数计会高估收益两个数量级）、
  latency-trends/ttft-stats 独立端点（mv_model_hour 分位已在 /admin/stats/models，
  按日趋势属图表粒度调整，不值得再开端点）、proxy 节点统计（§1.4 已排除代理池）。

验收 `console_logs.rs` 七用例：403 守卫 ×4 端点 / 检索列与名字回填 / errors_only
不混成功行 / 统计条双数据源切换（filtered→clickhouse、无过滤→redis）/ 秒桶计数
（含"跳过当前秒"语义）/ 错误分布归并与高发渠道 / 资金四桶符号分列。
`console_stats.rs` 增两用例：模型趋势 Top N 折叠守恒 / 客户端分布去重用户数。
`console_portal.rs` 端到端（真网关 + mock 上游 + CH 泵）扩展：breakdown 在 key 视角
只见本 key 两笔且 token 四轴逐笔累加、缓存命中 40%、百万分位平均 RPM 非零、限流器
当日计数 ≥ 2、未配上限为 null；user 视角三笔汇总且 `live` 为 null；`/api/me/logs`
员工 B 缺省只见自己一笔（key 名 / ttft 回填）、汇总视角三笔可按 key 名分辨、
errors_only 与 model 过滤各自命中。`console_portal_pages` 的跨用户隔离用例显式改走
`scope=user`（其记录用占位 key id 写入）；新增 `me_ledger_and_orders`：五类事件按来源
分类倒序 / $0 网关退款与他人事件不入 / 退款锚 request_id / 变动后余额 / `admin:7`
不透出 / 订单待支付+已支付两态 / NUMERIC 文本金额 / 无鉴权 401。

**设计评审走截图而非想象**（`frontend/e2e/screenshots.spec.ts`，`E2E_SCREENSHOTS=1 npx playwright
test screenshots` 才启用，1440 宽渲染 11 张 PNG 到 `test-results/screens/`）：本轮所有 UI 都是
"盲写"的，tsc/oxlint/e2e 只能证明它能跑。第一轮截图抓出六处肉眼级缺陷，全部修掉：
① **Recharts 3 的 Bar 入场动画在"切签后挂载 + 父级重渲染换 data 引用"下停在零高度**——
收入页签整张图空白，等 3s 仍空，关掉 `isAnimationActive` 即出；分析图不需要入场动画，
所有 Bar/Area 统一关闭（RealtimeCard 早已如此）；② Recharts 3 `Legend` 缺省 `itemSorter="value"`
按名称字母序，"Other"被排到最前、消费最大的模型排到最后，与堆叠顺序脱节——两张堆叠图
`itemSorter={null}`；③ 统计页概览卡把 `{{value}}` 占位符裸露渲染（用了需两个参数的
`kpiWindow` 却只传 days）；④ 上游成本未采集时"毛利 = 实收"是假象，概览卡改为与营收卡
同口径的"待采集"文案；⑤ 五列 KPI 卡副行"昨日 X · 7天 Y"一行放不下被截断，拆两个 span
交给 flex-wrap；"需要注意"待办文字截断——被截掉的正是"哪 16 条、该去哪修"，改两行 clamp；
用户抽屉第五页签误用带说明的字段标签当页签名，页签栏挤成两行；⑥ 待办"9 个渠道错误率
超 5%（如 ）"括号为空——`AttentionCard` 读 `channel_name` 而端点返回 `name`，字段名错了
一直没人发现。另：e2e/截图用例给演示超管兑的 key 现在用完即删，否则每跑一轮多一把垃圾 key。
第二轮把评审扩到产品承诺的另两种渲染模式——**深色主题**（§1.2）与 **390px 窄屏**（§11.8）：
① 两张堆叠图的色板是硬编码 hex，违反 `index.css` "组件禁硬编码色值"的令牌纪律；补
`--color-chart-1..8` 分类色板进设计令牌（OKLCH 等间距色相、亮/暗各一套亮度、色相刻意
避开 destructive/success/warning 附近——一个模型被涂成红色会被读成"出错"），两处重复
色板合并为 `lib/chart.ts`；② 深色截图第一次出来是浅色的——Playwright `addInitScript`
跑在文档刚创建时 `<html>` 尚不存在、加类静默失败，改为导航后 `evaluate` 加类，这才真看到
暗底下的对比度；③ 窄屏：KPI 降两列、控件与统计条正确换行、侧栏抽屉正常，但按钮文字
被挤成两行（"Export CSV"）——在 Button 基类补 `whitespace-nowrap`（shadcn 缺省有、本仓
漏了），空间不够由工具栏 `flex-wrap` 解决；宽表格内的模型名被从中间折断，格内 `nowrap`
交给表格横向滚动；④ 待办示例"如 #0"——id=0 是"无渠道"聚合桶，示例改为优先取有名字的渠道。

**全站交互逻辑检查（2026-09-02，对照 new-api / Sub2API 后台惯例逐页过）**：把此前未评审的
17 个页面 + 两个抽屉一次截齐，发现的问题归为四类并全部修掉：
① **有列表没编辑**——规则 / 渠道池 / 套餐 / 角色四页只有删除，改一条要记住 code 重新走
"Upsert"表单；四个抽屉统一加 `initial` 编辑态（code 锁定为身份、其余回填）+ 行内铅笔。
角色一项还牵出后端缺口：`create_admin_role` 是纯 INSERT，角色一经创建不可修改而删除又被
"仍有用户绑定"拒绝——改 `ON CONFLICT (role_code) DO UPDATE` 并在写后全量失效鉴权缓存
（与改用户角色同一动作），用例断言被绑定用户**立刻**获得新权限点；
② **数据库动词泄进按钮**——"Upsert model pricing / Upsert rule / Upsert plan / 写入规则"
全部改为用户动词"新建 X"（编辑走行内）；
③ **文字按钮竖排把行高撑成两倍**——管理端令牌页与门户密钥页的 "Disabled / Edit / Delete"
（"Disabled"既像状态又像动作）统一改为与渠道页同形态的图标动作；令牌页顺带补页头、
回车搜索、过期列（已过期红 / 7 天内黄）、限模型与覆盖分组徽章、"看它的日志"深链
（日志页 URL 新增 `api_key_id`）；门户密钥页补**新建密钥**入口（此前只能在登录页兑）：
`/auth/keys` 会话鉴权，401 降级为"请改用邮箱密码登录"，明文一次性醒目框 + 复制；
④ **数值噪音与截断**——倍率 `1.000000`/`0.9000` 统一 `formatRatio`（去尾零、最多 4 位、
纯字符串处理不经浮点，对齐 new-api 倍率表写法）；模型定价页增 `$/1M 输入/输出` 换算列
（站长对上游报价单时想的是美元）与**渠道数**列（定了价却零渠道 = 与"未定价"同类的
配了一半，此前只有诊断器能查）；公开价格页可用分组徽章封顶 4 个 + "+N"、模型列
`min-w-64`——开发库近百分组时每行曾长成一列标签；兑换码页"Spend"列改"面值"并补
生成/核销时间；设置页键名过滤框；充值页金额快捷档。
顺带发现并修正一处**权限点三方不一致**：`GET /admin/users` 守 `user.manage`，而 §11.6
与侧栏导航都按 `user.read`——只读运营角色看得见"用户"入口点进去却 403（正是布局注释
反对的模式），后端改为 `user.read`（管理动作仍 `user.manage`），与 `/admin/keys` 一致。

**CI 守卫复核**（跑齐 `.github` 里接入的四道闸，两道已是红的）：① `guard-i18n.sh` 把 JSX
注释 `{/* 中文 */}` 与块注释续行当成裸文案（只按行首 `//`/`*` 放行），25 处误报全是注释——
守卫的意图是拦**用户可见**的裸中文，改为带状态剥离块注释/JSX 注释/行注释后再扫，
变异验证：注入一行 `export const x = "裸文案"` 仍被抓到；② `guard-no-float.sh` 对
okapi-pricing `src` 内 `#[cfg(test)]` 单测里的 `unwrap()` 报"计费红线"——红线本意是生产路径
禁 panic，单测断言语境的 unwrap 正当；改为从首个 `#[cfg(test)]` 起截断（测试模块置于文件
末尾是 rustfmt/社区惯例），变异验证：往 okapi-domain 生产代码注入 `unwrap()` 仍被抓到。
守卫误报比缺守卫更坏：红灯常亮会训练人忽略它。③（后续轮次）`guard-i18n-keys.py` 把
`format('HH:mm')` 尾部的 `t('HH:mm')` 当成翻译调用报缺键——正则无词边界；加前置断言
`(?<![A-Za-z0-9_.$])`，变异验证：注入真缺键仍被抓到。`guard-i18n-keys` 800/800 中英对齐（我自己
写的临时核对脚本一度报 6 个缺键，是它没处理 prettier 把长值折到下一行的键——守卫是对的）。
代客用量：`console_users`（无 CH）断言 403 / `stats_available=false` 且用量为空 /
余额变动史照常且 actor 可见；`console_logs`（有 CH）断言按模型与按日聚合命中播种三笔。
`console_logs` 再增：`/admin/diagnose` HTTP 出口字段齐备且 403 守卫；分组经营出口
（default 分组倍率回填 / 占比 / 含失败的错误率）；绝对区间（含现在的区间命中、纯过去的
区间为空且回显 from、非法 from 在检索与统计条两端都 400）；死信处置（列表摘要字段 /
重投后 payload 回到 outbox 且行消失 / 丢弃置 status=2 留痕 / 深度只数未处理 / 缺省列表不含
已丢弃而 all=true 含 / 已丢弃不可再重投 / 读写两级 RBAC）。Playwright 第 9 例增运维页
死信签可见且批量按钮未选时禁用。`console_portal` 增：
`balance_expires_at` 未设为 null、设置后以 RFC3339 透出。

**全量回归**：`cargo test --workspace` 74 个测试二进制 / 260 用例全绿（此前各轮只跑受影响子集；
本会话改了 `settle_write` 收口、`sched_redis`、CH schema 三张新 MV、门户端点 scope 语义等共享面）。

**Playwright 冒烟随本轮从 6 例扩到 10 例**（第 10 例：站点公告发布后登录页即见 / 关闭记忆 /
finally 里无论成败都下架并删 key——不把 e2e 公告留在共享环境。该用例第一次红是因为 8081 上
挂着一个旧二进制的 `okapi all`，`reuseExistingServer` 复用了它，`/api/notice` 落进 SPA 兜底
返回 index.html；e2e 依赖的服务必须是当前构建）（`frontend/e2e/smoke.spec.ts`，打真实 console，
两轮连跑 9/9）：门户总览六卡 + 三页签零请求切换 + 范围切换、门户日志页过滤卡/空态/
导出按钮空表禁用、账户流水两页签空态、充值页流水入口跳转；**管理端首次纳入 e2e**——
凭 `scripts/dev-reset.sh` 灌注的确定性演示超管（`root@okapi.local`）邮箱登录兑 key，
库里没有则 `test.skip` 而非假红；覆盖总览实时条与四枚健康芯片、日志页统计条/过滤/
`?errors_only=true` 深链落地开关为开、统计页七页签逐一激活、收入签资金流入行、
用户抽屉落地签为"用量"且含最近余额变动。跑出的两处教训：① 顶部栏"当前页标题"与
页内 h1 同名，`getByRole('heading')` 必须限定 `main`；② 开发库上千测试用户，
断言某个用户存在必须走页面自己的搜索而非默认首页。此前那条 `heading "余额"` 断言
已随门户 KPI 卡改为与管理端一致的 span 标签而更新。

### 11.13 用量分析立方体与洞察三页（2026-09-02，new-api 新前端 dashboard / rankings / flow + Sub2API DashboardStats 字段级复核）

**调研底座**（本轮直读源码，不凭印象）：
- new-api `web/src/features/`（前端已重写为 features 结构）：`dashboard` 分 overview（summary cards 含
  **Runway = 余额 ÷ 近 24h 消费**与 healthy / low balance / depleted 三态、performance-health、uptime、
  announcements / FAQ / API-info）、models（consumption distribution + trend / proportion / top）、
  users（Top Users 排名与趋势）、**flow**（user → node → token → group → model → channel 桑基，
  metric 可切 quota / tokens / requests，每列 Top N + overflow 折叠、敏感标签可打码）；`rankings` 页
  （模型榜：rank / previous_rank / share / growth_pct、vendor share 100% 堆叠、top movers & droppers）；
  `performance-metrics`（per model × group 的 ttft / latency / success_rate / tps 序列）；
  `usage-logs` 的 timing cell（首字 / 总时长按阈值着色、stream TPS、stream_status 软错误计数）。
- Sub2API `backend/internal/pkg/usagestats/usage_log_types.go`：`DashboardStats`（用户 total /
  today_new / active / hourly_active；key total / active；账号四态计数；token 四轴 today / total；
  cost / actual_cost / account_cost 三口径；rpm / tpm 近 5 分钟）、`TrendParams`（user / api_key /
  model / account / group / request_type / stream / billing_type **全维可组合过滤**）、`UserBreakdown`
  （某模型 / 分组 / 端点下"谁在用"，可按 8 列排序）、users / keys 列表的 batch usage（today / total
  行内显示）、`EndpointStat`（inbound / upstream / path 三种端点口径）。
- 老 ok-api `features/dashboard/types/dashboard.types.ts`：Overview 的 total_users / total_api_keys /
  channels total-active-healthy / today rpm·tpm·success_rate·cache_hit_rate、ErrorTrendPoint、
  LatencyPercentile、CacheStats（tokens_saved / cost_saved）、RevenueSummary、ChannelHealthGrid。
- issue：new-api #7150（**数据看板支持日志页的高级筛选**——open）、#7134（客户端取消的流被计为
  模型失败污染成功率——**我方无此缺陷**：`settle_stream` 对 client_gone 按已产出正常结算、不计错）、
  #7146（渠道加供应商网站跳转）、#7111（兑换码一键复制——我方生成抽屉已有"复制全部"；列表只存
  hash 无明文，不可复制属正确的安全设计，不改）、#5713（列表显示姓名而非用户名——我方 username
  即展示名）；Sub2API #6517（"这个 ×2 是什么意思"——倍率心智的解释成本，公开价格页已有 $/1M
  换算列承担）、#1686（自定义时间窗限额——backlog）。

**结论：差距在"维度组合"而不在"字段"。** 数据列早是超集（docs §3.5），单维 MV 也各答一个
固定问题；但 new-api 的 quota_data 八维表与 Sub2API 的 raw 表索引查询能回答**带任意过滤的任意
维度拆分**——"这条渠道的流量谁在打""这个用户走了哪些渠道""gpt-4o 的钱流向哪几家上游"——
我们此前一个都答不了（要么扫 raw，要么没有出口）。故本轮核心是一张分析立方体 + 三个端点 + 一页：

| 缺口 | 对照来源 | 落点 |
| --- | --- | --- |
| **任意维度过滤的趋势 / 拆分 / 流向** | new-api #7150 + Flow / Sub2API TrendParams + UserBreakdown | 新 MV **mv_cube_hour**（hour × user × key × group × model × channel；token 四轴 / amount / discount / upstream_cost / errors / latency_sum / ttft_sum·samples，database.md §3.2）+ `console/analytics.rs`：`GET /admin/stats/trend`（时间桶，≤2 天按小时；`total` / `previous` 同长两窗；`stack=model\|channel\|group\|user\|api_key` 按第二维堆叠、Top N 折 `__other`）、`GET /admin/stats/breakdown?by=`（六维含 **provider**——provider 是 channel_id 的函数，渠道行按 PG 折叠而不进立方体键；每行 share / request_share / **delta_bp 环比 / previous_rank 上期名次**——new-api rankings 的三个字段）、`GET /admin/stats/flow`（五阶段桑基：一条 GROUP BY 五维取前 5000 组合，每阶段 Top N 折 other，`coverage_bp` 诚实标注覆盖比例）。字符串过滤走 CH 服务端绑定参数，`scope` 回填实体名字供过滤芯片显示 |
| **洞察拆三页**（旧统计页七签挤一页，三种读者都要在里面找自己那一签） | 人体工程学：产品 / 运维 / 财务三种视角 | `/admin/stats` **用量分析**（过滤条 → KPI 环比六卡 → 趋势 / 拆分 / 流向三视图；**全部状态进 URL**，拆分表每行"聚焦"= 把这行变成过滤条件，页面随即回答下一层问题，浏览器后退即上一层；已被过滤的维度在拆分分段里置灰、`effectiveBy` 自动换下一层）；`/admin/quality` **服务质量**（渠道健康 / 模型时延 / 错误分布 / 客户端）；`/admin/revenue` **经营报表**（收入与让利含资金流入与按分组 / 消耗排行）。旧 OverviewCard / ModelSpendCard / StatsPage 退役（model-trend 端点保留） |
| **站点规模**（最小部署无 CH 时落地页除实时条空空如也） | Sub2API DashboardStats 实体计数区 / 老 ok-api Overview | `GET /admin/stats/inventory`（纯 PG：用户 total / active / 今日与 7 日新增；key total / active / 7 日用过；渠道 **healthy = 启用且至少一把 key 可用** / no_key / auto_disabled / disabled；渠道 key 六态；模型 total / priced / served；分组数）+ 落地页站点规模条（四项可点进管理页；无可用 key 转黄、有自动停用转红、有未定价转黄） |
| **列表行内用量** | Sub2API users / keys 列表 batch usage | `GET /admin/stats/entity-usage?kind=user\|api_key&ids=`（≤100 id，mv_user_day / mv_apikey_day 前缀点查，今日与窗口分组 Rust 侧合并——不依赖 `sumMergeIf` 组合子）+ 用户 / 密钥列表"近期用量"列（今日 / 7 天 / 最近活跃日，点击进用量分析已过滤；无 billing.read 不发请求也不渲染列） |
| **单渠道健康时间线**（列表"近 24h 25%"只答有多糟，答不了从几点开始糟、现在还糟吗） | Sub2API AccountStatsModal / 老 ok-api ChannelHealthGrid | `GET /admin/stats/channels/{id}/timeline?hours=`（mv_channel_5min 逐桶）+ 渠道页 24h 徽章点开抽屉：6h / 24h / 7d，上图成功 / 失败堆叠柱、下图 TTFT p50 / p95；底部日志与用量分析两个深链。原 24h 徽章直跳日志改为进抽屉——"看到 25%"后的第一问是"何时开始"，第二问才是"哪些请求" |
| **Runway**（"余额 $12"无法判断够不够） | new-api summary cards | `/api/me/stats/breakdown` 增 `wallet_window_spend_micro`（**恒按钱包聚合、不随 scope 变**——合作商员工在 key 视角下若按自己那把 key 估，会把公司钱包寿命高估数倍）；门户余额卡副行按"钱什么时候没"取到期清零日与按日均烧完两者更近者，14 天内黄 / 3 天内红，余额 ≤0 直说"已用完" |
| 供应商控制台直达 | new-api #7146 | 渠道页 provider 徽章旁外链：openai / anthropic / gemini 给用量页，兼容与透传取 api_base 站点根，解析不出不显示 |

**设计取舍**：
- 立方体**不放 quantilesState**——每行一个 sketch 在这种基数下代价过高，时延只留和（avg = sum / n），
  分位仍走 mv_model_hour / mv_channel_5min；主键以 hour 开头让时间窗裁剪先生效；行数 ∝ 每小时出现过
  的五元组合数，上界请求数、实际压缩极大。
- **环比窗口 = 同长度的上一段**而非"昨日"：过滤到某个用户或渠道后"今日 vs 昨日"没有意义，"比上个
  7 天涨了 40%"才有；7 对 7、30 对 30 也避开周末效应。比率类给百分点差（pp），计数类给百分比，上期为
  0 不给数（"∞%"没有信息量），拆分表显示"新"。
- **MV 只向前聚合**：升级到本版后须按 database.md §3.2 回填 mv_cube_hour，否则用量分析页的数字会
  小于总览页（两者数据源不同）——开发库已回填并核对 7 天计数一致（6828 = 6828）。
- 前端**零填充空桶**（趋势 / 堆叠 / 时间线）：后端只回有数据的桶，7 天里一天有流量时图上是一个孤点，
  读起来像坏了；7 天时间线把 5 分钟桶并成小时（2016 根柱会细成发丝），并桶时分位取**最大值**——
  时间线要答"最糟到什么程度"，均值会把一次尖峰抹平。
- 拆分表行金额保留四位（单个密钥一周可能只花 $0.0034，两位显示成 $0.00 像免费），KPI 卡万元以上
  转紧凑记法（$71.5K，六列布局下 "$71,535.31" 会被截断）。
- 流向图标签统一放节点右侧并留 190px 右边距（相邻两列左 / 右标签在同一空隙对撞是第一版截图实锤）；
  链接按来源列着色；太矮的节点不写字（悬停 title 仍可见）；节点点击 = 聚焦过滤。

**不吸收**：new-api uptime 面板（Uptime Kuma 外部依赖）、FAQ / API-info 面板（营销位，公开页承担）、
rankings 的"品类"轴（programming / roleplay… 是 OpenRouter 式市场叙事，与站长经营无关）、flow 的
node 维度（处理节点无经营含义，健康走 /admin/diagnose）；Sub2API `EndpointStat`（端点维度需给 raw
加列，模型名基本蕴含端点，待真实诉求再加）、`by_platform`（订阅平台概念，§1.4 已排除）；
老 ok-api CacheStats 独立端点（cache_hit_bp 已进 KPI 与拆分表）。

**验收**：`console_analytics.rs` 七用例——403 守卫 ×6 端点 / 趋势按 user_id 过滤命中并回填 scope
名字、小时与日桶、叠加 model 过滤、`stack=model` 序列按金额降序且逐桶求和守恒、`limit=1` 折进
`__other`、`stack=channel` 回填渠道名 / 六维拆分（模型 share 7500·2500 bp 与名次、渠道回填名与
provider、provider 折叠 channels=1、api_key 回填名字与属主用户名、group 回填倍率、非法维度 400）/
流向四跳链接守恒、覆盖率 10000bp、`limit=1` 次要模型折 other 且 label 为 null、非法 metric 400 /
站点规模无 CH 可用且把渠道 key 全置冷却后 healthy −1、no_key ≥1 / entity-usage 按用户与按 key
批量、不存在的 id 不出现、空 ids 200 空对象、非法 kind 400 / 时间线汇总与播种一致、hours 超界
clamp 到 168。`console_portal` 增：`wallet_window_spend_micro` 在员工 A / B 的 key 视角与 user 视角
三处一致。e2e 冒烟第 8 例改为洞察三页（三视图切换且 view 进 URL / `by=channel` 分段 pressed /
过滤深链落地出芯片且"模型"维度置灰 / 服务质量四签、经营两签 / 落地页站点规模条），10/10 绿；
`screenshots.spec` 增 8 张（趋势 / 堆叠 / 拆分 / 流向 / 下钻 / 服务质量 / 经营 / 渠道时间线）。
全工作区 `clippy -D warnings`、四道守卫、`sqlx prepare` 重生成均干净。

**并行会话说明**：本轮与另一会话（UI 基座重做：Stat / Segmented / Toast / Tooltip / Skeleton 等）在
同一工作区同时进行；本轮新页面已建在其新基座上（KPI 用 `Stat`、分段用 `Segmented`），期间
`ChannelsPage.tsx` 被对方整文件重写一次、本轮两处改动重新套用。两个会话同时改同一棵工作树是有
风险的操作：任一方用整文件覆盖写都会静默吞掉对方的改动，建议后续串行或分目录。

### 11.13.1 分析查询的规划成本与精简源（2026-09-30，首页"数据量很小却很慢"）

**现象**：首页一次加载打出 ~14 条 CH 查询，其中 4 条各要 4–5s（最慢 11s），而它们只读 ~7k 行 / ~400KB。

**定位**（`system.query_log` + 采样 profiler，全部在开发库复现）：
- 墙钟 ≈ CPU 微秒、`cores_busy`≈1.0（14 核里只有 1 核在干活），IO ≈ 1ms，`FunctionExecute` 仅 ~7k 次；
  0 行的"上期窗口"同样要 ~1s——**耗时与数据量无关，是单线程的分析/规划**。`EXPLAIN PLAN`（不执行）
  单独就要 4.5–4.9s。耗时随子查询数增长（24 个≈0.26s，81≈0.7–3s，302≈6–9s）。
- 完整源（`analysis_source::source_with_coverage`）拼出 ~100KB、~300 个子查询、71 个指标的 SQL。
  `allow_experimental_analyzer=0` 跑不了这条 SQL；`query_plan_*` / `optimize_*` 各开关都无效（5–6s 噪声内）。
- profiler：**89.5% 的样本在 `IQueryTreeNode::getTreeHash`**，由 `resolveFunction` / `resolveExpressionNode` 调用。
  24.8 分析器每解析一个引用了子查询列的表达式，都对该列的来源 `QueryNode` 重算树哈希（`ColumnNode` 的
  哈希带着整棵来源子树）：代价 = 表达式个数 × 子查询树大小。对照：把 `d` / `l` 换成同列空壳，分支 2
  从 3.85s 掉到 0.10s；每个 `if(...)` 剩余列约 30–55ms。CTE 与内联子查询一样会触发，换内联无改善。
  生产 compose / CI 固定 `clickhouse-server:24.8-alpine`，该行为就是线上会遇到的。

> **2026-10-17 去掉旧立方体剩余支**：完整源 / 精简源都只读 `mv_analysis_hour`。它与 `mv_cube_hour` 都由
> `request_log_raw` 无条件写入、都不过期（线上核对 101 个键余量为 0），剩余只可能是明细上线前的历史，开发阶段
> 不兼容旧库。剩余支要把 `d` 再汇总一遍并 join 一整套测量子源：同一条 97KB 的日历趋势本地规划 0.48s→0.11s，
> 线上 2–3.6s 量级随之下降。顺带验证过 ClickHouse 25.8 LTS：同一条 SQL 反而更慢（0.75s），不升级。

**两处修复**：
1. **精简源**（`console/core_source.rs`）：只投影 9 个核心列（requests / prompt / cached / completion /
   reasoning / amount / discount / upstream_cost / errors），SQL ~3KB、冷查询 ~100ms。这 9 列在完整源里
   都是直接取自 MV 的 `*Merge`、不经任何测量子源 join，故与完整源逐值相同（`console_analytics::
   core_fields_match_the_full_source` 对 6 个维度 × 排序指标、趋势总计与逐桶逐值核对，并做过变异检查）。接口参数：`fields=core`（精简响应，不含任何测量口径）、
   `compare=false`（不查上一窗口，上期名次 / 环比 / 上期金额为 null——未知，不是 0）。**`fields=core` 隐含
   `compare=false`**，并且 `prepare()` 只读"有没有历史字符口径"这一条探测，不跑完整源才需要的 16 分支覆盖探测
   （有历史字符口径时才补读完整覆盖，因为要回退完整源）。完整趋势 / 排行响应带 `fields: "all"`。
   `breakdown` 的"全量分母"与"上期排行"只读 3 列，
   能走精简源时恒走（所有调用方受益）。**自动回退完整源**：带明细过滤（stream / endpoint / node …）、
   `model_source≠billed`、拆分维度不在主键内、存在历史字符口径（`historical_units`，`prompt_tokens` 需校正）。
2. **完整源的结构层改用 `view(...)` 表函数**（`analysis_source::as_view`）：`d` / `l` / `c` 与它们 join 的
   测量子源不再用 CTE，而以 `view(SELECT …)` 引用——外层分析里它只是一张带 schema 的表，哈希很小。
   开发库实测：规划 5.3s → 1.6s，执行 5.3–5.7s → 1.75–1.87s，282 个聚合列 × 64 个分组逐字节一致；
   隔离栈上 `console_analytics` 全量 85s → 34s、`console_stats` 180s → 70s。

**首页**：趋势图与两个排行走精简查询（~100ms）；"费用与调用质量""Token 构成"仍需完整趋势（`compare=false`），
冷查询约 1.6–2.3s。图表与质量面板因此分两个趋势请求：`fields=core` 一个、完整一个，互不等待。

**还剩**：各测量子源内部（`e / a / r / missing` 这些 CTE 再 `LEFT JOIN … USING`，见 `token_details` /
`usage_sources` / `performance_source` / `output_rate` / `cache_usage` / `input_units`）是同一种结构，
内部查询会被分析两次（取 schema + 生成计划），嵌套越深倍数越大，所以这些子源**内部**未同样处理；
注意这不意味着 `view()` 嵌套是净亏损：给测量子源的 join 也套 `view()` 实测仍更快（规划 2.45s → 1.61s）。
规划里仍有 ~60% 在 `getTreeHash`。
**SQL 体积**：`view()` 让 `d` 在 UNION 第一支与 `c` 里各出现一次，SQL 比 CTE 版本大 35–50%（旧库 Recover +
`historical_units` 约 140KB → 210KB，外层聚合再加约 10KB）。ClickHouse 默认 `max_query_size` 是 256KiB，
故 `ch::QUERY_GUARD` 显式设 `max_query_size=1048576`；往 `d` / `l` 里再加测量子源前先看这个余量。
**诊断办法**：`system.query_log` 看墙钟≈CPU 与 `ProfileEvents['SelectQueriesWithSubqueries']`；
`EXPLAIN PLAN` 计时；`SET query_profiler_cpu_time_period_ns` 后按 `trace_log` 统计 `getTreeHash` 占比。
注意 `query_log` 会把 >100k 字符的 SQL 截断，回放需手动补上末尾 WHERE / GROUP BY。
**往后加指标**：往 `METRICS` / 测量子源加列都会放大这个成本；只要核心指标的新接口应走精简源。

### 11.14 渠道池 / 渠道 / 分组关系模型复核与修正（2026-09-02）

**起因**：对照 new-api 现行分组体系（`service/group.go`：用户分组 × 令牌分组的二维倍率
`GetGroupGroupRatio`、`UserUsableGroups` 自选、令牌 `auto` 按序试分组）、Sub2API
（`account_groups.priority` 成员级优先级、api_key → group 自选）、LiteLLM（access 与
routing 分离）与本项目现状逐项复核。**两轴拆分（分组=付多少钱，池=打哪些上游怎么选）
方向正确，保留**；但实现层有一处语义不对称、一处 UI 文案与后端相反、三处能力缺口。

**发现（按严重度）**

| # | 问题 | 证据 |
| --- | --- | --- |
| P1 | 可见性三态不对称：有池只看池内、无池只看未入池 → **vip 组用户看不到任何公共渠道**，比 default 能用的还少，除非把每条公共渠道都复制进 vip 池 | `candidates_for_model` 两分支；`console_visibility` 从未测"vip 用户打未入池渠道"这一格（实为 503） |
| P1 | UI 三处文案描述的是被废弃的第一版语义："不入任何池 = 对所有人可见""不选 = 不限（全部渠道）" | `poolMembershipHint` / `poolUnlimited` / `groupPoolHint`；照 UI 配置会得到相反结果 |
| P1 | 新建渠道表单无入池项（后端接受 `pools`），全站分组都配了池的站点每条新渠道先对所有人不可见 | `ChannelDrawer` 仅编辑态渲染 `PoolMembership` |
| P2 | 分组只能指一个池，多分组用户只取最高优先级——没有 new-api `auto` 的"这组没有该模型就试下一组"；vip 池全冷却也不会退到 default 池 | 触发的是模型级降级（换模型）而非池级（同模型换池） |
| P3 | `pool_channels` 无成员级 priority / weight：同一渠道在 stable 池主力、fast 池备胎表达不了 | Sub2API `account_groups.priority` 有 |
| P4 | 用户不能自选档位：`user_groups` 与 `group_override` 均仅管理面 | new-api `UserUsableGroups` + 令牌分组 / Sub2API 自选组是 B2C 中转标配 |
| P5 | `okapi migrate new-api` 不读 `users.group` / `channels.group` / `tokens.group`，分组结构迁移即丢；`strict_group_isolation` 是泛型 settings 键无 UI | — |

**修正（迁移 `0002_pool_uniform.sql`，发布前压平回 0001）**

| 编号 | 改动 | 落点 |
| --- | --- | --- |
| R1 | **唯一规则：渠道只服务它所在的池。** 内置 `default` 池（不可删）；`price_groups.pool_code NOT NULL DEFAULT 'default'`；`provision::create_channel` 与 `POST /admin/channels`（不传 `pools`）缺省入 default 池，显式 `pools: []` = 孤儿（对谁都不可达，响应带 `orphan: true`）；退役 `strict_group_isolation`。迁移把未入池渠道并入 default 池、无池分组指向 default 池——老部署可见性不变 | `channels.rs::candidates_for_model` / `custom_pass_channel`（`JOIN pool_channels ... = ANY(chain)`）、`auth.rs`（`COALESCE(override, group.pool, 'default')`）、`portal::public_pricing`、`manage::diagnose_route`（`orphan_channel` / `not_in_pool` / `via_fallback`）、inventory `channels.orphan`、渠道列表"未入池"红徽章、站点规模条 |
| R2 | **池级降级**（【2026-12-12 已由分组的有序池列表取代，见 §11.85】） `channel_pools.fallback_pool_code`（单跳，CHECK 禁自引用；被引用的池不可删）。`AuthedKey.pool_fallback` + `pool_chain()`；候选按 `(池序, 有效优先级 DESC, key id)` 返回并按 key 去重（同渠道两池共存只按靠前的池算）；调度分层键改为 `(pool_rank, priority)`——降级池里 priority 100 的渠道也排在主池 priority 0 之后，`least_latency` 同样不能把降级池提前；候选缓存键含整条池链；**计费仍按请求者分组倍率**（测试钉死：经降级池服务的请求仍按 vip 0.5 计 120） | `scheduler.rs` / `chat.rs` / 六个计费端点 / `PoolDrawer` 降级选择 / 池列表降级列 |
| R3 | **成员级覆盖** `pool_channels.priority_override / weight_override`（NULL 继承）。`POST /admin/channels/{id}/pools` 接受 `"vip"` 或 `{"pool_code","priority_override","weight_override"}` 两种形态（老脚本不用改）；不存在的池 404 带 param 而非 FK 500 | `PoolMembershipEditor`：勾选即入池、勾上后可填覆盖、一个不勾就地红字"孤儿" |
| R4 | **用户自选档位** `price_groups.self_select`。`GET /api/me/groups` = 已分配 ∪ self_select ∪ 默认组（管理员分配了分组时不含默认组、只列已发布的组，见 §11.47）；`POST /auth/keys` / `PATCH /api/me/keys/{id}` 接受 `group_code`（null = 跟随用户分组），不在可选集合 → 403 `group_not_selectable`（不是 404：组存在，只是他没资格选）；写后按 key 精确失效鉴权缓存 | 门户建 key / 改 key 的"档位"下拉（只有一个可选时不显示）、行内"档位：vip"、分组页"可自选"徽章与开关 |
| R5 | **三跳一处看全**：`GET /admin/pools/{code}` 返回成员（含覆盖、可用 key 数）/ 可服务模型并集 / 引用分组；分组抽屉选池即显示 `PoolReach` 摘要；新建渠道表单加入池编辑器（default 预选）；三处错误文案改写；`okapi migrate new-api` 读 `channels.group` CSV 建同名池与同名价格分组（倍率 1 占位）、`users.group` → user_groups、`tokens.group` → group_override（`auto` 跟随用户分组） | `listing::pool_detail`、`migrate.rs::ensure_group_and_pool` |

**取舍**：
- 降级只做单跳、不递归：与 `models.fallback_models` 同一纪律，链再长就成了"谁都能打到谁"，
  池的隔离意义消失；两级（专属 → 公共）已覆盖实际诉求。
- 【2026-12-12 推翻，见 §11.85】分组仍只指一个主池而非有序池列表：`fallback_pool_code` 挂在池上而非分组上，是因为"vip 池
  打不通退 default"是池的性质（对所有走 vip 池的分组与 pool_override 令牌同样成立），
  挂分组上要每个分组各配一遍。
- 不做 new-api 的二维倍率矩阵（用户组 × 令牌组）：Okapi 的价只有一个轴（分组倍率）+ 规则引擎，
  "同池不同价"用两个分组指同一池表达即可，矩阵是另一套心智。
- 成员覆盖只到渠道粒度（作用于该渠道全部 key）：key 级权重仍在 `channel_keys.weight`，池 × key
  的二维覆盖没有真实诉求。

**验收**：`channel_pools.rs` 重写为五用例（default 池缺省可见 / 专属池隔离 / 孤儿不可达 /
pool_override 优先 / 池链主池在前且 pool_rank 正确、单跳不递归 / 成员覆盖 p1 里 a(50)>b(10)、
p2 里 b(10)>a(0) 且候选带有效优先级与权重 / 删池：被分组、被降级引用均 409、default 恒 409、
缺省 pool_code 落 default）；`console_visibility` 矩阵补齐此前缺失的一格并覆盖降级计费口径、
孤儿、成员覆盖写入、404 param、自引用 400、删 default 409；`console_diagnose` 改
`not_in_pool` / `orphan_channel` / `via_fallback` / `pool_chain`；`console_portal_pages` 价格页按
池链（配降级后 vip 出现在 default 池模型上）+ `self_select` 透出；`console_auth_web` 增自选档位
端到端（403 码 / 生效分组 / 可选清单 source / PATCH 改回 null）；`migrate_newapi` 增分组映射
五断言；`schema_shape` 增 default 池、NOT NULL、自引用 CHECK；`console_analytics` 增 orphan
计数；调度单测增"降级池整体靠后"。`cargo test --workspace` 273/273，clippy `-D warnings` 干净，
e2e 冒烟 10/10。顺带把 `console_logs::realtime_kpi_counts_settlements` 从"整窗差值"改为"按写入秒
断言"——共享开发 Redis 上其它流量在 60s 窗里滚进滚出会抵消差值（实测 before=27 after=27），
与本轮改动无关但会红。

### 11.15 审计读取面与登录审计（2026-09-02）

**缺口**：`audit_logs` 自 M2 起记录每个管理写操作与 MCP 写工具（actor / action / target / detail），
但**没有任何读取端点与页面**——多管理员 + 自定义角色（§6.2）的站点里"谁改了价、谁封了这个
用户、谁在试我的密码"无处可查，写审计等于没写。Sub2API 有 AuditLogView，new-api 把管理动作
记进日志页 type=3。另：docs §3.5 写着"login = audit action `user.login`"，`auth_web::login`
从未落过审计。

**落点**（`console/audit.rs`）：
- `GET /admin/audit`：倒序 + 游标翻页（`before`，审计表只增，翻页期间新写入不重叠）；四维过滤
  `actor`（原文精确）/ `action`（**前缀**：`user.` 拿整类）/ `target`（精确）/ 时间窗（`hours`
  缺省 7 天上限 90 天，或 `from`/`to`）。全部走 PG 绑定参数。操作者回填标签：`admin:42` →
  用户名、`mcp:3` → 属主 / key 名、`user:7` → 用户名；原文保留——审计要能精确复现，标签只给人看。
- `GET /admin/audit/actions`：近 90 天出现过的动作名（过滤下拉数据源；动作名散落各处理函数，
  从数据反推比维护常量表更不会漂移）。
- 新权限点 **`audit.read`**：独立于 `settings.read`——合规 / 只读运营角色需要看审计却不该顺带
  拿到系统设置；角色编辑器按域自动列出。
- **登录审计**：`user.login` / `user.login_failed`，detail 带 ip（CDN 头回退 socket）/ ua /
  失败原因（`invalid_credentials` / `totp_required` / `totp_invalid`…，对客户端仍是同一个 401）。
  失败时按邮箱反查用户归到 `user:{id}` 名下——真实用户要能看到"有人在试我的密码"；邮箱不存在
  记 `anon`。审计写失败只打日志，不反过来拖垮登录。
- `GET /api/me/logins`：我最近 20 次登录尝试（成功 / 失败、IP、UA、原因）。这是 new-api
  "登录会话"卡的对应物之一——不做会话枚举，先回答共享设备与撞库场景下最先要问的那个问题。

**前端**：`/admin/audit`（系统分组，`audit.read`）——过滤走草稿 / 提交两态、已提交态 = URL
（`?action=user.&target=42` 可从用户抽屉深链）；表格"时间 / 操作者（标签 + 原文小字）/ 动作
（按动词后缀着色：delete·discard·ban 红，failed·disable·refund 黄）/ 对象 / 详情摘要 / IP"；
detail 缺省只露前两个键、点行展开为**键值行**而非整块 JSON（用户前面点名过"json 看不懂"）；
游标"加载更多"。门户安全页新增"最近登录"卡，紧挨两步验证——看到不是自己的记录，动作就在
左边那张卡里。

**验收**：`console_audit.rs` 三用例——`audit.read` 守卫 ×2 且 `/api/me/logins` 人人可用 /
管理写操作可查（操作者标签、detail 原样、动作前缀 + 对象过滤、按操作者过滤、`limit=1` 两页
游标严格倒序、动作清单含本轮动作、不存在的 actor 返回空）/ 登录审计（错密码归真实用户、
不存在邮箱记 anon、成功带 ip·ua、用户自视两条含原因）。冒烟 e2e 增审计页深链落地 + 点行
展开 ip 键、安全页最近登录卡；`screenshots.spec` 增两张。`permissions::ALL` 单测自动核对
新权限点已登记。

**【2026-10-20】审计兜底**（对照 new-api `middleware/audit.go`）：此前管理写操作的审计全靠每个处理器显式调
`admin::audit`（71 处），新接口漏写就没有留痕。`console::audit_fallback` 作为 `route_layer` 套在 API 路由上：
`/admin/` 下的 POST / PUT / PATCH / DELETE 由权限守卫（`guard` / `guard_scoped`）记下操作者与所查权限点，
`admin::audit` 与定价同步的事务内审计记下「已写过」；请求成功、守卫查的不是只读权限（`*.read`）、处理器又没写过
审计时，补一行动作 `api.<方法>`、对象为路由模板、detail 带实际路径与状态码。已有显式审计的接口不重复，失败的
请求不补。验收：`console_audit` 的 `unaudited_admin_writes_get_one_generic_row`。

### 11.16 注册策略与邀请赠送（2026-09-02）

**调研**：new-api 的注册相关开关散在"系统设置"一页里（`RegisterEnabled` / `EmailVerificationEnabled` /
`EmailDomainRestrictionEnabled` + 白名单 / `QuotaForNewUser` / `QuotaForInviter` / `QuotaForInvitee`），
issue 里反复出现的三类痛点：① 关了注册但登录页仍显示注册入口（#2xxx 系列"点了没反应"）；② 邮箱
域名白名单只能"允许"不能"拒绝"（临时邮箱刷号要维护一份永远追不上的白名单）；③ 邀请奖励只在
"充值返利"里有，注册即送要靠手工调额。Sub2API 走邀请码 + 管理员审批，老 ok-api 只有开关。

**定案**：一个 JSON 设置键 `registration_policy`（`settings` 表，60s 进程缓存），六个字段：

- `mode`：`open` / `invite_only` / `closed`。`closed` 时登录页**不渲染注册页签**并给出说明（读公开端点
  `GET /api/registration`，不需要登录）；`invite_only` 把邀请码变成必填，缺码 403 `invite_required`。
- `email_domain_mode` + `email_domains`：`any` / `allowlist` / `blocklist`，支持 `*.edu.cn` 通配后缀。
  **allowlist 才把清单透给注册者**（"仅接受以下域名"）；blocklist 不透——那是给刷号者的对照表。
- `new_user_credit_micro` / `invitee_credit_micro` / `inviter_credit_micro`：注册成功后由
  `system:register` 入账，`billing_events` 标 `new_user_gift` / `invite_reward`，资金流入里落"送出"桶，
  与充值分列（否则会高估现金流）。被邀请人赠送叠加在新用户赠送之上；邀请人奖励在被邀请人注册
  成功即到账（充值返利仍是 `aff_percent_bp` 的事，两者不混）。
- 顺序：策略校验 → 邀请人解析 → Turnstile → 建号 → 绑邀请关系 → 入账。前三步失败不消耗任何状态。

**前端**：设置页新增"注册与风控"页签（`RegistrationCard`：分段选择器 + 域名 TagInput + 三个 USD
输入），与"通知""公告"并列而不是塞进 KV 表；登录页按公开策略渲染（隐藏注册 / 邀请码字段 /
允许域名提示 / "注册即送 $x"）。

**验收**：`console_auth_web.rs::registration_policy_gates_signup`（closed 403 / allowlist 通配 /
blocklist / invite_only 缺码 403 / 有效邀请码三方入账金额）+ `registration.rs` 单测（域名匹配、缺省策略）。

### 11.17 key 级 IP 白名单真正执行（2026-09-03）

**发现**：`api_keys.ip_allowlist JSONB` 自 schema 定稿起就在，文档也写着"来源 IP 白名单"，但网关
从未读过它——配了等于没配，属安全缺口而非功能缺失。new-api 的令牌 IP 白名单（`allow_ips`）只作用于
中继请求；Sub2API 无此项；老 ok-api 有字段同样未执行。

**定案**：

- 来源 IP 由 `clients::client_ip` 给出：**先过 §14.2 信任闸**（见 §11.19——初版漏掉这一步，
  白名单一度可被一个 `X-Forwarded-For` 绕过），可信来源才读 CDN 头 / XFF 最右非信任跳，
  否则只认 `stamp_peer_ip` 写入的内部头 `x-okapi-peer-ip`（`into_make_service_with_connect_info`
  取 socket 对端）。中间件**先剥再写**：客户端伪造内部头无效。拿不到 IP 而名单非空 → 拒
  （fail-closed）。
- 匹配：精确地址或 CIDR（v4 / v6，不跨族），`okapi_store::netmatch`。空名单 = 不限。
- **只约束数据面** `/v1/*`（`auth::authenticate_data_plane`）：门户用同一把 key 登录，若白名单也套到
  门户，用户把 key 锁到服务器 IP 后就再也进不了门户查账——这是照搬 new-api 语义时最容易做错的一处。
- 写入面：门户 `PATCH /api/me/keys/{id}` 与建 key、管理面 `PATCH /admin/keys/{id}` 接受 `ip_allowlist`
  （数组 / null 解除）；逐条校验可解析，否则 400 `param=ip_allowlist:<条目>`——一条拼错的名单会把 key
  锁死且毫无提示。去空白去重，空数组存 null。改后 `auth_del` 立即生效。
- 拒绝码 `403 ip_not_allowed`，`param` 回显识别到的来源 IP（用户排查"为什么被拒"的第一手信息）。

**前端**：门户密钥抽屉（新建 / 编辑同一张）加 IP 白名单 TagInput，提示明说"只约束 /v1、不影响登录"；
列表行名字下方"限 N 个来源"小字（悬停看清单）；管理端令牌列表加"限 N 个来源 IP"徽章（与限模型 /
覆盖分组并列——都是"这把 key 为什么打不通"的线索）。

**验收**：`gateway_ip_allowlist.rs` 两用例——CDN 头命中 / 未命中 403 + param / v6 CIDR / XFF 取首个 /
无头回退 socket 对端 / 伪造内部头无效 / 只放行本机对端的 key 靠 connect info 放行 / 无名单不受影响；
门户 PATCH 非法条目 400、合法条目去重落库、改后下一请求即按新名单判定、门户接口本身不受名单限制、
置 null 解除。

### 11.18 上游成本采集与毛利（2026-09-03）

**发现**：`billing_records.upstream_cost_micro` 与 CH `upstream_cost` 列一直存在，`/stats/margin`
也按公式返回毛利，但 chsink 硬编码 0、结算从不写——毛利永远"待采集"。渠道上早有 `relative_cost_milli`
（调度加权除数），却没有任何控制面入口能改它。

**调研**：new-api 完全没有成本概念（只有 quota），issue 里"能不能看到每个渠道赚不赚钱"是长期诉求；
Sub2API 把官方标价当成本、把倍率后的实收当收入，差值即"利润"——这在自己直连官方时成立，走折扣代理 /
自建模型时全错。取两者之长：**成本 = 官方价 × 渠道相对成本系数**，系数缺省 1.0（= Sub2API 口径），
折扣代理填 0.5、自建填 0，站长只需按渠道填一个数。

**定案**：

- 定价引擎 `Quote` 新增 `list_price`（乘分组倍率**之前**的模型标价，含档位倍率）。分组倍率是站内加价 /
  折扣，不进上游成本；`original`（含分组倍率）保持不变。per_call / images / videos 的乘张数同步缩放。
- `SettlementInput` 新增 `list_price` + `upstream_cost: Option<Money>`；**集中在 `settle_write`
  折算**（七个计费端点全部经它收口）：成功计费且选中渠道 → `list_price × cost_milli / 1000`，渠道系数
  经进程缓存（60s，`invalidate_routing_caches` 同步失效）；失败 / 退款为 None（CH 记 0）。退款 outbox
  行带负成本，MV 口径自动一致。
- `channels.upstream_unit_cost.relative_cost_milli` 成为正式配置项：`ChannelPatch.cost_milli`、
  `POST/PATCH /admin/channels` 的 `cost_milli`（0 ～ 100000，越界 400）、列表回显。
- 历史行成本为 0：所有"毛利"展示都以"窗口内有成本数据"为出现条件，避免把历史算成 100% 毛利。

**前端**：渠道抽屉"调度"页签加"相对成本 ×"输入（倍数字面，整数千分比落库，计费链路不碰浮点）；
收入页合计徽章加"上游成本"与"毛利 · 毛利率"（负毛利红），柱图加成本柱；分析拆解表加"毛利"列
（按渠道 / 分组拆解时最该回答的问题：折扣组打在贵渠道上是不是在亏）；KPI 消费卡副行优先显示毛利；
管理日志详情账单块加成本与单笔毛利。

**验收**：`gateway_upstream_cost.rs`——vip ×2 分组 + 系数 0.5 渠道：实收 = 2 × 官方价、成本 = 官方价 / 2
（分组倍率不进成本）、outbox 载荷带成本、管理面改系数为 0 后下一笔成本为 0 且列表回显、负系数 400。

### 11.19 转发头信任闸：IP 白名单曾可被一个请求头绕过（2026-09-04）

**发现**：§11.17 把 key 级 IP 白名单接到了 `detect_client_ip` 上，而后者**无条件**信任
`X-Forwarded-For` / `CF-Connecting-IP` 等转发头并取最左值。转发头是调用方可写的：

```
curl -H "Authorization: Bearer <泄露的 key>" -H "X-Forwarded-For: <白名单内 IP>" https://gw/v1/chat/completions
```

直连部署下这直接绕过白名单；**套上项目自带的 `deploy/nginx-sse.conf` 也绕得过**——
`$proxy_add_x_forwarded_for` 是**追加**而非覆盖，客户端塞的值原样留在链首，而我们取的正是
链首。同一条路让日志 `client_ip` 列、登录 / 注册 / TOTP / 兑换码的每 IP 限流一起失真；
白名单尤其致命，因为它是**访问控制**而非统计口径。§14.2 早就写明了正确做法（"edge secret
验证 → XFF 最右非信任跳；不可信来源一律取 socket 对端"），实现却只落了"按序取首个有效值"
那半句，信任闸从未存在。

**定案**（补齐 §14.2 两模式，`gateway::clients::TrustPolicy`）：

- **来源可信才读转发头**。可信 = 对端落在 `OKAPI_TRUSTED_PROXIES`（地址 / CIDR 名单）内，
  或请求带着对得上 `OKAPI_EDGE_KEY` 的 `X-Okapi-Edge-Key`（模式二 #6502，免维护回源段）。
  缺省（**未设置**该变量）= 仅信任环回，同机反代开箱即用；显式设空串 = 谁都不信，
  网关直连公网时的正确配置。**容器 / K8s 里反代与网关不同 IP，必须显式配网段**——
  `deploy/docker-compose.yml` 已给出私网缺省值。
- 不可信来源一律取 socket 对端（`stamp_peer_ip` 中间件写入的内部头，先剥再写）。
  **拿不到对端且无边缘凭证 → 不可信**：不知道你从哪来，不该换来"那就信你自己说的"。
- 可信来源下 XFF 取**最右非信任跳**：反代追加的那一段才是它亲眼看到的对端，更左侧全是
  上一跳转述。整条链都在信任域内时取最左。
- `stamp_peer_ip` 同步挂到 console 路由：登录 / 兑换的每 IP 限流与审计 IP 走同一把闸。
- 反代模板同步硬化：`X-Real-IP` 补设，`CF-Connecting-IP` / `True-Client-IP` /
  `X-Okapi-Peer-IP` 一律清空后由反代重设——nginx 默认原样透传这些头，网关"信任来源"
  只能保证**这台反代**可信，保证不了它转述的内容干净。

**验收**：`clients.rs` 五个单测（不可信来源四类头全部无效 / 无对端不退化为信头 /
最右非信任跳含伪造链首 / 边缘凭证给信任且错凭证不给 / 可信下 CDN 头优先且回落对端）+
`gateway_ip_allowlist.rs` 补伪造链首用例（链首写白名单内地址、真实对端在最右 → 403 且
param 回显真实对端）+ `gateway_compat.rs` client_ip 断言改最右跳。

### 11.20 接真实上游实测计费全链路（2026-09-04）

**做法**：清库重置后接一个真实的聚合型上游（OpenAI 兼容，`provider=openai`，
`cost_milli=500` 半价采购），跑「建模型定价 → 建渠道 → 发布 epoch → 测活 → 发 key 充值 →
流式对话 → 结算记账 → outbox → CH → 管理面/门户」整条链。结果：

- 快乐路径 ✓：249 帧 SSE 正常透传 + `[DONE]`；prompt 14 / completion 249（含 reasoning 197），
  `14 + 249×3 = 761` 有效 token ×`model_ratio 0.05`×基准 $2/1M = **76 micro**，与余额扣减一致；
  上游成本 `76 × 500 / 1000 = 38`，`/admin/stats/margin` 给出毛利率 **5000bp**——§11.18 在真实
  渠道上口径自洽。快照 / ttft / client_type / outbox → CH 全链无缺口，outbox 0 积压。
- 失败路径 ✓：上游 403 → 网关 502 `upstream_status`（带 request_id）、预扣**原额退回**、
  记 `log_type=5 / status=40 / amount=0 / upstream_cost=NULL`（失败不进毛利分母）。

**实测揪出的缺陷（已修）**：`billing_records.client_ip` 建了列却从没写过——`SettlementInput`
带着它、outbox 载荷里也有（所以 CH 侧一直是对的），唯独 PG 的 INSERT 列清单漏了它，
永远 NULL。docs §数据字典写的是「client_ip（PG + CH）」。**未接 ClickHouse 的部署因此完全
查不到来源 IP**，且这列会静默说谎。修：INSERT 补 `$31::text::inet`（按 text 绑定再 cast，
不为一列去开 sqlx 的 ipnetwork feature；值只可能来自已 parse 的 `clients::client_ip`）。

**实测暴露、尚未处置的三项**：

1. **上游 403 会把渠道 key 打成「永久失效」且控制面没有复活入口**。403/401 → `KeyFailure::Invalid`
   → `status=6, cooldown_until=NULL`，冷却恢复 worker 只捞 `status IN (2,3,4)`，
   `PATCH /admin/channels/{id}/keys/{key_id}` 只认 `weight` / `max_concurrency`（传 `status`
   被静默忽略并返回 `ok:true`）——唯一能拉回 `status=1` 的路径是**重置凭证**。
   对聚合型上游这条很扎手：它们用 403 表达「这个模型你的套餐没有」而 key 本身完全有效，
   一次调用一个未开通的模型就会连带把该渠道所有模型打死。至少要区分「凭证无效」与
   「该模型无权」，并补一个显式的 key 重新启用端点 + 前端按钮。
2. **渠道测活只验凭证与连通性，不验模型可用性**：`probe_channel` 打的是 `{base}/models`，
   请求体里的 `model` 字段被忽略。实测里 `gpt-5.2` 测活报 `ok:true / http 200`，真调用却是 403。
3. **`settings.record_ip_log` 开关从未实现**：docs 对齐表把它标了 ✓（对齐 new-api 的用户级
   RecordIpLog），但全仓无任何引用——来源 IP 一律记录，站长关不掉，属隐私合规缺口。

### 11.21 补齐「引擎实现了、控制面配不了」的五个缺口（2026-09-04）

§11.20 用真实上游把计费链路跑了一遍，暴露出的不是算错账，而是**配不出来**与**救不回来**。
逐项处置：

**① 上游 403 不再一律判凭证失效。** 401 = 没通过认证 → 凭证必然有问题；403 = 认证过了但
不被允许，本质是**按资源**的判定。聚合型上游普遍拿 403 表达「这个模型你的套餐没开通」
（实测原文 `access_denied / Deposit required to unlock premium models`），而 key 完全有效。
此前两者一并判 `Invalid`（`status=6`，无冷却、不自愈），于是调一次未开通的模型就把该渠道
**所有**模型打死。现在 403 只在 body 明说凭证问题（`invalid_api_key` / `unauthorized` 等
八个特征串）时才判失效，否则按瞬时失败走冷却重试。

**② 失效 key 有了复活入口。** `PATCH /admin/channels/{id}/keys/{key_id}` 增 `status`
（只收 1/2，其余状态位是状态机自己的），置状态连带清零 `failed_count / cooldown_until /
last_error`。此前该端点只认 `weight` / `max_concurrency`，传 `status` 被**静默忽略还返回
`ok:true`**；冷却恢复 worker 只捞 `status IN (2,3,4)`，`6` 谁也捞不着——唯一救法是重置凭证。
前端：key 行状态非 1 时出「重新启用」按钮，`status=6` 另给一句「不自动恢复」的说明。

**③ 渠道测活可以真验模型。** `probe_channel` 增 `model` 参数：不给 = 原样打 `/models`
（验凭证与连通性），给了 = 按协议发一次 `max_tokens=1` 的最小补全（openai / anthropic /
gemini 三种形状；custom_pass 无通用形状，明确 400）。结果加 `scope` 字段区分两种 ok，
失败带上游原文（截断 300 字）。**前端单条测活改为直接验渠道的第一个模型**——只探 `/models`
会对一个实际 403 的模型报 `ok:true`，把运维引到错误结论上（§11.20 实测复现过）。
MCP `channel_test` 同步支持。

**④ 用户个人计价系数有了写入口。** `POST /admin/users/{id}/multiplier`，权限走
`pricing.write`（它是计价链上与模型倍率、分组倍率并列的乘数，改它等于改这个人的价目表），
取值 [0, 1000]，改完刷鉴权缓存（系数随 `AuthedKey` 缓存，不刷最长一分钟仍按旧价）。
此前 `users.price_multiplier` 全仓**只读**：鉴权读它、`/admin/users` 返回它、前端用户列表
还专门有一列 `×{price_multiplier}` 在展示，却没有任何 UPDATE——那一列永远只能是 ×1。
前端：用户抽屉「余额」页签加系数编辑（与余额同属「这个人的钱」）。

**⑤ 阶梯计价有了写入口。** `UpsertModelReq` 增 `tier_expr`（`"0:2.5,128000:5"` =
from_tokens:USD_per_1M）：非空 → `upsert_model_tiered` 写 `pricing_mode='tiered'`；
空串 → 切回 ratio **并清空阶梯表**（留着它，下次误切 tiered 会拿到一张过期旧表）。
校验用新增的 `TierTable::check_expr` 在**写入这一步**拦下——阶梯表配错只会在编译价簿时炸，
那时改动早已发布，整本价簿一起装载失败。此前引擎（`PricingMode::Tiered`）、价簿加载器、
解析器、schema 用例全都在，唯独没有写入路径：三种计价模式，控制面只配得出 ratio，
per_call 还得绕 new-api 导入。前端：模型抽屉加阶梯表输入 + 当前模式提示。

**⑥ `settings.record_ip_log` 落地。** 收口在 `settle_write`（七个计费端点全经它），关掉后
PG 的 `client_ip` 列与 outbox 载荷（→ CH）同时不落；缺省 true——存量站点一直在记，
缺省关掉会让日志无声地少一列。docs 数据字典早写着「记录与否走 settings.record_ip_log」，
但此前全仓无人读它，站长关不掉，属隐私合规缺口。前端：设置页新增「隐私与留痕」页签。

**验收**：`channel_key_lifecycle.rs` 三用例（模型级 403 不打死 key / 凭证级 403 仍判失效、
复活入口含非法状态位 400、测活两种 scope 且失败带上游原文）+ `console_pricing_write.rs`
三用例（系数非法值 400 / 生效计费 / 进快照 / 404，阶梯表三种非法形态 400 + 命中档位计费 +
切回 ratio 清表，IP 开关关闭后 PG 列与 outbox 载荷同时为空）。

### 11.22 对账修复入口：热余额丢了此前不可自愈（2026-09-04）

**发现**（运维页实景排查）：三方对账页整表标红，几十个用户「账本有钱、线上余额 0」。
根因是热账本被清空过，但真正的问题在后面两层：

1. **Redis 是唯一热账本，且 `reserve.lua` 对缺键按余额 0 处理、不回源 PG**
   （`local bal = tonumber(redis.call('HGET', KEYS[1], 'avail') or '0')`）。
   所以「Redis 活着但数据没了」——没开持久化的实例重启、故障切到空副本、
   maxmemory 把 `bal:{}` 淘汰、或者谁手滑 FLUSHDB——会让全站付费请求静默拒服务
   （429 `insufficient_quota`）。DESIGN §12.2 故障模式表只覆盖了「Redis **挂了** →
   fail-closed 拒绝」，没覆盖更常见的「Redis **活着但空了**」。
2. **不会自愈，且没有任何入口能修**。`reconcile_balances` 只算差异、打 ERROR 日志、
   发 drift 通知，全仓 `BalanceDrift` 仅此三处引用，没有任何写回动作；
   `BalanceLedger` 的写操作只有 `credit`（加）/`drain`（清零），没有「设成某个值」。
   而运维页的提示文案却写着「后台对账任务会按账本自动校准」——**站长照着这句话等，
   会一直等下去**。

**定案**：

- `lua/repair.lua` + `BalanceLedger::repair(user_id, target)`：按账本权威值
  （`billing_events` 求和）重建 `avail`。**在途预扣不动**——它们各自会按结算/退款路径
  终结，抹掉会让那些请求结算时凭空多扣或少扣；故设 `avail = 账本 − Σ在途`，
  保证对账不变式 `avail + 在途 == 账本`。扫描与写入同一脚本内完成，与并发 reserve 原子互斥。
  不夹逼到 0：账本为负说明确实欠着，夹成 0 等于凭空送钱。
- `worker::repair_balance`（单用户）/ `repair_drifted`（批量）：先写 Redis 再写 PG 快照——
  Redis 是唯一决定能否扣费的那份数据，中途失败宁可留一个滞后的展示快照，
  也不要留一个仍在拒服务的热账本。两步都幂等。
- **结算窗口保护**（实测发现）：结算是响应返回后的后台任务，Redis commit 与 PG 事件落库
  之间有个窗口，窗口内 Redis 比账本**低一笔**，一遍对账分不清它和真丢数据。
  照着修等于把正在结算的钱退回去。故 `stable_drift` 采两次样（间隔 1.5s），
  两次数字完全一致才动手；批量路径同理只修「两遍都在漂且数字没变」的用户。
  单用户路径在账目变动时返回 `409 reconcile_unstable`，让管理员隔几秒重试。
- `POST /admin/reconciliation/repair`：`{"user_id":N}` 或 `{"all":true}`，
  权限 `user.balance_adjust`（它确实在改余额，尽管方向是改回账本说的数），
  两者都不给 → 400（批量改余额不该是手滑的默认行为），全程审计。
- 前端：三方对账每行加「按账本校准」、表头加「全部校准」（带二次确认说明后果），
  **并把那句错的提示改成实话**——对账只报不修，且热余额丢了不是显示问题。

**实测**（真实上游 + 真实丢数据）：`DEL bal:{3}` → 请求 **429**、对账扫出
`账本 99995946 / 线上 0` → 点校准 → `redis 0 → 99995946` → 请求 **200**、差额归零。

**验收**：`worker_reconcile_repair.rs` 三用例——按账本重建 + 幂等 + 不存在用户返回 None；
在途预扣保留（`avail = 账本 − 在途`，不变式成立）；端点权限 403 / 无参 400 /
不存在 404 / 单修与批量修生效 / **账目变动中返回 409** / 审计留痕。

**未处置**：`reserve` 侧的兜底（缺键时回源 PG 重建后再判）——那要动热路径 Lua 与并发
重建竞态，单列。当前修复是运维动作，不是自动兜底。

### 11.23 图表可读性与统计完整性复核（2026-09-04）

门户、管理趋势、质量及经营报表使用共享 `TimeChart`：主题色、面积／柱状切换、图例开关、单位、精确数据表和 CSV；按响应窗口补齐日期，比例与缺失性能留空。门户新增自定义日历日期、标价消费、缓存／成功率／耗时趋势及性能摘要；缓存写入补齐 outbox→CH→聚合→门户／个人中心，历史缺失返回 null。窄卡片为金额保留整行，单日数据保留可见标记。

此次同时复核 new-api 与 Sub2API 上游类型；**尚未全量对齐**的模型来源、端点、调用／计费类型、节点路径等维度及验收条件见 [图表对照清单](docs/chart-parity.md)。年度热力图从左下角头像进入，保留账户隔离、逐日详情与键盘操作。

### 11.23 多副本（pod 横向扩展）的三处进程内假设（2026-09-04）

**背景**：架构本身支持横向扩展——决定正确性的状态全在 Redis 且是原子 Lua（余额预扣、
rpm/tpm/rpd/并发四类准入、渠道并发槽、三层粘性、鉴权缓存、web session、Realtime WS 连接
租约、渠道时延 EWMA、月度用量/消费、团队分账），§12.1 的 `{user}` hash-tag 单槽保证也让
Redis 自身能扩到 Cluster。k8s manifest 已配 gateway HPA 2→10、console 2、worker 1。

worker 多副本也核过一遍是安全的：relay/chsink 走 `FOR UPDATE SKIP LOCKED` + JetStream
durable 消费者天然互斥；通知有 Redis `SET NX EX` 频率闸；余额到期清零靠 `drain` 的原子性
幂等；冷却恢复 / 建分区是幂等 UPDATE / `IF NOT EXISTS`；对账只读。只是**周期任务不互斥、
只是各跑各的**，而 `sweep_expired_reservations` 是全量用户扫描——多副本是 N 倍无用功，
故 `replicas: 1` 是对的，只有 chsink 吞吐不够时才值得加。

真正会随副本数变味的是三处进程内假设：

**① surge 加价的负载输入曾是进程内计数（最要紧，因为它改的是钱）。**
`state.in_flight` 是 `AtomicI64`，阈值判的是**单个 pod** 的在途数：配 100，单 pod 部署时
是「集群 100 并发触发」，扩到 10 个 pod 就变成「要 1000 并发才触发」，且只对恰好落在撞线
那个 pod 上的请求加价。surge 是**计价**规则不是限流——同一份配置在不同副本数下收不同的钱、
同一时刻不同用户按运气收不同的价，账单没法解释。

改为 Redis 集群量表 `inflight:gauge`：每个实例只写自己那格（`node → "<count>|<unix_ms>"`），
读侧求和。**为什么不用单个 INCR/DECR 计数器**：pod 崩在请求中间就再也减不回来，计数单调
漂高，surge 会永久卡在加价状态且没人察觉。按实例分格 + 带时间戳，崩掉的实例超过 10s
即不计入、超过 5min 直接删格（pod 反复重建不会把 hash 撑大）。活动期间每秒续报，
**零/非零切换及时上报**，其余计数变化在一秒窗口合并。实例内串行写入，节流使用单调时钟。
响应体正常结束、错误、客户端断开及 handler 取消均通过同一个守卫释放；读完后仍持有响应体
也不能继续占数。先前仅在请求进入和正常 EOF 上报，会让长流超时失联，断开后残留正数；
该缺陷已用真实 HTTP 流复现并修复，账单与回归证据见 `docs/core-api-verification.md`。

**② `OKAPI_NODE` 缺省是固定串，多副本会挤在同一格。** 它是区分实例的唯一凭据（记账 node
列 + 上面那张量表都靠它），缺省 `"okapi-1"` 意味着 compose 的 `deploy.replicas: 2` 两个副本
互相覆盖、集群在途数直接算少。改为缺省退到 `HOSTNAME`（Docker/K8s 都会设成唯一的
容器/Pod 名），compose 没法给每个副本发不同环境变量的问题也一并解决。

**③ 管理面改配置只在本进程生效。** `invalidate_routing_caches()` 是纯本地调用，NATS 广播
此前**只覆盖 `pricing.epoch`**。于是：改定价全集群秒级生效，改 key 权限走 Redis
`auth_flush` 也是即时的，但**改渠道/池/模型/系统设置，其余 pod 要等各自 TTL**——候选集 5s、
模型 60s、settings 60s。「禁用一条出问题的渠道」这种应急操作，管理员点完看着已生效，
实际另外几个 pod 还会继续往那条渠道打近一分钟。

复用同一条 NATS 通道加 `routing.invalidate` 主题：gateway 与 console 都订阅（console 也是
多副本、各有各的缓存），收到只清本地不再转发（否则打环）。发布是 spawn 出去的
fire-and-forget——调用点近二十处且都在同步上下文，为一次通知全改 async 不值当；
丢广播由 TTL 兜底，与 epoch 同一套容错口径。无 NATS 的单机部署行为不变。

**部署侧：连接数是扩容第一个撞墙的地方。** 每个 pod 各开一套 PG 池，总连接 =
Σ(副本数 × `OKAPI_PG_POOL`)。走缺省 16 时 gateway 10 + console 2 + worker 1 = **208 条**，
而 PostgreSQL 缺省 `max_connections=100`——扩到一半开始耗尽，且现象是 `acquire_timeout`
超时而非"连不上"，很难一眼归因。故：manifest 里三个角色各自配死（12 / 8 / 16，合计 152，
文件头写明算法与「max_connections 至少 200，否则上 PgBouncer transaction 模式」），
compose 同步给出算式，`connect_pg` 启动即把生效值打进日志。

**验收**：`gateway_multipod.rs` 两用例——量表跨实例求和 + 实例空闲立即退出合计 + 脏值防御
（断言用增量而非绝对值，量表是共享 hash，拿绝对值断言就是又一个测试互相污染的坑）；
路由失效广播让另一个实例立即弃用旧缓存而非等 TTL。

**副产品（排查上面那两处时揪出的）**：`scripts/dev-reset.sh` 清 ClickHouse 时写死了 7 张表，
而 schema 早已长到 13 张——漏掉的 6 张（`mv_key_model_day` / `mv_client_day` / `mv_error_hour` /
`mv_cube_hour` / `mv_analysis_hour` / `mv_cache_write_day`）会带着**重置前的 user_id** 活下来。
PG 的 id 重置后从 1 开始，新用户正好撞上旧聚合，门户 `/api/me/stats/breakdown`（读的正是
`mv_key_model_day`）就会把上一茬用户的用量算进来——表现为 `console_portal` 偶发挂在
"requests 6 ≠ 3"。**该文件开头的注释警告的恰恰是这件事**（"三处必须一起清"），清单却自己漂了。
改成从 `system.tables` 现查，后续加表自动覆盖。

**未处置**：gateway 微批组提交。结算背压闸 `settle_gate = OKAPI_PG_POOL/2` 同样是 per-pod，
N 个副本就是 N 倍并发写压向同一个 PG，闸的效力随副本数线性稀释。§12.1 早写明这条
「压测确认 PG 写瓶颈后引入」——没有压测数据就动热路径写批，是拿正确性换想象中的性能，
故按其自身前提继续挂着。

### 11.24 请求级路由偏好（2026-09-05，吸收 OpenRouter）

> **2026-10-16 撤掉零留存一项**：只有请求级 `zdr` 而没有分组/账号级默认，真在意合规的客户
> 得每个请求都记得带、Claude Code / Codex 这类客户端根本不发 `provider`，实际没人用。渠道
> `settings.data_retention`、抽屉里的三档下拉、`no_zero_retention_channel` 一并删除；请求里的
> `zdr` / `data_collection` 与其它未支持的 OpenRouter 键一样不认、随 `provider` 整键剥掉。
> 下文保留当时的设计记录，零留存相关条目已不再适用。

**发现**（三方对照：OpenRouter / new-api / Sub2API / experiential）：okapi 的路由控制**全在
配置侧**——`api_keys.pool_override` > 生效分组 `price_groups.pool_code` > `default`，调用方
一点也管不着。三件事表达不了：「这次别路由到贵渠道」「这次失败就直接返回、别换渠道重试」
「只走不会留存我数据的上游」。第三件尤其要紧：`data_retention` 这个维度**全仓零命中**，
企业客户问「我的数据会不会被拿去训练」，既答不出也保证不了。

取 OpenRouter 的 `provider` 对象形状（存量客户端已经在发它），先落三个子集：

- **`zdr: true` / `data_collection: "deny"`** → 只保留声明 `data_retention='none'` 的候选。
  **未声明按不满足处理**（fail-closed）：不知道对方留不留，不能当成不留。筛空时给**专门的
  错误码** `no_zero_retention_channel`（param = 筛前候选数）而不是 `no_available_channel`
  ——后者会让运维以为渠道全挂了。
- **`max_price.{prompt,completion}`**（USD / 1M token）→ 判在**预扣之前**：超限直接
  `402 price_above_max`（param 回显是哪一轴超了、实际单价多少），不扣费也不打上游。
  比较基准取快照里的 `final_unit_price_input_per_1m_usd`——它已过模型/分组/个人系数与
  修饰器全链，正是这次真会按之的价；输出侧单价 = 它 × `completion_ratio`。
  按次计价的模型没有 token 单价可比：给了任一上限就拒（param = `per_call:` + 本次按次实付价），
  不当作没超——否则上限对它静默失效。备选模型同理跳过。
- **`allow_fallbacks: false`** → 首次失败即返回，不改投。**先判再自增 `failover_count`**：
  它记的是"这次请求换了几回渠道"，拒绝改投时一次也没换，记成 1 会把分析面的 failover
  指标虚高一截。key 状态机照常登记——这条渠道确实出过问题，不因调用方不要 failover 而当没发生。

**实现要点**：

- 解析从**原文**做（`routing_prefs::parse`），与入口方言无关，chat / responses / messages
  三个入口共用；请求体没有 `provider` 键时先做一次子串预检，零解析开销。
- **偏好写错不拒请求**：解析失败一律回落缺省。这是路由提示不是计费输入，不该让一个拼错的
  字段打断主链（与 §3.7 fail-safe 取向一致）。负数/NaN 的价格上限当没写——当成"上限 0"
  会把请求全拒光。
- **转发前必须剥掉 `provider`**：它是 okapi 自己的指令，上游不认识会 400。剥在
  `dispatch_chat` 唯一收口处，与渠道级 `strip_request_fields` 分开——那是管理员配置，
  这是协议要求，不可关。
- 渠道侧 `channels.settings.data_retention`（`none|transient|trains`，空串=清除声明），
  复用 settings 不新增表（吸收判据②）；`patch_channel` 的 settings 赋值合成一条 CASE
  ——分成两条 SET 会被 PG 判成对同列重复赋值。前端渠道抽屉「调度」页签加三档下拉。

**验收**：`routing_prefs` 六个单测（缺省回落 / 三子集解析 / `data_collection:deny` 等价 /
脏值上限当没写 / 剥指令只剥它 / 未声明 fail-closed）+ `gateway_routing_prefs.rs` 四用例
（zdr 换渠道 + 筛空给专门错误码 + 不要求时照常、上限在预扣前拒且零记账行、
`allow_fallbacks:false` 失败即返回且 failover 计数为 0、指令不出现在上游请求体里）。

**用例踩到的两个真实语义**（值得记下来）：① 第一次 failover 成功后 **L2 会话粘性**会记住
那条渠道，两次同文请求走的是粘性而非候选排序——验路由选择的用例必须逐次换文；
② 失败渠道连续 3 次转冷却后会被候选查询直接排除，"要不要改投"的前提随之消失，
用例需显式复位 key 状态。

**未取**（同轮对照的其余项）：`order/only/ignore/sort/require_parameters` 留待后续；
计费插件化与 JS 沙箱撞 §1 红线①；experiential 的 OTel trace 驱动路由优化——思路好，
但要引 collector + 热路径埋点（撞红线①③），而 okapi 的 CH 明细已含模型/渠道/时延/TTFT/
成本/错误码，规划中的 L3 打分器吃这份现成数据即可，不必再引一套遥测栈。

### 11.25 模型修饰符通用化与变体定价（2026-09-05，吸收 new-api rc.32/33）

**发现**：`§4.4` 的 reasoning 后缀只认四个写死的连字符形态（`-high/-medium/-low/-thinking[-N]`）。
三个后果：加不了新维度；表达不了组合（"高 effort 且开思考"没法说）；**没法给变体单独定价**
——`gpt-5` 开高 effort 明显更贵，站长却收不了这个差价。new-api rc.32/33 把它换成了
`base@key:value` 通用语法 + 顺序无关的规范计费名 + 变体无价时回退基座价。

**定案**（`okapi-providers::modifiers`）：

- 语法 `<base>@<key>:<value>[@…]`，分隔符取 `@` 而非 `-`——模型名里连字符太常见，
  旧后缀天生会跟真实模型（`o3-high`）撞车，只能靠"全名直命中优先"打补丁。
- **规范名与书写顺序无关**（键升序、同键后写覆盖先写）：`a@effort:high@thinking:on` 与
  `a@thinking:on@effort:high` 是同一条账。否则同一个变体会因客户端拼接顺序不同分裂成两行，
  价还得配两遍。
- **旧后缀继续可用并归一到同一个规范名**：`gpt-5-high` ≡ `gpt-5@effort:high`，
  存量调用方无感，两种写法不会分裂计费口径。
- **不认识的键直接判为"不是修饰符语法"**（→ `model_not_found`），不装懂：注入不了却照收钱
  比报个模型不存在糟得多。

**路由名与计价名必须分开**（本项最容易做错的一处）：

- 计价/记账用**规范变体名**（价簿里配了 `gpt-5@effort:high` 就按它收），
- 路由与上游请求用**基座 canonical**——渠道声明的是基座模型名，拿变体名去选候选会一个也选不到。
- 因此 `resolve_with_directive` 的规则是：**名字里带 `@` 一律按修饰符处理**（价簿里带 `@`
  的行按定义是定价变体、不是上游模型），不带 `@` 才保留"全名直命中优先"以兼容真实存在的
  `o3-high`。用例里这条踩过一次：变体一旦作为模型行存在，全名直命中就会把它当路由目标，
  直接 503。
- 变体没配价 → 回退基座价而不是拒请求：修饰符改的是上游行为，站长愿不愿意为它单独定价
  是另一回事。
- `billing_records.model_name` 改记 `bill.calc.model`（实际计价所用的名字）而非路由名，
  否则账单解释器拿 model_name 回查价会对不上。

**验收**：`modifiers` 五单测（顺序无关 / 同键后写覆盖 / 未知键与越界值不放行 /
旧后缀归一 / 指令派生含 `thinking:off`）+ `gateway_model_modifiers.rs` 四用例
（无价回退基座且上游收到基座名、配价按变体收且记账用变体名、反序书写与旧后缀都落同一条账、
未知修饰符 404 而基座照常可用）。

**未取**：`@temperature:<n>` 一类需要按协议分别注入的修饰符（reasoning 已有三向注入，
temperature 在 gemini 侧要落到 `generationConfig`）——本轮只放能复用既有注入通路的
`effort` / `thinking` 两键，键集合扩展是后续独立项。

### 11.26 reasoning 参数归一：模型名之外的另一条路（2026-09-05，吸收 OpenRouter / LiteLLM）

**发现**：`§4.4`/`§11.25` 把 reasoning 意图做全了**模型名**那条路，却漏了主流网关真正的主路
——**请求体参数**。查了一圈，OpenAI 是 `reasoning_effort`、Anthropic 是
`thinking:{type,budget_tokens}`、Gemini 是 `thinkingConfig`、OpenRouter/LiteLLM 在最前面加一层
统一形状（`reasoning:{effort,max_tokens,enabled}`）往下扇出。**名字后缀只是兼容垫片**，
存在的理由是 Cursor / Cherry Studio 这类客户端只给一个模型名输入框，没地方放 JSON。

顺着这条线发现一个静默失效：跨方言请求转换是**严格白名单**
（`request_openai_to_anthropic` 只搬 model/max_tokens/system/messages/stop_sequences/tools/tool_choice），
`reasoning_effort` 到不了 anthropic 上游——请求照样 200、思考从没开过、钱照收。
反向同样（`apply_openai` 见 `effort` 为空就直接原样返回，anthropic 客户端的预算档丢在半路）。
**同方言透传时又是好的**，所以很难被发现。这正是 `modifiers` 模块里明写着拒绝在名字那条路上
犯的错（"注入不了却照收钱"），只是它活在参数那条路上。

**定案**（`okapi-providers::reasoning`）：

- **两条来源、一个内部形状、三向注入**。`parse_request` 把三种方言的写法归一成同一个
  `ReasoningDirective`，`apply_openai/anthropic/gemini` 照旧展开。跨方言的丢失由此自愈——
  不用改任何一个白名单转换器。
- **三态而非两态**：`Unspecified`（没提，交给名字后缀）/ `Disabled`（明确关掉，压过后缀）/
  `Enabled`。这两个"没有"要是并成一个，`model=x@effort:high` + `reasoning:{enabled:false}`
  就永远关不掉。
- **参数优先于名字后缀**：参数是本次请求的显式意图，后缀是模型名里带的默认值。
- **参数不改计费名**（与 OpenRouter 一致：只有 slug 上的变体改计价，请求参数不改）。
  所以 `model=x@effort:low` + `reasoning:{effort:"high"}` 是"按 low 的变体价收、按 high 跑"。
  这不是妥协，是定价口径的定义：站长为之定价的是**他挂出来的那个模型名**。
- **翻译不了就说翻译不了**，绝不因此拒请求：OpenRouter 的 `max`/`xhigh` 之类档位返回
  `Unspecified`，同方言下它本来就会原样透传给上游，由上游判对错才对。
- 新增 `Effort::Minimal`（OpenAI gpt-5 起的真实档位），并让 `Effort::parse` **同时服务两条路**
  ——否则 `@effort:minimal` 与 `reasoning_effort:"minimal"` 会一个认一个不认。
- `Effort::budget_tokens` 补上逆映射 `effective_effort`（1024/5000/12000 为界），
  "客户端只会说预算、上游只认档位"这条路才通。**这是一处行为变更**：`-thinking-N` 打到
  openai 渠道此前不注入任何东西，现在会注入折算后的档位。
- 统一 `reasoning` 对象转发前要处理，但**只摘走已消化的键**（`strip_unified`）：
  消化过的已翻译进原生字段，留着会让不认识它的上游 400；没消化的（`exclude` 我们没实现、
  `effort:"xhigh"` 我们没看懂）必须原样送出去——上游若是另一个 OpenRouter 兼容网关很可能认得。
  一把梭全删就是把"我不懂"当成"它不存在"，正是本节要修的那类丢失。对象被摘空了才整个删。
  这里与 `§11.24` 的 `provider` 不同：`provider` 是 okapi **已经据以选完渠道**的指令，
  再转发出去会二次路由，所以那个是无条件全删。**原生的 `reasoning_effort`/`thinking` 一概不动**
  ——那是上游自己的字段。

**验收**：`reasoning` 七单测（沉默不是主张 / 三方言归一成同一形状 / Disabled 与 Unspecified
分离 / 参数压过后缀 / 只给预算也能折出档位 / 只摘已消化的键 / 不动原生字段）+
`gateway_reasoning_param.rs` 五用例。后者先按"修复前"跑过一遍确认**五条全红**，
其中 anthropic 上游收到的请求体里 `reasoning_effort` 与 `thinking` 双双不见，
正是这次要修的静默丢失。存量的 `reasoning_t2c::openai_injection_respects_explicit_field`
里"预算档对 openai 原样返回"那条断言被翻成了新行为——它断言的正是这个缺陷本身。

**未取**：`reasoning.exclude`（隐藏思考输出）。它是响应侧的事，要在流式泵送里过滤
`reasoning_content`，且三个方言只有 gemini 有对应的请求侧开关（`includeThoughts`）——
只做一半正是本节要修的那类"装作支持"。渠道级 `thinking_to_content` 已覆盖相近诉求。

### 11.27 SMTP：邮件验证码 / 找回密码 / 邮件通知（2026-09-05，对照 new-api 系统设置）

**为何改判**：§11.5 红线①曾把 SMTP 与 SMS / 插件沙箱 / JS 引擎并列为"不进"。复核三方
（new-api `SMTPServer/SMTPPort/SMTPAccount/SMTPToken/SMTPFrom/SMTPSSLEnabled` + 注册邮箱验证 +
`/api/reset_password`；Sub2API 亦有 SMTP 与邮箱验证）后，邮件是**自助面闭环的必需件**——没有它
"忘记密码"只能找管理员改，"邮箱验证"这一最基础的刷号闸也做不了；而 SMS 依赖第三方计费网关、
插件沙箱要 JS 引擎，那才是框架级。SMTP 客户端与 §1 已收的 `tokio-tungstenite`（WS 客户端）同档：
一个协议实现，无运行时侵入。`lettre` 只开 `smtp-transport` / `tokio1-rustls-tls` / `builder` /
`hostname`（rustls 与 reqwest 同栈；不开 pool——邮件是低频面，每次建连即可）。

**定案**：

- 一把设置键 `settings.smtp`（对象）：`host` / `port` / `security`（`starttls` 缺省 / `tls` / `none`）/
  `username` / `password` / `from_address` / `from_name` / `reply_to`。`host` 空 = 未配置；含密码，
  `manage::is_secret_key` 增加 `smtp` 词根让列表接口只回"已配置"，单键读取仍走 SETTINGS_WRITE 门槛。
  `POST /admin/settings/smtp/test {to}` 用**已保存**的配置发测试信（配置页"发送测试邮件"）。
- **邮件模板双语**（§8 第 5 条）：`mail::templates` 内置 zh-CN / en 两套（验证码 / 重置密码 / 事件通知），
  语言取请求体 `lang` → `Accept-Language` → 缺省 en；纯文本 + 简单 HTML 双部件。邮件正文是内容不是
  API 响应，不受"后端只回 error_code"约束。
- **注册邮箱验证**：`registration_policy.email_verification: bool`（缺省 false）。开启时
  `POST /auth/email-code {email}` 先过注册策略（关闭 / 域名黑白名单都不给码，免费邮件不该给刷号者），
  每 IP 限流 scope `email_code`（缺省 3/min）+ 每邮箱 60s 冷却（Redis `verify:email:cd:<email>`）
  + 每收件箱每日 10 封（Redis `mail:day:email_code:<收件箱>`，24h 窗；收件箱去掉 `+标签`、Gmail 再去掉点，
  换 IP 轮着发也只能发这么多，超出 429 `email_daily_limit`），
  6 位数字码存 Redis `verify:email:code:<email>`（10 min，覆盖旧码）。`/auth/register` 带 `email_code`，
  错码 400 `email_code_invalid`，对上即删（一次性）。SMTP 未配置而策略要求验证 → 501
  `smtp_not_configured`（配置矛盾要暴露，不能静默放行）。`GET /api/registration` 透出
  `email_verification` 供登录页决定是否画验证码栏。
- **找回密码**：`POST /auth/password/forgot {email}` → 每 IP `password_forgot` 3/min + 每收件箱每日 10 封
  （与验证码分开计；在查邮箱是否存在之前计，429 `email_daily_limit` 不泄露是否注册）；无论邮箱是否存在
  都回 `{ok:true}`（防枚举），存在且有密码（非 OAuth-only）才发信：token 32 位随机，Redis
  `pwreset:<sha256(token)>` → user_id（30 min，明文 token 只出现在邮件里）；链接
  `{site_url}/reset-password?token=…`，必须配置合法 `site_url`；缺失或非法配置对所有邮箱一致返回 `site_url_required`，不使用 Host/X-Forwarded-Proto。
  `POST /auth/password/reset {token,password}` 校验后 argon2id 重设、删 token；老 bcrypt 用户由此
  升级为 argon2id。
- **通知 email 通道**：`notify_channels[]` 新增 `{"type":"email","to":[...],"events":[...],"min_interval_secs"}`，
  与 webhook 同一订阅 / 频率闸（`notify:mute:<idx>:<event>`）；主题 `[Okapi] <event>`，
  正文为事件 payload（模板双语，语言取 `lang` 字段缺省 en）。SMTP 未配置只打日志。
- **不做**：SMS、邮件队列 / 重试（低频面，失败即日志 + 前端提示重发）、HTML 富模板编辑器
  （new-api 把模板放系统设置里改，实际很少有人改；需要时再开）、邮箱变更验证。

**验收**：`console_smtp.rs`（本地 mock SMTP：注册验证码全流程 / 策略拒绝不发码 / 60s 冷却 / 每收件箱每日上限 /
找回密码 token 一次性 + 错 token 400 / 未配置 501 / email 通知通道）+ `mail` 单测（配置解析、
模板双语）。前端：设置页 SMTP 卡（含测试发送）、注册策略卡加"邮箱验证"开关、登录页验证码栏 +
"忘记密码"、`/reset-password` 页、通知卡 email 通道。

### 11.28 订阅套餐：周期配额池（2026-09-05，对照 new-api Wallet & Subscriptions / Sub2API 订阅限额）

**语义（取语义、弃结构）**：订阅 = 用户在有效期 `duration_days` 内，每个周期（日 / 周 / 月，
**自激活时刻起算**而非自然日历）获得 `grant_micro` 的**独立额度池**，窗口末**重置、不累积**。
池内请求与钱包请求走**同一份价簿与公式**——订阅只改"谁付"，不改"多少钱"，DESIGN §3.6 与
pricing_snapshot 对两池一致（账单解释器不需要知道钱从哪个池出）。可选 `group_code`：有效期内
把用户加进该分组（价随组走、渠道可见性随组走），到期收回，且**只收回订阅新加的**
（用户本来就在组里则 `granted_group=false`，到期不动）。

**扣费顺序**：订阅池优先——reserve 时 `sub > 0 且 now < sub_until` 就从 `sub` 扣，否则钱包。
两点刻意的不对称：① 订阅池**不校验足额、允许单笔越界**（最后一笔可把池打成负数，下窗重置到
quota）。若按 `sub >= est` 选池，估算（prompt + completion 上限）常常远大于实际，剩 $0.30 的池会
因为一笔估 $0.50 的请求被推去钱包，用户看到"我还有额度却在扣余额"——搁浅额度比一笔越界更伤信任，
且越界上限就是一笔请求的实际费用；② 钱包仍 fail-closed（`avail >= est`），这是欠费的边界。
同一请求只动一个池，commit / refund 按预扣字段第 4 段 `pool` 回到同一池。不提供"余额优先"
偏好开关（不做：new-api 的偏好开关是因为它的订阅池有模型范围限制，我们的池对所有模型生效，
没有"想留着订阅额度给贵模型"的场景）。

**结构**：不新增 `subscription_plans`——`plans` 已经是"套餐"，加 `kind`（0 充值模板 / 1 订阅）、
`price_micro`（0 = 不可自助购买）、`period`、`duration_days`、`sort_order`、`description`；kind 1 时
`grant_micro` = 每窗额度、`group_code` = 有效期分组、`balance_valid_days` 忽略。兑换码 `plan_id` 绑到
kind 1 套餐时**核销即激活**（面值忽略），管理面复用同一张表同一个抽屉。`user_subscriptions`
是 §1.8 预留的兑现（DDL 见 docs/database.md §1.6）：一个用户同一时刻最多一个激活订阅（partial
unique index）；同套餐再购 / 再发放 = **续期**（`expires_at += duration`，窗口不变）；激活期内买
另一套餐 → 409 `subscription_active`（升降级要定义未用额度折算规则，列 backlog）。
`recharge_orders.plan_id` 非空 = 订阅购买单：`amount_micro` 是售价快照，支付回调**激活而不入钱包**；
返利（aff）照常按售价算。

**热账本第二池（docs/database.md §2.2）**：`bal:{uid}` 增 `sub` / `sub_until` 两字段；预扣字段扩为
`est|deadline|kid|pool`（缺省 0 兼容老格式）；`reserve.lua` 增 ARGV `now_unix_s` 选池并在返回值末尾
带 `pool`；`commit` / `refund` 回同池并带 `pool`；`repair.lua` 增 `pool_field` 参数只累计同池在途；
新 `sub_set.lua`（激活 / 滚窗 / 到期同一脚本）：`new_sub = quota + Σ在途(pool=1)`——老窗口的在途
请求结算时按各自预扣冲回，不吃新窗额度；返回 `{prev, new}` 供调用方记 `sub_grant` / `sub_reset` /
`sub_expire` 事件（delta = new − prev）。**两池不变式各自成立**：钱包 `avail + Σ在途₀ == Σ events(pool=0)
== users.balance_micro`；订阅 `sub + Σ在途₁ == Σ events(pool=1)`（滚窗事件记 delta，跨窗累计自洽）。
`billing_events.pool` / `billing_records.pool` / CH `request_log_raw.pool` 三处同步；
`users.balance_micro` 快照只随 pool=0 事件动；`api_keys.used_micro` 两池都累加。reconciler 两池分别核，
`/admin/reconciliation/repair` 按池修复。

**worker**：`subscriptions::tick` 60s：① 激活订阅 `window_end <= now < expires_at` → 窗口前滚
（worker 停过就连跳多个周期直到 `window_end > now`，不补发错过的窗）→ `sub_set(quota, min(window_end,
expires_at))` → `sub_reset`；② `expires_at <= now` → status 2 → `sub_set(0, 0)` → `sub_expire` →
`granted_group` 时 DELETE user_groups → INCR `auth:ver`。间隙语义：`sub_until` 到点后 worker 还没跑的
最多 60s 里 reserve 自动落钱包（保守方向），不会多给。

**API**：门户 `GET /api/plans`（kind 1 启用套餐）、`GET /api/me/subscription`（当前订阅 + Redis 池剩余 +
窗口 / 到期时刻）、`POST /api/me/subscriptions/checkout {plan_code, gateway}`（与 `/api/me/topup` 同响应形状，
`price_micro = 0` 的套餐 400 `plan_not_purchasable`）。两种下单共用闸：每用户每分钟 10 单（429 `rate_limited`，
param `place_order`）、24 小时内未支付订单满 20 单即拒（429 `too_many_pending_orders`）——Stripe 每单都要调一次
建会话的外部 API，未支付订单又不会自动作废。管理 `POST /admin/plans` 请求体扩订阅字段；
`GET /admin/plans` 列表带 `active_subscribers`；`POST /admin/users/{id}/subscription {plan_code}` 发放 / 续期、
`DELETE` 立即到期（status 3）；`GET /admin/users/{id}/subscription`。`/v1/dashboard/billing/subscription`
的 `hard_limit_usd` 计入订阅池剩余（客户端"总额 − 已用 = 剩余"的口径仍对）。

**不做**：升降级、多订阅并存、余额优先偏好、订阅限定模型范围（分组已可表达）、订阅退款、
自动续费（无卡片托管）。

**验收**：`console_subscriptions.rs`：建订阅套餐 → 管理员发放 → 网关请求走订阅池（钱包不动、
`billing_records.pool=1`、事件 pool=1）→ 池耗尽落钱包 → 滚窗重置 → 到期收组、池不可用 →
checkout 建单 + epay 回调激活 → 兑换码绑订阅核销即激活 / 续期 → 两池对账零漂移；Lua 契约用例
（选池 / 越界 / commit-refund 回同池 / repair 按池 / sub_set 在途保留）。前端【已实现】：管理套餐抽屉"类型"切换 +
订阅字段；门户 `/portal/plans` 套餐卡（购买 / 续期；激活期内其它在售套餐停用并说明）+ 当前订阅卡（本窗剩余进度、
重置 / 到期时刻、滚窗间隙提示、历史）；概览余额卡订阅行（订阅池有额度时钱包 0 不算"没钱"）；账本三类新事件标签 +
"订阅池"徽章（worker 滚窗 / 到期事件来源标"系统"而非"余额到期"）；充值页兑换码核销结果区分钱包入账 / 订阅激活；
用户抽屉"订阅"签（发放 / 续期 / 立即结束 + 历史）。交互 e2e：`frontend/e2e/subscriptions.spec.ts`（接口桩：无订阅
下单带 plan_code+网关、有订阅高亮 / 停用 / 概览订阅行）。

### 11.29 Azure OpenAI 上游类型 + Bedrock / Vertex 评估（2026-09-05，对照 new-api Azure 通道 / one-api）

**问题**：Azure OpenAI 与官方 OpenAI 请求 / 响应形状完全一致，但三处不同让它无法伪装成 `openai_compat`：
鉴权是 `api-key` 头而非 Bearer；URL 按**部署**寻址 `{endpoint}/openai/deployments/{deployment}/chat/completions`
而非 `/v1/chat/completions`；每个请求必须带 `?api-version=`。老 ok-api 与 new-api 都把它做成独立通道类型（new-api
type=3，"模型名 = 部署名 / 其它版本号"），这里同样加一个 provider，但坚持 §4 的"按方向拆模块、不引统一 IR"——
Azure 不是一个新方向，只是 OpenAI 方向换了 URL 与鉴权头。

**定案**：

- `channels.provider = 'azure'`；`api_base` = 资源端点（**必填**，Azure 没有可猜的缺省；贴了 `/openai` 或
  `/openai/v1` 后缀网关自行剥掉）；`settings.api_version`（`YYYY-MM-DD[-preview]`，管理面写入时校验形状，缺省
  `2024-10-21` GA）。**部署名 = `model_mapping` 的值**，未映射用模型名本身——Azure 建部署时缺省部署名就是模型名，
  多数站零配置；重命名过的部署配一条映射即可，不另起"deployment 列"。
- `okapi-providers::azure`：**薄封装**，只拼 URL 与 `api-key` 头，发送 / 流解析 / 错误分类全部复用 `openai.rs`
  抽出的 `send_chat / send_json / send_speech / send_multipart`（同一 reqwest client，连接池共享）。gateway 侧
  收口在 `gateway/openai_dialect.rs`（`AppState::openai_{chat,json,speech,audio_multipart}`）按 provider 分派一次，
  chat / embeddings / rerank / images / speech / transcriptions / translations 七类端点只换调用名，不感知 provider。
- 覆盖：四个入口方言（OpenAI / Responses 降级 / Anthropic / Gemini）× azure 上游全部经同一分派；`responses_native`
  对 azure 恒 false（Azure 的 Responses 在 `/openai/v1/responses` 另一套路径，本期不接）；**videos / realtime 不路由
  azure 渠道**（Sora 走 `/openai/v1/video/generations/jobs` 任务 API，Realtime 是 `wss://…/openai/realtime?deployment=`
  另一种握手，都不是"换 URL"能覆盖的）。
- 管理面：`PROVIDERS` 白名单加 `azure`（**建渠道此前根本没校验 provider，顺手补上**）；azure 缺 api_base 400
  `api_base`；测活 / 模型探测：凭证探测打 `GET /openai/deployments?api-version=2023-03-15-preview`（数据面早期版本里的
  资源，新 spec 不再列但端点仍在，one-api / new-api 同此用法），模型探测打部署级 chat completions；探测前**过一遍
  model_mapping**（此前所有协议都拿规范名直接探，映射改名的场景探的是不存在的模型）；"拉取模型"对 azure 列的是
  部署而非 `/openai/models` 的可用模型目录——后者对路由没用。
- 缺 api_base 的 azure 候选在运行期是构造错误（`azure_api_base_missing`）而不回退 `api.openai.com`：回退会把
  `api-key` 头打到 OpenAI 上，401 触发 key 失效冷却，比直接失败更糟。
- 前端：协议下拉加 azure；api_base 占位随协议变（azure 显示资源端点格式 + 说明）；azure 渠道接入页多一个"API 版本"
  输入（空 = 跟随后端缺省，键直接删掉不存空串）；模型页签提示"模型名即部署名"。

**验收**：`gateway_azure.rs`（mock 断言 `api-key` 头 / 无 Authorization / `api-version` 来自 settings / URL 部署名
来自映射 / body.model 一致；流式 + 非流式 chat 计费、embeddings 走同一分派）；`console_manage.rs::
azure_channel_write_validation`（协议白名单 / 必填端点 / api_version 形状建改两路）；providers 单测（端点规范化、
部署 URL 转义）。

**Bedrock / Vertex 评估（结论：不做独立 provider）**：

| | 原生 API 需要什么 | 与"薄适配"的距离 | 落法 |
| --- | --- | --- | --- |
| Amazon Bedrock | Converse / InvokeModel：SigV4 签名（access key + secret + region + 逐请求签名）、请求体是 Converse 形状而非 OpenAI | 签名要动 body 哈希与时间戳，且是另一个方向的协议转换 | **走 `openai_compat`**：Bedrock 已在 `bedrock-runtime.{region}.amazonaws.com/openai/v1` 提供 OpenAI 兼容 Chat Completions / Responses（Bedrock API key 作 Bearer）；渠道 api_base 指到该路径、凭证填 Bedrock API key 即可，零代码。注意：AWS 把长期 key 标为"仅探索"、短期 key ≤12h——网关这种常驻场景只能用长期 key，靠 `/credential` 轮换 |
| Google Vertex AI（完整模式） | OAuth2 服务账号：JWT 换 access token（1h 过期），URL 含 project / location | 凭证不是静态串，需要 token 刷新 worker + 服务账号 JSON 保管 | **不做**。需要项目级配额 / VPC-SC 的站点用 Vertex **express 模式**：API key（`x-goog-api-key`）+ 全局端点 `https://aiplatform.googleapis.com/v1/publishers/google/models/{model}:generateContent`——形状就是 Gemini，渠道 `provider=gemini`、api_base=`https://aiplatform.googleapis.com/v1/publishers/google` 即可复用现有 gemini 方向，零代码 |

两家都在 2025 年后把"用 OpenAI SDK 只改 base_url 与 key"当成一等公民，独立 provider 的收益只剩"用原生鉴权走
项目级配额"，代价是 SigV4 / OAuth2 两套签名基础设施进热路径——不值。若日后确有需求，正确的形态是 §1.4 那种
"凭证代理"侧车而非 provider。

### 11.30 渠道级出站代理 + 自定义请求头（2026-09-06，对照 new-api / 老 ok-api 代理池）

**问题**：站长经常要把某条渠道（海外官方 / 国内中转 / 需要组织头的 Azure）单独走代理或带
`OpenAI-Organization` / `anthropic-beta` 这类上游私有头。老 ok-api 做了 proxy-groups 全家桶
（节点池、测速、异常摘除），那是订阅账号转售的配套；new-api 是渠道级 `setting.proxy` + header
覆盖。我们只要后者。

**定案**：

- `channels.settings.proxy_url`：`http` / `https` / `socks5` / `socks5h`（reqwest `socks` feature，
  与 rustls 同栈，不是新 crate）。空 = 直连。管理面写入校验 scheme + host；**不走 api_base 的
  SSRF 闸**——企业代理几乎都在 `127.0.0.1:7890` / `10.x`，拦了就没法用。
- 代理绑在 reqwest Client 上、不能按请求切换，所以 `okapi-providers::http::HttpPool` 按
  proxy_url 缓存 Client（缺省池 + `RwLock<HashMap>`；渠道数个位数）。chat / embeddings / images /
  audio / videos / custom_pass / 测活 / 拉模型全部走同一套；**Realtime WebSocket 不走此代理**
  （tungstenite 另一条连接，列 backlog）。
- `channels.settings.extra_headers`：对象 string→string，先于鉴权头写入。写入拒
  Authorization / api-key / x-api-key / x-goog-api-key / Host / Content-Type / 逐跳头 /
  `x-okapi-request-id`；热路径再跳过一次。鉴权头后写，站长填了 `Authorization` 也换不掉凭证。
- 前端：行为页签两个字段（代理 URL + 额外头键值行）。

**验收**：`gateway_outbound.rs`（额外头出现在上游、受保护头被跳过、HTTP 正向代理真正经手）；
`console_manage.rs` 写入校验（非法 scheme / 受保护头名 400）；providers 单测（URL / 头形状）。

> **2026-10-06 起 `settings.proxy_url` 由 §11.41 的出口绑定取代**：迁移 0037 把旧值转成 `proxies` 行并回填绑定，
> settings 里不再接受该键；Realtime WebSocket 也已改走出口代理。

### 11.31 门户新手引导与接入指南（2026-09-06，对照 Sub2API Guide / UseKeyModal）

**问题**：新用户登录后落在总览页，看到的是六张 KPI 和三个图表页签——对一个还没发过一次请求的人，
全是零。"密钥在哪、模型名怎么拿、Base URL 填什么、Claude Code / Codex 怎么配"这四个问题，
门户没有任何一处正面回答；模型广场的"调用示例"是按模型给 cURL，不是按客户端给配置。
Sub2API 做了两件事：driver.js 交互式导览（首次登录自动开始，按角色给步骤）+ "使用此密钥"弹窗
（按 Claude Code / Codex / Gemini CLI 给环境变量与配置文件）。

**定案**（`frontend/src/features/portal-guide/`，无新依赖）：

- **不做遮罩式导览，做状态驱动的清单**。Sub2API 的导览靠 `data-tour` 锚点与元素等待，页面一改就断，
  且"看过"只是 localStorage 打卡。我们的四步（拿到密钥 → 选择模型 → 配置客户端 → 首次调用）
  按账户真实状态推导：`/api/me/keys` 有记录即第 1 步完成；任一 key 的 `last_used_at` / `used_micro` /
  `requests` 非零即首次调用完成（后三步随之完成）——"你有没有成功调过"后端一直记着，换浏览器也不丢。
  进度不够 4/4 且未被关闭时，总览页头下方出现"快速开始"卡（进度条 + 四步芯片 + 打开指南 / 不再显示）；
  关闭按 `okapi.guide.<user_id>` 记忆；全部完成的老用户从不看到它。
- **接入指南抽屉**（`GuideDrawer`）从三处进入：总览卡、顶栏常驻 `?` 按钮（门户所有页）、密钥页页头
  与"密钥已创建"回执上的"查看接入方法"。四步竖排，每步一句"为什么 + 去哪"，并带深链：
  密钥页；模型广场预置 `?available=true&group=<我的分组>`（卡片单价直接就是他会被扣的价）；用量日志与账户流水。
- **第 3 步是可操作的配置面板**（`ConnectPanel`）：Base URL（缺省 `defaultApiBase`，可改）+ 模型 ID
  （`datalist` 只列本分组已接入的模型，也可手输）+ 客户端切换：cURL / Python（openai SDK）/
  Node.js（openai SDK）/ Claude Code（`ANTHROPIC_BASE_URL` 不带 `/v1`，四个档位模型全部指向所选模型，
  避免它去请求本站没有的默认 haiku；另给 `~/.claude/settings.json`）/ Codex CLI（`~/.codex/config.toml`，
  `wire_api = "responses"`，`env_key`）/ 通用客户端（Cursor、Cherry Studio、ChatBox 等：接口类型 /
  Base URL / Key / 模型 ID 四行可复制字段）。片段复用 `public-pricing/request-examples.ts` 的地址归一与 cURL 生成。
- **密钥填充规则**：只有从"密钥已创建"回执打开时才把明文填进片段（此刻明文本就在屏幕上）；其余入口一律
  `YOUR_API_KEY` 占位，脚本类片段经环境变量 `OKAPI_API_KEY` 读取。**从不读取浏览器里登录用的那把 key**——
  它是门户会话凭证，不该被复制进任何配置文件。

**验收**：`frontend/e2e/guide.spec.ts`（接口桩）：新用户总览出现快速开始卡且进度 1/4、抽屉四步与客户端
片段随 Base URL / 模型联动、`YOUR_API_KEY` 占位、关闭后刷新不再出现、顶栏与密钥页入口可重开、
已有调用记录的用户不出现卡片；i18n 双语言与守卫脚本全绿。

### 11.32 分组级限流 `[rpm, rph]`（2026-09-06，对照 new-api 分组限流）

**问题**：限流只有 key（api_keys 四件套）、用户×模型（settings.model_rpm_limits）、渠道 key 三级，
没有"这一档的用户各能打多快"。default / vip / svip 是档位，档位之间除了价差还该有速率差——
new-api 的分组限流正是这个语义（按用户分组设窗口配额）。

**定案**：

- `price_groups.rpm_limit` / `rph_limit`（INT，NULL = 不限，CHECK > 0）：分组内**每用户**的
  固定窗计数（分钟窗 / 小时窗）。按用户而非全组共享一个桶：全组桶会让一个重度用户吃掉整组配额，
  与"档位"的直觉相反。Redis 键 `rl:{uid}:g:<group>:rpm:<分钟桶>`（120s）/ `:rph:<小时桶>`（7200s），
  与 `rl:{uid}:m:*` 同族、同 hash-tag。
- 生效范围：**全部计费端点**（chat / messages / responses / gemini / embeddings / images / audio /
  videos / realtime / custom_pass），在 `check_member_limit` 之后、reserve 之前检查；超限 429
  `rate_limited` param=`group_rpm` / `group_rph`。INCR 在检查前（与 model_rpm 同"尽力语义"）；
  Redis 故障放行，与其余保护性限流一致（账本才 fail-closed）。
- **【2026-09-08】外加两个不计费但会打上游的端点**：`/v1/messages/count_tokens`（有 anthropic 候选时
  代理上游 tokenizer）与 `/v1/videos/{task_id}`、`/v1/videos/{task_id}/content`（拿渠道凭证轮询 / 下载）。
  它们不花用户的钱，所以此前不在"计费端点"这条口径里，可它们照样消耗渠道配额与上游速率，且用户能
  无限打——限流的意义本就是护上游，按"会不会打上游"而不是"扣不扣钱"划界。这两处**只过
  `check_group_rate`，不过 `check_member_limit`**：后者是团成员的月度**消费**上限，用它挡住不花钱的
  轮询与下载，会让一个刚好花超的成员连已经付过费的视频都取不回来。`/v1/dashboard/billing/*` 只读
  本地库、不碰上游，维持不设限。
- 热路径零 PG：两列随鉴权缓存下发（`AuthedKey.group_rpm_limit / group_rph_limit`，
  `#[serde(default)]` 兼容滚动发布期间的旧缓存值）；`POST /admin/groups` 本就 `auth_flush`，
  改限额下一请求即生效。未配置的分组不产生任何 Redis 往返。
- 控制面：`POST /admin/groups` 接 `rpm_limit` / `rph_limit`（null / 0 = 不限，负数 400 带 param）；
  列表回显。前端分组抽屉加"限流"字段组，列表加"限流"列。

**验收**：`gateway_group_rate.rs`——vip 组 rpm=2：同用户第 3 请求 429 param=group_rpm，另一组用户不受影响；
rph=1 时第 2 请求 429 param=group_rph；未配限额的分组零额外行为；`count_tokens` 与视频任务轮询同样
按窗计数并在超限时 429（且不受 `check_member_limit` 影响）。

### 11.33 上游余额查询（2026-09-06，对照 new-api 渠道"更新余额"）

**问题**：转售型 openai_compat 上游（new-api / one-api 站）与 DeepSeek / SiliconFlow / OpenRouter /
Moonshot 这类按余额计费的官方上游，站长最常做的运维动作是"看看这条渠道还剩多少钱"。列表页只有
"打开供应商控制台"的外链。

**定案**：`GET /admin/channels/{id}/balance`（`channel.write` + own 范围，与测活 / 拉模型同门；只读不审计）。

- 探针按 `api_base` 主机选择，不加配置项：`api.deepseek.com` → `GET /user/balance`（在站点根，剥掉
  `/v1`；`balance_infos[0].total_balance` + `currency`）；`api.siliconflow.cn|com` → `{base}/user/info`
  （`data.totalBalance`，CNY）；`openrouter.ai` → `{base}/credits`（`total_credits − total_usage`，USD）；
  `api.moonshot.cn|ai` → `{base}/users/me/balance`（`data.available_balance`，CNY）；其余 openai /
  openai_compat → new-api / one-api 生态口径 `{base}/dashboard/billing/subscription`（`hard_limit_usd`）+
  `{base}/dashboard/billing/usage?start_date&end_date`（`total_usage`，美分）——余额 = 额度 − 用量。
  anthropic / gemini / azure / custom_pass 没有公开余额接口 → 400 `bad_request` param=`balance_unsupported`
  （前端对这几类不显示按钮）。
- 响应 `{channel_id, probe, currency, balance_micro, total_micro?, used_micro?, at}`；金额为**该货币**的
  micro 整数，上游十进制经 `RatioFp` 定点解析，不经浮点；上游非 2xx → 502 `upstream_error`
  param=`status_{n}`；形状不认 → 400 param=`balance_shape`。与测活一样只探渠道第一把 key。
- 留痕 Redis `ch:balance:<channel_id>`（30 天）；列表 `last_balance` 回填，前端在"最近测试"列下方
  显示余额与时间，行内加钱包按钮。顺手修正前端拉模型读 `r.data` 的错字段（后端返回 `models`）。

**验收**：`console_channel_test.rs`——mock 上游 `/v1/dashboard/billing/{subscription,usage}`：额度 100 美元、
用量 1234.5 美分 → `balance_micro = 87_655_000`、`currency = USD`、列表 `last_balance` 回填；anthropic 渠道 400
`balance_unsupported`；单测覆盖四家官方响应形状的解析。

### 11.34 负毛利自动熔断（2026-09-06，对照 Sub2API profit control）

**问题**：§11.18 之后毛利能看见了，但"看见亏钱"和"止损"之间还是人。折扣组（倍率 0.5）配到了成本系数 1.0
的渠道，每一笔都在亏，直到有人打开收入页。Sub2API 的 profit control 是阈值触发自动停。

**定案**：

- 粒度 = **分组 × 渠道**。成本 = 官方价 × 渠道系数、收入 = 官方价 × 分组倍率 × 个人倍率 × 规则栈，
  两者都随官方价缩放，所以"亏"是（分组, 渠道）对的结构性属性，与模型无关。动作是**把该渠道从这个
  分组的候选里摘掉**而不是停模型：同池其它渠道继续承接，只有当它是唯一候选时请求才失败。
- 设置 `settings.margin_breaker`：`{enabled(false), window_hours(24, 1..168), min_requests(20),
  min_cost_micro(100000), margin_bp(0, -10000..10000), cooldown_secs(3600), lift_secs(86400)}`。缺省关——
  自动摘渠道是强动作，站长显式开。
- worker 每 5 分钟评估：CH `mv_analysis_hour` 按 (group_code, channel_id) 聚合窗口内**成本已知**行
  （`countIfMerge(cost_known)` / `sumMerge(known_amount)` / `sumMerge(known_cost)`，历史无成本行不算，
  与 §11.18 口径一致）；`known ≥ min_requests` 且 `cost ≥ min_cost_micro` 且
  `(amount − cost) × 10000 < amount × margin_bp` → 熔断。全程整数。
- 状态在 Redis HASH `mb:blocks`，字段 `<group>|<channel_id>` → JSON `{state, since, until, requests,
  amount_micro, cost_micro, margin_bp}`：`blocked` 的 `until = now + cooldown_secs`，到期自动放行一轮
  流量重新采样，仍亏则再熔（续期不重复通知）；管理员解除写 `lifted`，`until = now + lift_secs`，
  期间评估器跳过该对——给站长改倍率 / 换渠道的时间，否则 24h 窗里的旧亏损会让它立刻再被熔断。
  `enabled=false` 时评估器清空整个 HASH。
- 网关：候选过滤（chat 族 + embeddings / images / audio / videos / realtime）摘掉被熔断的渠道；
  进程缓存 10s 一次 `HGETALL`（HASH 空时一次空往返），Redis 故障 = 不熔（fail-open）。候选被这一条
  筛空回 503 `margin_blocked`——回 `no_available_channel` 会让人以为渠道全挂了。
- 管理面：`GET /admin/margin-breaker`（`channel.read`，回填渠道名）、`POST /admin/margin-breaker/lift`
  `{group_code, channel_id}`（`channel.write`，审计 `margin.lift`）。通知事件 `margin_breaker`（仅新增熔断，
  载荷含对列表与窗口）。前端：运维页新页签"毛利熔断"（配置表单 + 当前熔断表 + 解除按钮）；设置目录
  登记 `margin_breaker`；通知事件清单加 `margin_breaker`。

**验收**：`worker_margin_breaker.rs`（有 CH 才跑）——喂 25 笔 amount=100 / cost=300 的成本已知记录 →
评估后 `mb:blocks` 出现该对、网关候选过滤生效、`GET /admin/margin-breaker` 列出、lift 后再评估不再熔断；
纯函数单测覆盖阈值边界（amount=0、margin_bp 为负、样本不足）。

### 11.35 Bedrock / Vertex AI 上游类型（2026-09-06，推翻 §11.29 的"不做"评估）

**为什么重开**：§11.29 的零代码路径靠两个前提，复核（2026-09）都不成立。① Bedrock 的 OpenAI 兼容端点
（`bedrock-runtime…/openai/v1`、`bedrock-mantle…/v1`）至今只服务 `gpt-oss` 开放权重模型，Claude 仍是
"coming soon"——而企业上 Bedrock 十有八九是为了 Claude；② Vertex express 模式只有 Google 自家模型且配额
受限，Claude on Vertex 必须走完整模式（服务账号 OAuth）。两家都是企业采购 Claude 的主渠道，缺口是真的。

**定案：两个 provider 都是"已有方言 + 新传输"，不引入新的转换方向**。成本 = SigV4 与 RS256 两段签名代码，
签名库都已在依赖树里（`hmac` / `sha2` 做 SigV4，`aws-lc-rs`——reqwest / rustls 现用的 crypto provider——做
RS256），不新增框架级依赖。

- **方言与传输解耦**：`gateway::chat::upstream_dialect(provider, upstream_model)` 把渠道归入三种出向方言：
  `bedrock` → anthropic；`vertex` → 模型名以 `claude` 开头为 anthropic、否则 gemini；其余保持 provider 即方言。
  chat 族的 `(入口, 方言)` 分派矩阵不变，只在 anthropic / gemini 两个方言臂里按 provider 选传输
  （`messages_via` / `generate_via`）。`convert::{openai_to_anthropic,openai_to_gemini}::chat` 拆成
  "取响应"与 `wrap_*`（纯转换）两段，新传输取到 `MessagesResponse` / `GeminiResponse` 后走同一段 wrap；
  四入口 × 两家 全部经此覆盖，MetaScanner / 计费 / 重试矩阵零改动。
- **`provider = 'bedrock'`**（`okapi-providers::bedrock`）：`api_base` **必填** =
  `https://bedrock-runtime.{region}.amazonaws.com`（region 从主机名解析，VPC 端点等解析不出时用
  `settings.aws_region`）。凭证两态：`ACCESS_KEY_ID:SECRET[:SESSION_TOKEN]` → SigV4（service `bedrock`，
  签 content-type / host / x-amz-date / x-amz-content-sha256 [/ x-amz-security-token]，路径段 RFC 3986 编码——
  model ID 里的 `:` 必须编成 `%3A`，与 AWS SDK 一致）；其它形态视为 Bedrock API key → `Authorization: Bearer`。
  API 走 **InvokeModel**（`/model/{modelId}/invoke`）与 **InvokeModelWithResponseStream**
  （`/invoke-with-response-stream`）：请求体 = Anthropic Messages 去掉 `model` / `stream`、加
  `anthropic_version: bedrock-2023-05-31`；非流式响应就是 Anthropic JSON；流式是 AWS event-stream 二进制帧
  （prelude 12B + 头 + 载荷 + CRC），`chunk` 事件载荷 `{"bytes": base64(Anthropic 流事件 JSON)}`，解帧 + 解码后
  即 `AnthropicEvent`；`exception` 帧映射为 `UpstreamError::Stream`。**模型 ID = model_mapping 的值**
  （`us.anthropic.claude-sonnet-4-5-20250929-v1:0` 这类跨区推理档案名），与 Azure 部署名同一约定。
  只承诺 Anthropic 方言模型；Nova / Llama / Mistral 需 Converse 转换，列 backlog（`gpt-oss` 仍走 openai_compat
  指到 `/openai/v1`）。不选 Mantle Messages API（SSE、更省事）：2026 新端点、IAM 动作不同、区域覆盖未明，
  InvokeModel 是每个 Bedrock 账户都已有权限的稳定面。
- **`provider = 'vertex'`**（`okapi-providers::vertex`）：`api_base` **必填** =
  `https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}`（global 端点为
  `https://aiplatform.googleapis.com/v1/projects/{project}/locations/global`；写入校验含 `/projects/` 与
  `/locations/`）。凭证 = **服务账号 JSON 原文**（`client_email` / `private_key` / `token_uri`）：JWT RS256
  （scope `cloud-platform`，1h）经 `token_uri` 换 access token，**进程内缓存**（到期前 5 分钟刷新，同凭证
  单飞）——不走 §4.3 四步锁：那套是给会轮转的 refresh token 的，SA 换 token 无状态、每个 pod 自铸、不落库，
  加 Redis 锁只是多一跳。凭证不是 JSON 时按现成 access token 直接作 Bearer（测试 / 外部 STS 侧车场景）。
  按 publisher 拼 URL：`claude*` → `publishers/anthropic/models/{model}:rawPredict | :streamRawPredict`，
  请求体去 `model`、加 `anthropic_version: vertex-2023-10-16`，流式是标准 SSE；其余 →
  `publishers/google/models/{model}:generateContent | :streamGenerateContent?alt=sse`，形状即 Gemini。
  两条路的传输层直接复用 `anthropic.rs` / `gemini.rs` 抽出的 `send_messages_at` / `send_generate_at`
  （URL + 鉴权头参数化），Vertex 客户端只管拼 URL、换 token、改 body。
- **覆盖面**：chat 族四入口（OpenAI / Responses 降级 / Anthropic 原生 / Gemini 原生）；embeddings / images /
  audio / videos / realtime **不路由** bedrock / vertex（与 azure 的 videos / realtime 同理：不是"换 URL"能覆盖）；
  `count_tokens` 仍只代理 anthropic 直连渠道。Anthropic 入口 + Bedrock / Vertex Claude = Claude Code 经网关
  打企业云上的 Claude，请求体透传只改版本字段。
- **管理面**：`PROVIDERS` 加两家；两家缺 `api_base` 400 `api_base`，vertex 形状不对 400 `api_base`；测活：
  凭证探测 bedrock SigV4 打控制面 `GET https://bedrock.{region}.amazonaws.com/foundation-models`
  （同时是"拉取模型"的数据源，回 `modelSummaries[].modelId`），Bearer 打 `GET {base}/openai/v1/models`
  （只验 key）；vertex 凭证探测 = 能否换出 token；模型探测两家都真发一次 16 token 补全。vertex "拉取模型"
  400 `fetch_models_unsupported`（Model Garden 没有稳定的公开列表接口）。前端：协议下拉加两家、api_base
  占位随协议、凭证输入框提示格式（bedrock 两态 / vertex 贴 JSON）、模型页签提示"模型名即上游 ID"。

**验收**：`gateway_bedrock.rs`——mock InvokeModel：SigV4 `Authorization` 可解析且用同一 secret 重算签名相等、
`x-amz-date` / `x-amz-content-sha256` 在、模型 ID 里的 `:` 编成 `%3A`、body 有 `anthropic_version` 无 `model` /
`stream`；Bearer 形态凭证走 `Authorization: Bearer`；非流式 + event-stream 帧流式两路 chat 计费正确；
Anthropic 入口透传。`gateway_vertex.rs`——mock token 端点 + `:generateContent` + `:streamRawPredict`：
Bearer 来自换出的 token 且**只换一次**（缓存）、Gemini 与 Claude 两条 URL、`anthropic_version` 为 vertex 值；
providers 单测：SigV4 官方派生密钥向量与 get-vanilla 签名向量、event-stream 解帧（含跨包切分与 exception）、
JWT 三段形状。

### 11.36 上游倍率在线同步（2026-09-06，对照 new-api ratio_sync）

**问题**：`POST /admin/pricing/import-newapi` 只吃贴进来的 JSON，且是**全量覆盖**——站长从别的站抄价要
先去对方页面导出、再粘贴、再祈祷没把自己调过的模型冲掉。new-api 的 `ratio_sync` 是"拉取 → 逐模型逐轴
对比 → 勾选应用"，价格变动才看得见、才敢点。

**定案**：两步式，先看后改；不落任何新表。

- `POST /admin/pricing/sync/fetch`（`pricing.read`）：`{ sources: [{ name, url }], timeout_secs? }`，并发拉取
  （≤ 8 个源、每源 ≤ 2MB、缺省 10s），返回逐模型逐轴的差异表。识别三种形状（与 new-api 同一套判据）：
  ① **ratio_config**：`{success, data: {model_ratio, completion_ratio, cache_ratio, create_cache_ratio, image_ratio,
  audio_ratio, audio_completion_ratio, model_price}}`；② **new-api `/api/pricing`**：`{success, data: [{model_name,
  quota_type, model_ratio, model_price, completion_ratio, …}]}`（`quota_type=1` 为按次）；③ **Okapi `/api/pricing`**：
  `{models: [{model, mode, model_ratio, …, per_call_price_micro}]}`（两个 Okapi 站之间同步）。`data` 缺失时按
  裸 ratio_config 对象再试一次（静态 JSON 文件）。数值一律经十进制字面量→`RatioFp` 定点，**不经 f64**：
  上游给 `0.3` 我们存的就是 `0.3`。
- 差异表形状 `{ differences: { <model>: { <axis>: { current, upstreams: { <source>: <value|"same"> } } } },
  sources: [{ name, status, error?, models }] }`。轴 = model_ratio / completion_ratio / cache_ratio / cache_write_ratio
  / audio_ratio / audio_completion_ratio / image_ratio / per_call_price（USD 字面量）。`current = null` 表示本地无
  此模型或该轴未配；与本地相等的源标 `"same"`；全部 same 的模型不进表。**本地按次模型对来源的按次价、本地倍率
  模型对来源的倍率**分别对比，不跨模式混比。
- 出站按 `ssrf::validate_api_base` 校验（同一把闸：https 缺省、私网需 `settings.ssrf_policy` 放开）；只接受
  `application/json` 且 2xx；单源失败只在 `sources[].status=error` 报告，不阻其它源。**不带任何凭证**：
  两种公开端点都是匿名的，带上本站 key 只会泄露。
- `POST /admin/pricing/sync/apply`（`pricing.write`）：`{ changes: [{ model, axis, value }] }`，逐项写入
  （倍率轴走 `upsert_model_ratio`，缺省轴取本地现值——**不是 1**——只改选中的那一轴；`per_call_price` 走
  `upsert_model_per_call`），审计 `pricing.sync_apply` 记全部改动，`published: false`（与 import 同：管理员
  review 后手动 publish）。
- 前端：导入抽屉改成两页签"粘贴 JSON / 在线同步"。同步页签：源列表（名字 + URL，可加多行）→ 拉取 → 差异表
  （模型 × 轴，每行显示本地值与各源值，点某源值即选中）→ 底部"应用 N 项"。默认全不选：同步是"看见差异"，
  应用是另一个显式动作。
- **不做**：定时自动同步（new-api #7000 MVP）。价格是收入侧配置，自动改价没有人看一眼就生效，与 §11.34
  "自动摘渠道要显式开"同一立场；OpenRouter / models.dev 的成本口径换算（把美元单价按 $2/1M 折成倍率）留
  backlog——它们给的是采购价不是售价，直接同步成售价会亏。

**验收**：`console_ratio_sync.rs`——mock 三种形状各一：差异表含 `current` / `same` / 缺失三态、按次与倍率不混比、
非 JSON 源与私网源在 `sources[].status` 报错不阻塞；apply 只改选中轴（其它轴保持本地值）、审计留痕、
`published: false`；单测覆盖三种形状解析与十进制不经浮点（`0.1` 存 `0.1`）。

### 11.37 web 会话数上限（2026-09-06，对照 new-api 会话上限）

**问题**：会话列举 / 吊销都有了，但一个账号能同时挂多少个有效 cookie 没有上限——被撞库拿到密码的账号、
共享出去的账号，只要没人去安全页点吊销，旧会话就一直活着。

**定案**：

- `settings.web_session_limit`（整数，缺省 0 = 不限）。**踢最早的而不是拒绝新登录**：拒绝新登录会把真正的
  账号主人锁在外面，而攻击者的旧会话却继续有效——方向反了。
- 收口在 `auth_web::open_web_session`：登录与 OAuth 回调建会话都经它——写 `sess:web` / `sess:idx` /
  `sess:meta` 后按上限裁剪 `sess:idx`，`web_session_trim` 按 `created_at` 降序保留前 N 条，**刚建的这条
  钉在首位永不被踢**（同秒登录的 created_at 相同，不能靠排序保证）。被踢的会话 cookie 立刻不能再兑 key。
- `GET /api/me/sessions` 回 `limit`（null = 不限），安全页会话卡显示"最多同时 N 个"。设置目录新增
  `number` 编辑器：未设置过的整数项此前只能走 JSON 文本框。

**验收**：`console_auth_web::session_limit_evicts_oldest`——上限 2、连登三次：最早的 cookie 兑 key 401，
后两条有效且列表恰两条并回 `limit: 2`。

### 11.38 自用订阅凭证：Claude Pro/Max 与 ChatGPT Codex 经网关切换（2026-09-06，"ccswitch"形态）

**边界先说清**：§1.4 放弃的是 Sub2API 那种**把消费级订阅容量卖给别人**的商业模式。本节做的是另一件事——
站长把**自己的**Claude / ChatGPT 订阅登录进网关，让自己的 Claude Code / Codex CLI 在多个账号与 API key
渠道之间按现有调度切换（就是 ccswitch / claude-code-router 的用法，只是多了本项目的计费、失败状态机、
粘性与统计）。实现上不做设备指纹、不**编造**官方 User-Agent、不做媒体资格探测那套"像官方客户端"的工程；
只发上游为这条 OAuth 路径**要求**的东西（beta 头、系统提示首句、Codex 后端的请求体形状），外加把**真实客户端
自己带来的身份头原样转发**（见下"客户端身份头透传"——反向代理本就该这么做，而且这条路径的凭证本来就是给
Claude Code / Codex CLI 用的）。这些客户端 client_id 与端点是各家私有的、随时会变的，`anthropic_max` /
`codex` 两个 provider 因此在文档与前端都标为**实验性**，一旦上游收口就按 key 状态机自然进入 invalid，
不会影响 API key 渠道。**只做这两家**：Antigravity 与 Grok 的客户端 OAuth 细节手头没有可靠来源，不凭记忆编。

**对照 Sub2API 核对结论（2026-09-06，读 Wei-Shaw/sub2api v0.2.2 源码 + router-for-me/CLIProxyAPI +
openai/codex `login/src/auth/manager.rs` + opencode-anthropic-auth 0.0.13）**：刷新流程（进程内互斥 →
分布式锁 → 加锁后重读 DB → 二次判定 → 刷新 → 回写；`invalid_grant` 重读恢复竞争）与本节 §4.3 四步锁**结构
一致**，无需改；其余差异分三类——(a) **端点已迁**：Claude Code CLI 的 token / 回调页已从 `console.anthropic.com`
迁到 `platform.claude.com`（2026-01），授权页迁到 `claude.com/cai/oauth/authorize`（2026-08）；实测旧回调
URL 已 301 到新域，故本节端点随 CLI 更新（旧 token 端点仍存活，仅作兜底）。(b) **协议硬要求补齐**：
Anthropic 侧 `?beta=true` 与 `claude-code-20250219` beta（缺它上游可能把请求当非 Claude Code 拒收或计入
"extra usage"）；Codex 后端 `stream` 必须 true（非流式客户端由网关把 SSE 聚合回 JSON）、`instructions`
键必须存在、`input[].role=system` 不接受（改 `developer`）、`previous_response_id` / 采样参数等不支持字段
剥掉——这些两家实现都在做，是后端要求而非指纹工程。(c) **不采纳**：Sub2API 对非 Claude Code 客户端的
"全套模仿"（编造 `claude-cli/x.y.z` UA、伪造 `x-anthropic-billing-header` 计费归因块、把用户 system 挪进
messages、注入 Codex base prompt）——那是把订阅卖给第三方客户端才需要的东西，与 §1.4 边界冲突；本节只
**转发真实客户端的头**。另两处小改：刷新失败分类补 codex-rs 的 `refresh_token_expired|reused|invalidated`；
Anthropic 429 无 `Retry-After` 时按 `anthropic-ratelimit-unified-reset` 推冷却时长（订阅 5h 窗口耗尽时
不再每 60s 撞一次）。自用渠道现已支持可配置的后台预刷新、手动刷新与指定 key 重新授权，
复用请求凭证管理。5h/7d 窗口利用率与额度调度仍待可靠上游观测，不推断未知额度。

**定案**：

- **凭证形态**：`channel_keys.credential_ciphertext` 里放一份 JSON `{"kind":"oauth","access_token",
  "refresh_token","expires_at","account_id"?}`（仍经 AES-GCM 信封）。`okapi-store::credential::oauth`
  负责识别（首字节 `{` 且 `kind = oauth`）与解析；非 JSON 凭证一律照旧当静态 key。这样 key 状态机、
  凭证轮换端点、`seal-credentials`、候选查询**一行不改**——候选行里 `credential` 就是这份 JSON 原文。
- **刷新 = §4.3 四步锁**（`gateway::credentials::oauth`）：进程内按 key_id 单飞 → Redis
  `SET lock:cred:<key_id> NX EX 90`，随机持有者、比较释放 → 加锁后重读 DB（他副本可能已刷新，
  直接用）→ 调 provider 的 refresh → 按原密文字节条件回写新 JSON（refresh token 若轮转则替换）。
  `invalid_grant` 条件作废原凭证，不能覆盖重新授权；失效账号仅人工重新授权恢复。
  请求提前 120s 按需刷新；后台默认提前 300s，频率/数量/并发均有配置边界，失败退避。
  Redis 故障不无锁刷新；慢刷新期间跨进程有界等待。后台停用不影响请求刷新。
  **换码 / 刷新走渠道自己的 `proxy_url`**（不带渠道给上游 API 配的额外头）：订阅账号对出口 IP 敏感，
  刷新与 API 请求必须从同一个出口出去，只有代理能出网的部署也才刷得动；登录时新建的渠道此刻还没有
  设置，直连，追加 key 到既有渠道则用该渠道的代理。
- **`provider = anthropic_max`**（Anthropic 方言，`okapi-providers::oauth::anthropic_max`）：
  PKCE S256，`claude.com/cai/oauth/authorize`（`code=true`，scope 与 Claude Code CLI 一致：
  `org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload`，
  `state = verifier`），回调页 `platform.claude.com/oauth/code/callback`，换码 / 刷新都 POST JSON 到
  `platform.claude.com/v1/oauth/token`（client_id `9d1c250a-e61b-44d9-88ed-5944d1962f5e`）；access token 8h。
  请求：`POST {api_base}/messages?beta=true`，`Authorization: Bearer`（**不是** `x-api-key`）+
  `anthropic-beta` = `claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14` 与客户端自带的
  beta 头合并去重 + system 数组首元素前置 `"You are Claude Code, Anthropic's official CLI for Claude."`
  （上游按此判定；已是首句则不重复）。其余与 `anthropic` 直连完全一致（含 `count_tokens`、Anthropic 入口
  透传、OpenAI 入口转换）。`api_base` 缺省 `https://api.anthropic.com/v1`。上游 429 若无 `Retry-After`，
  用 `anthropic-ratelimit-unified-reset`（unix 秒）推 `retry_after`，再进 §3.6 rate_limited 冷却（仍受 3600s
  封顶，5h 窗口耗尽时每小时探一次）。
- **`provider = codex`**（OpenAI Responses 方言，`okapi-providers::oauth::codex`）：PKCE S256，
  `auth.openai.com/oauth/authorize`（scope `openid profile email offline_access`，附
  `id_token_add_organizations=true` / `codex_cli_simplified_flow=true` / `originator=codex_cli_rs`），
  换码 / 刷新 POST 到 `auth.openai.com/oauth/token`（client_id `app_EMoamEEZ73f0CkXaXp7hrann`；换码用表单、
  刷新用 JSON，与 openai/codex 源码一致）；`account_id` 从 id_token 的 `https://api.openai.com/auth.
  chatgpt_account_id` claim 取，落进凭证 JSON。请求只走 **Responses**：`POST {api_base}/responses`
  （`api_base` 缺省 `https://chatgpt.com/backend-api/codex`），头 `Authorization: Bearer` +
  `chatgpt-account-id` + `accept: text/event-stream` + `originator` / `OpenAI-Beta`（客户端带了就透传它的；
  没带时 originator 缺省 `codex_cli_rs`，OpenAI-Beta 自 2026-10-17 起不补，见下方修正）。**请求体按该后端的硬要求整形**（`codex::prepare_body`）：
  `store=false`、`stream=true`（后端只有流式面；客户端要非流式时网关消费 SSE，取终态事件的 `response`
  对象回 JSON，`output` 缺失则用 `response.output_item.done` 逐项拼）、`instructions` 键缺省补空串、
  `input[].role = system` 改 `developer`、剥掉 `previous_response_id` / `stream_options` /
  `prompt_cache_retention` / `safety_identifier` / `max_output_tokens` / `max_completion_tokens` /
  `temperature` / `top_p` / `frequency_penalty` / `presence_penalty` / `user` / `metadata` / `truncation` /
  `stop_sequences` / `chat_template_kwargs`（该后端不接受）。`responses_native` 恒 true；**只路由
  `/v1/responses` 入口**（Codex CLI 说的就是这个方言）——OpenAI chat / Anthropic / Gemini 入口不路由 codex
  渠道，chat→responses 的请求方向转换本期不做（没有真实客户端需要它）。【2026-12-12 修正】2026-11-21（5bb0b885）起渠道
  `capabilities.chat_via_responses = true` 时 Chat / Messages / Gemini 入口会转成 Responses 打到 codex，缺省关，没有后台开关。
  【2026-12-12 再修正】改为缺省开（照 Sub2API），`chat_via_responses = false` 才关，见 §11.86。
- **客户端身份头透传**（`gateway::oauth_cred::client_headers`，只对这两个 provider 生效）：入口请求里
  的一组允许名单头原样进 `Outbound.extra_headers`——Anthropic 族 `user-agent` / `x-app` / `anthropic-beta` /
  `anthropic-dangerous-direct-browser-access` / `x-stainless-*`；Codex 族 `user-agent` / `originator` /
  `version` / `session_id` / `conversation_id` / `session-id` / `thread-id` / `openai-beta` / `accept-language` /
  `x-openai-subagent` / `x-codex-*`。真实
  Claude Code / Codex CLI 经网关出去时上游看到的就是它自己；其它客户端（SDK、curl）不带就不带，网关
  **不编造**。鉴权 / Host / Content-Type 等受保护头仍由 `is_forbidden_header` 拦住。API key 渠道不受影响
  （`extra_headers` 对它们仍只来自渠道设置）。
- **登录流程在控制面**：`POST /admin/channels/oauth/start {provider}` → 生成 verifier，Redis
  `oauth:cred:<state>`（10min），回 `{authorize_url, state}`；站长在浏览器里登录，把回调页显示的
  `code`（Anthropic 是 `code#state` 形态）贴回 `POST /admin/channels/oauth/exchange {state, code,
  name, models, channel_id?}` → 换 token → 建渠道（或给既有渠道新增一把 key）。不做本地回调监听：
  网关多半跑在服务器上，浏览器在站长电脑上，"贴回 code"是唯一对所有部署形态都成立的方式。
  两个端点都要 `channel.write`，写审计 `channel.oauth_login`。
- **覆盖**：只路由 chat 族；`anthropic_max` 额外接 `count_tokens`；embeddings / images / audio / videos /
  realtime 不路由（`dialect::chat_only` 扩到这两家）。凭证探测（测活无 model）= 能否成功刷新 / token
  未过期；拉模型 anthropic_max 回 `fetch_models_unsupported`（订阅没有模型列表接口）。
  **【2026-09-26 修正】** codex 其实有模型目录 `GET {base}/models?client_version=…`（Codex CLI
  自己拉的那份，响应 `{"models":[{"id"}]}`），已实现拉取；另测活 model 范围的探测体 `input` 曾以
  字符串发出被后端 400 `Input must be a list`，`prepare_body` 现把字符串 input 包成 Codex CLI
  形状的消息列表（真实流量同样受益）。
  **【2026-10-17 修正】** 对照本机 Codex CLI 0.160.0（隔离 `CODEX_HOME` + 假 key 打本地录制端，即网关
  收到的形态）：会话头改成连字符 `session-id` / `thread-id`，不再发 `session_id` / `conversation_id` /
  `version`；HTTP 请求不带任何 `OpenAI-Beta`（二进制里已无 `responses=experimental`），WS 握手带
  `responses_websockets=2026-02-06`；子代理请求另带 `x-openai-subagent` / `x-codex-parent-thread-id`；
  额度头读 `x-codex-{primary,secondary}-reset-at`（Unix 秒）。相应改动：白名单补这四个头；L2 粘性认
  `session-id` 与 `prompt_cache_key`；HTTP / compact 不再替客户端补 beta，WS 缺省改用上面的取值；
  429 冷却先读 `-reset-at`、旧的 `-reset-after-seconds` 兜底；模型目录 `client_version` 升到 0.160.0；
  Nginx 模板 `/v1/` 补 WebSocket Upgrade。上游回的 `x-codex-turn-state`（轮内粘性令牌）经 task-local
  （`okapi_providers::response_relay`）带出，加上账号标签（Responses 历史绑定同一份身份摘要的前 16 位）
  回给客户端；客户端同一轮带回时去掉标签、只转给签发它的账号，故障转移到别的账号就不带。WS 入口的
  握手已由网关应答，上游握手响应头无从回传，只做带回方向。
  【2026-10-20】同一处（`response_relay::capture_relayed`）再带出 Codex CLI 要读的另外两个头：`openai-model`
  （CLI 拿它和请求的模型比，不同就提示被改路由）与 `x-reasoning-included`（历史推理已计入上下文，影响 CLI
  估算上下文与自动压缩时机）。`openai-model` 等于渠道映射后的上游名时换回客户端请求的名字——别名和渠道映射
  都不是改路由，原样回传会让 CLI 误报；模型级降级才是，那时回降级到的模型；与映射名不同时原样回传。
- **前端**：协议下拉加两家（标"实验性"）；新建渠道选到它们时凭证区变成"登录"按钮 + 贴 code 输入框；
  列表行显示凭证到期时间（`credential_expires_at`，从 JSON 取，列表接口回填）。
- **【2026-09-29 追加】全伪装模式（可选开关，`settings.mimic_cc`）**：上面"不编造"的定案只约束
  缺省的**透传形态**（真客户端在前）。站长的订阅要给**非官方客户端**（SDK / 网页应用）用时，上游会把
  非_CLI 指纹的请求判成第三方、从订阅额度改扣 extra usage——`mimic_cc: true` 时网关改为替客户端伪造
  Claude Code 身份（`okapi_providers::oauth::cc_mimic`，各项对照 Sub2API v0.2.2）：全量 `anthropic-beta`
  集合（9 项对齐真实 CLI 抓包）、`claude-cli/X.Y.Z (external, cli)` UA + `x-stainless-*` 九件套 +
  `x-app: cli` + 每请求新 UUID 的 `x-client-request-id`（且出向**不再透传**客户端身份头——两套指纹
  混发是露馅点）、system 数组补 CLI 自述句（带 cache_control）+ `x-anthropic-billing-header` 计费归因块
  （`cc_version=X.Y.Z.{fp}`，fp=SHA256(盐+首条 user 文本第 4/7/20 字符+版本) 前 3 位，盐/算法逐字节
  对齐 CLI）、`metadata.user_id` 缺失时注入 JSON 格式伪装值（device_id 由 channel_key_id 派生——
  同一把 key 恒同指纹、重启/多副本一致，无需存库；session_id 由首条 user 文本派生，会话内稳定；
  账号 UUID 取换码响应 `account.uuid`，随凭证 JSON 记在 `account_id`）。版本可用
  `settings.mimic_cc_version` 覆写（三段 semver），CLI 升级后需跟随——**这是对抗性维护承诺**：
  上游收紧检测 / CLI 改指纹时本模块要跟着改，标实验性，收口即随 key 状态机进 invalid。
  刻意未做：CLI 版本热跟随、temperature/max_tokens 缺省补齐、cache 断点重排、工具名混淆。
- **【2026-10-05 更新】旧开关退役，只保留最新客户端**：`settings.mimic_cc` / `mimic_cc_version` 与 2.1.258
  伪装已删除，模拟统一走渠道 `extensions.client_profile`，只实现本机抓包的 Claude Code **2.1.290**
  （`okapi_providers::profiles::claude_code`；CLI/SDK 两入口、主请求/Haiku 辅助请求、cch 签名、版本指纹跳过
  `<system-reminder>` 块，ToolSearch 时才带 `advanced-tool-use`）。迁移 `0036_claude_code_profile_latest`
  把 `mimic_cc: true` 改写成 `mode: mimic` 的显式配置、已存的 2.1.258/2.1.286 改成 2.1.290；反序列化也把旧版本号
  当 2.1.290 读，控制台拒绝再写 `mimic_cc`。已知差异：请求体字段按字母序（官方 CLI 按插入序），上游接受。
- **【2026-10-10】渠道列表显示订阅档位与近 30 天用量**：`AccountHooks::plan` 照 CLI 登录后的
  `GET /api/oauth/profile`（UA / Authorization / Content-Type / Cache-Control，无 beta）读
  `organization.organization_type` + `rate_limit_tier` → `pro` / `max_5x` / `max_20x` / `max` / `team` / `enterprise`。
  挂在额度探测成功之后，同出口同 token，每把 key 每天最多一次（`plan:poll:ck:*`，失败 1h 后重试），
  结果连凭证身份存 `plan:ck:*`（48h）；换了账号身份不符就不显示。列表 key 带 `account_plan`。
  【2026-10-18】Codex 的档位就在用量接口的同一份应答里（`plan_type`）：随额度探测带回（`Snapshot.plan`，
  不进额度观测），每次探测直接记下，不再为档位单独打这个限流很严的接口；应答没给时 `plan` 钩子只读
  access token 的 `chatgpt_plan_type`，不发请求。额度观测先落库，档位放在后面，路由不再等展示数据。
  `GET /admin/stats/channel-usage?days=30`（`mv_cube_hour` 按渠道汇总请求、输入/缓存/输出 token、计费与上游成本），
  列表「测试 / 近 24h」列下多一行「近 30 天 N tokens · $X」，悬停看明细。

**验收**：`gateway_oauth_channels.rs`——mock 授权服务器 + 上游：anthropic_max 换码后建渠道，请求打到
`/v1/messages?beta=true`、带 Bearer / 三个必备 beta / 系统提示首句 / 客户端 `user-agent` 与 `x-app` 原样透传，
`x-api-key` 不出现；access token 过期后请求触发刷新、refresh 轮转回写 DB、并发两请求只刷一次（Redis 锁）；
`invalid_grant` → key 状态 invalid；codex 换码取出 account_id，Responses 请求带 `chatgpt-account-id` /
`originator`（客户端带了透传、没带缺省）/ `accept: text/event-stream`，`store=false`、`stream=true`、
`instructions` 键存在、`previous_response_id` 被剥、system 角色改 developer；非流式客户端拿到由 SSE 聚合
出的 JSON（含 usage 计费）；embeddings 不路由。providers 单测：PKCE 派生、授权 URL 参数、系统提示前置幂等、
beta 头合并、id_token claim 解析、Codex 请求体整形、SSE 聚合。模拟模式见 `support/client_profiles.rs`（OAuth 与 API Key 两种认证经同一网关路径、单笔结算）与
`retired_mimic_switch_migrates_to_the_latest_client_profile`（迁移改写旧开关与旧版本号、控制台拒写旧键）；
providers 单测按 2.1.290 抓包核对 UA / SDK 版本 / 整串 beta / 版本指纹 / cch 金样本。

### 11.39 Playground 试用台 + 聊天客户端一键导入（2026-09-06，对照 new-api 操练场 / 聊天应用集成）

**问题**：DESIGN §9.3 用户侧 IA 里"Playground（聊天测试台）"一直空着。用户拿到 key 后想验证"这个模型
到底通不通、回得怎么样"只能去别的客户端配一遍；new-api 的操练场（`/console/playground`）与"令牌页一键
导入到 ChatGPT-Next-Web"两件事我们都没有。

**定案**：

- **数据面不开 CORS，Playground 走控制面同源中继** `POST /api/me/playground/chat`。原因：gateway 与 console
  分端口（`okapi all` 也是两个监听），浏览器直打 `/v1` 在 dev / compose / all 三种形态下全是跨域；给数据面加
  `CorsLayer` 等于对任意站点开放浏览器直调，且要多暴露一个"公网网关地址"配置给 SPA。中继在 console 进程内
  **直接调用 `gateway::chat::chat_completions` 处理器函数**（不是 HTTP 二跳）：同一个 `AppState`、同一把 key、
  鉴权 / 限流 / 计费 / 日志与真实调用逐字节一致——试用台看到的就是用户接 SDK 会看到的。中继只做两件事：
  强制 `stream: true`（非流式在同源长连接上没有意义，且流式才有首字体验）、请求体上限 1MB。IP 白名单、分组、
  模型可见性全部由 gateway 侧原有逻辑判定。
- **凭证**：用浏览器里那把登录 key（它本来就在打 `/api/me/*`）。§11.31 的"不读出登录 key"红线是针对**复制进
  配置文件 / 片段**的；在页内发一次请求不越线。产生的账单挂在 `web` key 上，用量日志里可见。
- **页面** `/portal/playground`（`features/playground/`）：左栏模型（`/api/pricing` 按本分组可用过滤，与接入
  指南同口径，可手输）+ 系统提示词 + temperature / max_tokens / top_p；右栏对话（用户 / 助手气泡、流式打字、
  停止按钮 = `AbortController`、失败显示 `error_code` 文案）；每条助手回复脚注 usage 与该请求的模型名。
  流式解析封装 `useChatStream`（`fetch` + `ReadableStream` 手切 SSE，不用 `EventSource`——它不支持 POST 与自定义头）。
  助手正文不引入 markdown 库（§1 冻结清单外的依赖），由 `features/playground/markdown.tsx` 自带的轻量渲染器
  处理（见下"2026-10-01 完善"）。
- **预设**：`{name, model, system, temperature, max_tokens, top_p}`。用户预设存 `localStorage['okapi.playground.<user_id>']`
  （与引导状态同一存法；试用台配置不值得一张表）。**站点预设**存 `settings.playground_presets`（数组），公开只读
  端点 `GET /api/playground/presets` 白名单字段 + 类型收口（同 `site_notices` 模式），页面一键导入为本地预设。
- **聊天客户端一键导入**（new-api "导入配置到聊天应用"的对应物，扩到本项目用户真在用的客户端）：密钥创建
  回执与接入指南"通用客户端"面板加"导入到…"按钮：cc-switch（`ccswitch://v1/import?resource=provider&app=
  claude|codex&name=&endpoint=&apiKey=` deep link，Claude 走不带 `/v1` 的基址、Codex 走带 `/v1`）、NextChat
  （`/#/?settings={"key","url"}` URL 导入）、Cherry Studio（`cherrystudio://providers/api-keys?v=1&data=<base64 JSON>`）。
  **只在明文回执处出现**（此刻明文本就在屏幕上，§11.31 同一规则）；指南其它入口用 `YOUR_API_KEY` 占位时按钮不显示。

- **2026-10-01 完善（纯前端，中继与预设协议不变）**：
  - **回复按 markdown 渲染**：围栏代码块（语言标签 + 一键复制）、行内代码、加粗 / 斜体、有序 / 无序列表、
    引用、表格、链接。全部输出 React 元素（文本由 React 转义，不用 `dangerouslySetInnerHTML`）；链接只放行
    `http(s)` / `mailto`（`javascript:` 不成链接，原样显示），新窗口并带 `noopener`。流式期间正文残缺：未闭合的
    围栏按"代码延续到末尾"渲染，下一块到达再续上。
  - **回复脚注**：除模型名与 usage 外加首字耗时（发出 → 第一个正文 / 推理增量）、输出速度（完成 token ÷ 首字之后耗时，
    < 50ms 不显示）、**估算费用**（`cost.ts`：与模型广场同一份价目 `modelPrice`，未缓存输入 × 输入价 + 缓存命中 × 缓存价
    + 输出 × 输出价；按次计费取单价；阶梯 / 自定义计价不显示）。界面写"约"，悬停说明个人系数 / 折扣 / 动态规则以用量日志
    实扣为准——估算是帮用户建立量级，不是账单。
  - **重新生成 / 重试**：丢掉最后一条用户消息之后的内容，用同一句话 + 当前参数再请求（失败的回复同入口）；失败的回复
    本就不进后续请求的历史。
  - **持久化**：对话按用户存 `sessionStorage`（离开去模型广场看价再回来不丢；关标签页即清，对话可能含敏感内容故不进
    `localStorage`；上限 60 条 / 40 万字符，流式途中离开的残缺回复恢复为"已结束"）；模型 / 系统提示词 / 采样参数按用户存
    `localStorage['okapi.playground.settings.<user_id>']`（存输入框原文，校验仍在页面做）。
  - **模型信息卡**：模型输入框下显示厂商、本分组价目、上下文与能力，并链到模型广场详情；目录里没有的模型（手输 / 缓存落后）
    提示"仍会按原样请求"。
  - **选用密钥（2026-10-01，试用台与站内模型 / 令牌联动）**：左栏顶部"使用的密钥"——默认"登录会话"，也可选自己名下
    的任一令牌。选中后请求按**该令牌**的分组、模型白名单、限额、过期与计费走（用量日志 / 额度记在它身上），模型候选
    收窄为「该令牌生效分组可见 ∩ 该令牌白名单」（生效分组 = 令牌自己钉的 `group_override`，否则账号分组；白名单与网关一致
    精确匹配、空数组 = 一个都不放行），换密钥时跟随的模型自动切到新候选的第一项（手输的目录外模型原样保留），目录里有但
    此令牌用不了的模型给出警告。估价、模型信息卡的倍率同样取该生效分组。
    **凭证走法**：浏览器只带 `X-Okapi-Playground-Key: <api_keys.id>`，明文不经浏览器——中继先用登录 key 鉴权拿到
    `user_id`，只放行同属该用户的令牌（别人的 / 不存在的 id 一律 404，不泄露存在性），用 `key_ciphertext`（与"复制完整
    Token"同一份 AES-GCM 加密副本，绑定 user_id + key_hash）在服务端解出明文，替换转交给数据面处理器的 `Authorization`
    （并丢弃 `x-api-key` / `x-goog-api-key`）。没存加密副本的旧令牌 409 `key_copy_not_saved`、站点没配主密钥 503
    `key_copy_unavailable`、头不是正整数 400；这些情况**不**回退成登录 key（否则用户以为在测被选令牌）。令牌是否停用 /
    过期 / 超限仍由数据面照常判定，试用台看到的就是 SDK 会看到的；前端把停用 / 过期 / 未存副本的令牌列出但置灰并写明原因。
    `GET /api/me/keys` 本就返回 `group_override` / `model_allowlist` / `status` / `copy_status` / 独立额度，前端据此推导，
    不新增接口。选择记在本机设置里；恢复时密钥列表还没回来则禁止发送（免得把该走选定令牌的请求悄悄走成登录会话），
    密钥已被删 / 停用 / 过期则回到登录会话并提示。
  - **工具调用（2026-10-01）**：模型流式返回的 `delta.tool_calls` 按 `index` 把分片的 `arguments` 拼成完整调用
    （`id` / `name` 只在缺失时采纳，有的上游每块重发；收尾给缺 id 的调用补稳定 id、丢掉没名字的空洞），
    每个调用一张**可折叠卡片**（与"推理过程"同为折叠展示）：折叠态只有函数名 + 单行参数预览 + 状态
    （生成中 / 待回填 / 已回填 / 未回填），展开是缩进后的参数 JSON（可复制）与返回结果。等结果的调用生成完后自动展开，
    回填完折叠，用户手动开合不被打断。为了让工具调用真能被触发与测试，左栏加折叠的"工具定义（可选）"——粘贴 OpenAI
    `tools` 数组（校验到不会让上游报形状错为止，非法时禁发并分语法 / 形状报错；随设置记在本机），并支持**回填结果让模型继续**：
    最后一条助手回复上填每个调用的返回结果，全部填完才能提交，续写请求不新增用户消息。
    **请求必须成对**（`messages.ts::toWireMessages`）：只有每个调用都已回填的那一轮才带 `tool_calls`（正文为空时 `content: null`）并紧跟
    各调用一条 `tool` 消息（`tool_call_id` 配对）；没回填就继续聊天的，那一轮退化为纯文本（无正文则略去），保证请求始终合法。
    重新生成对续写只重做续写；导出 Markdown 含工具名、参数与返回结果。
  - **其他**：空态三条示例问题（点击只填入输入框，不自动发送——发送要花钱）；导出对话为 Markdown；仅在用户贴着底部时
    跟随新内容，往上翻时出现"回到最新"；路由声明 `fitViewport`，对话区占满视口；窄屏配置栏默认收起、对话在前。

**验收**：`console_playground.rs`——中继：流式回 `text/event-stream` 且 SSE 逐块与直打 gateway 一致、记账落在同一把
key、非流式请求被强制为流式、无 key 401、超 1MB 413；`GET /api/playground/presets` 白名单收口（多余字段不出、
温度越界夹取、缺 name 的条目丢弃）。前端 `playground.spec.ts`（接口桩，SSE 桩逐块推送）：模型下拉只列本分组可用、
发送 → 流式逐字出现 → usage 脚注、停止按钮中断、预设保存 / 载入 / 站点预设导入、密钥回执上的三个导入链接形状；
选用密钥：`console_playground.rs`（计费落在被选令牌上、被选令牌白名单照常拦截、别人的令牌 404、无加密副本 409、缺主密钥 503、
头不合法 400 / 无登录 key 401）与前端用例（候选收窄、请求带密钥头、脚注标明所用密钥并按其分组估价、置灰原因、刷新恢复与失效回退、
列表未回来前禁止发送）；完善部分另有 markdown 渲染与链接安全（`javascript:` 不成链接、HTML 当文本）、代码 / 回复复制、首字耗时与估价、
重新生成与重试的请求历史、刷新恢复与清空、模型信息卡、示例问题不自动发送、导出内容、窄屏折叠与不横向溢出。

**渠道账号测试输出（2026-10-16）**：渠道列表「测试输出」→ `POST /admin/channels/{id}/try`（`channel.write` + 属主校验，
`{model, prompt?, key_id?}`）。同试用台的做法在进程内调用数据面处理器，只多一个 task-local 钉住
（`gateway::channel_test`）：候选只留这条渠道（指定账号时只留那把 key），池链换成渠道自己所在的池，不做模型级降级、
不读写会话粘性、不受「仅限真机」约束。Codex 订阅走 `/v1/responses`，其余走 chat。输出上限 512 tokens，
按管理员自己的令牌计费、记日志——不做免费：零收入记录会把渠道毛利拉成负数，触发负毛利熔断误伤同组用户。
停用渠道与冷却中的账号不在候选里，测不到（回 `no_available_channel`）；不在任何池的渠道直接 400 `channel_orphan`。

### 11.40 密钥用量折线图（2026-10-01，"密钥用量概览"抽屉）

**问题**：密钥列表里只有一条 7 天 Token 迷你折线，点开抽屉后只有"全部日期"的累计汇总，看不到这把密钥最近是涨是跌、
哪天有峰值、花了多少钱。

**定案**：

- **新接口 `GET /api/me/logs/series`**（`console/portal/usage_logs.rs::series`，与 `list` / `stat` 同模块）：参数 `scope` /
  `api_key_id`（同 `stat` 的归属过滤，`scope=user` 才能查名下其他密钥）、`days`（1–90，缺省 7，越界夹取）、`timezone`
  （IANA，缺省 UTC，由 PG `pg_timezone_names` 校验并给出当地"今天"，不用浏览器时钟、不依赖 ClickHouse）。
  **数据源与 `stat` / 列表完全相同**——PG 账本 + 同一条 `filtered` 谓词（所以归属、密钥过滤口径不会与汇总漂移），
  按窗口时区的自然日分组；窗口内**每天都有一行，没调用的日子由服务端补零**（前端不必猜时区）。
- **口径**：`requests` = 账本行数；`tokens` = 输入 + 输出（与列表迷你折线、`stat` 同一公式，缓存 / 推理不重复计）；
  `amount_micro` 只计已结算（status=20，退款行不计，同 `stat.amount_micro`）；`errors` 与 `stat.errors` 同一判定。
  默认 UTC，因此 7 天 Token 与列表迷你折线逐日相等（测试里断言）。
- **前端**（`portal-keys/KeyUsageSeries.tsx`，挂在 `KeyUsageDrawer` 顶部，复用 `TimeChart`）：近 7 / 30 天切换；
  Token / 请求数 / 消费金额三个读数既是合计也是图的指标页签；折线下给日均与峰值日；注明统计时区与"金额不含退款"。
  **按需加载**：列表本身不请求序列，打开抽屉才请求，切指标不重取、切窗口才重取。失败给"趋势暂不可用 + 重试"（汇总不受影响），
  旧后端 / 异常形状视为不可用而不是画一条全零平线；全零窗口明说"近 N 天没有调用记录"。
- **验收**：`console_portal_pages` 里 `key_usage_series_is_owned_zero_filled_and_matches_the_trend`——逐日补零、
  退款计 token 不计金额、失败计错误、挂在本人密钥上的外人账本行不漏入、别人的密钥 id 全零、30 天 / 90 天窗口边界与夹取、
  参数非法 400、无凭证 401、与 `/api/me/keys` 的 `usage_trend` 七天 Token 一致；前端 `key-usage.spec.ts`
  （按需请求与参数、指标 / 窗口切换、全零 / 失败重试 / 异常响应、窄屏与英文不撑宽）。

### 11.41 出口代理：代理成为一等资源，渠道按账号绑定出口（2026-10-06，推翻 §11.30 的"不吸收代理池"）

**问题**：§11.30 只给了渠道级一个 `settings.proxy_url` 字符串。站长把自己的订阅账号（§11.38）接进来以后，
出口 IP 成了账号风控的一部分：多个账号要分散在多个静态 IP 上、一个账号要始终从同一个 IP 出去、代理挂了要能看见、
服务器在受限网络时所有上游都要走代理。逐渠道手填 URL 表达不了「一组代理」「一号一 IP」「挂了等恢复」，
代理密码还明文躺在 settings 里随渠道列表下发。§1.4 / 对照表里"不吸收代理池全家桶"的前提是订阅转售模式已放弃，
但自用订阅（§11.38）同样需要按账号固定出口，所以这里推翻那条结论，只做出口本身，不做节点测速市场、IP 采购之类。

**定案**：

- **数据模型**（迁移 0037）：`proxies`（完整 URL 与凭证同一 AES-GCM 信封 `url_ciphertext`，另存 scheme/host/port/username
  作展示与筛选；`status` 1 启用 / 2 停用；`max_keys` 容量；被动熔断三列；最近一次测试的出口 IP / 国家 / 延迟）、
  `proxy_groups`（`mode` = `pinned` 固定分配 / `rotate` 轮换）、`proxy_group_members`（priority / weight）。
  渠道绑定落 `channels.egress_mode / egress_proxy_id / egress_group_code` 三列（CHECK 约束保证形状；NULL = 继承），
  全局默认出口是 settings 键 `egress_default`（只能经 `PUT /admin/egress/default` 写，通用设置端点拒绝它）。
  固定分配的结果落 `channel_keys.egress_proxy_id`——分配的单位是 **key（= 一个上游账号）**，不是渠道。
- **为什么不绑在渠道池上**：渠道与池是多对多（`pool_channels`），按池绑出口，同一个账号从 vip 池进来走 A、从 default
  池进来走 B，正是风控最敏感的「一个账号多个 IP」；池回答的是「谁能用」，出口回答的是「这个账号在上游眼里从哪来」。
  而且 OAuth 刷新、批任务 / 视频回源、余额查询这些后台路径根本没有池的上下文。按池批量换出口 = 在渠道列表选中池内渠道后
  `POST /admin/channels/batch {action:"set_egress"}`。
- **有效出口只有一处口径**：视图 `channel_egress`（渠道绑定 → 全局默认 → 直连）+ 函数 `egress_pick(channel, key,
  healthy_only)`。全局默认指向的代理 / 组缺失时 mode 仍是 proxy/group 而 id 为空——**解析不出代理就不可调度，绝不退回直连**。
  数据面 `healthy_only = true`（熔断中的不用）；控制面 `false`（固定出口熔断中照样用它，宁可失败也不换 IP）。手动停用的任何时候都不用。
- **数据面**：`candidates_for_model` 在同一条 SQL 里 `CROSS JOIN LATERAL egress_pick(..)` 初抽一个，并对轮换组带出健康成员表；
  解析不出的候选在 SQL 里就被滤掉。chat 的候选有 5s 进程缓存，所以轮换组在 `CandidateIter::next`（每次真正发出前）
  按 priority 分层 + 层内 weight 指数时钟重抽，不会一个 TTL 内钉死一个出口。Responses WebSocket 会话按首轮的代理 id 固定，
  后续轮次即使是轮换组也不换出口。custom_pass、视频回源同样经 `egress_pick`。
- **固定分配 = 全量对账**：任何改变绑定 / 组员 / 容量 / 全局默认的写操作，在同一事务、同一把 advisory 锁下跑
  `egress::reconcile`——释放「渠道已删 / 有效出口不再是 pinned 组 / 代理已不是组员」的分配，再给排队的 key 分配：
  启用且未满的成员里健康优先 → 已分配最少 → priority → id。**从不因为熔断或停用而改分**（默认等恢复，不换 IP）；
  熔断中的成员仍可分到新 key（它会恢复）。容量调小不驱逐已有分配。全量而不是按变更推算受影响的 key：哪条写路径漏了，
  下一次写就自愈。复制渠道连 key 的分配一起带过去（同一份凭证 = 同一个账号）。
- **OAuth 登录**：换码前就按待落的绑定选出口（`pick_for_new_key`），固定分配组当场选定代理，建渠道时以
  `egress_preassigned` 落库——账号第一次访问上游用的 IP 就是它以后的 IP。重新授权沿用这把 key 现在的出口。
- **所有出站路径都走出口**（「绑了代理就不能有直连旁路」）：推理（chat / responses / embeddings / images / audio / videos /
  custom_pass）、OpenAI Realtime WebSocket（原先用 tokio-tungstenite 直连，§11.30 列为 backlog；改走 `responses_ws::connect_raw`，
  与 Responses WS 同一套经 `HttpPool` 的握手）、OAuth 换码 / 刷新（数据面与 worker）、订阅额度轮询、测活、拉模型、余额查询。
  控制面统一 `egress::resolve_for_key`，解析不出 → 409 `egress_unavailable`。`Outbound::from_settings` 不再读 settings
  里的代理，必须由调用方传入解析结果——刻意不留「从 settings 读代理」的捷径。
  **唯一例外**：持久化图片任务的「复制结果 URL」（`image_store::fetch`，可选）仍直连——它下载的是不带凭证的 CDN 链接，
  靠本机解析并钉住 IP（`resolve_to_addrs`）防 SSRF，经代理会由代理去解析域名，这层防护就没了。
- **失败归因**：新增 `UpstreamError::Unreachable { timed_out }`——reqwest 的连接阶段错误（TCP / TLS / 代理隧道 / 连接超时，
  `is_connect()`）。对外与 `Connect`（超时则与 `Timeout`）同码同状态；单独成类是因为 `Connect` 还承载凭证解析等合成原因。
  它映射成 `KeyFailure::Unreachable`：**不动 key**（请求没送到上游，凭证无从判断）。走了代理时再分两种
  （2026-10-06 真实代理复核后改，见下）：错误链能确定坏在**代理这一跳**的（`proxy_hop`：连不上代理——TCP / DNS，
  隧道与 SOCKS 包成 "failed to create underlying connection"、http 上游不建隧道时直接是 "tcp connect error"；
  代理拒绝认证——407、SOCKS5 凭证不被接受）记到代理的被动熔断上：连续 3 次进冷却，30s 起按轮翻倍、封顶 10 分钟；
  冷却中迟到的失败不续冷却；到期即半开放行（不依赖 worker 复位），成功清零（同 `key_health` 的本地标记，健康请求零
  额外 IO）。**分不清是代理还是目标的**（隧道 / SOCKS 握手中途断开、代理报目标不可达、目标 TLS 握手失败、连接超时）
  不直接计数，由网关后台经同一代理请求后台探测用的地址核实一次（同一代理 60s 内一次）：探不通即确认是代理坏了，
  直接熔断（`mark_failure` 的 `confirmed`）；探得通说明是这条渠道的目标连不上，代理不背锅。后台探测关掉时也不核实。
  熔断那一刻失效路由缓存，后续请求立刻绕开它（不等 5s 候选缓存过期）。控制台「测试」成功即视为人工确认恢复。
  hyper-util 的隧道 / SOCKS 错误类型不对外公开，只能按错误文本识别，`error_tests.rs` 用真连接把这些文本钉住。
  **为什么要分**：很多代理软件把「目标连不上」报成直接断开，和「代理坏了」看起来一样；全部记到代理上时，
  一个上游挂掉（或 api_base 写错）连续 3 次就会熔断共用的代理，同一代理上的健康渠道一起 503——全局默认出口是
  代理时就是整站（pproxy 真实复现过）。
- **管理面**：`/admin/proxies`（CRUD、`/{id}/test`、保存前 `/test`）、`/admin/proxy-groups`（CRUD、`/{code}/assignments`
  一览与手动改分，目标满了 409 `proxy_full`）、`/admin/egress/default`、`/admin/channels/{id}/egress`。权限沿用
  `channel.read / channel.write` 并继承 own/all 属主范围：own 范围只看得见、绑得上自己的代理与组（否则能借别人的出口、
  看到别人的代理密码）；全局默认要 all 范围。被渠道直接绑定或是全局默认的代理 / 组删除 409；删除固定分配组的成员代理会改分。
  测试缺省请求 Cloudflare `/cdn-cgi/trace`（一次拿到出口 IP 与国家），探测地址过 SSRF 闸，代理自身不过（同 §11.30）。
  `settings.proxy_url` 写入一律 400（旧前端写进来只会被静默忽略、悄悄直连）。
- **迁移**：旧 `settings.proxy_url` 按 URL 去重成 `proxies` 行（明文存放，`okapi seal-credentials` 一并封装），渠道回填为
  「单个代理」绑定，属主随渠道（用它的渠道属主一致时）；空值清掉；解析不了的非空旧值此前每个请求都失败，迁移后没人再读它会变成直连，
  所以停用该渠道、保留原值待人工处理。
- **HttpPool**：代理 client 按 URL 缓存，改为闲置 15 分钟淘汰（新建 client 时顺手清），改密码 / 删代理不再留下永不释放的连接池。
- **前端**：「出口代理」页（代理 / 代理组两个页签、测试、分配明细与手动改分）；全局默认出口与后台探测是站点级配置，放在系统设置的
  「出口代理」页签（`/admin/settings?tab=egress`，出口代理页页头直达；设置页页签随之进 URL，高级设置里这两个键给「前往设置」）；渠道抽屉「接入」页签的出口选择器
  （新建随建渠道提交、OAuth 登录换码前生效；编辑单独保存并显示每把 key 的固定分配）；渠道列表的显式出口徽章与批量「设置出口」；
  路由诊断新增 `egress_cooling / egress_unassigned / egress_unavailable` 三个淘汰原因。

- **二期（同日，迁移 0038）**：
  - **后台探测**：worker `egress_probe` 按 `settings.egress_probe_policy`（缺省开启、10 分钟、Cloudflare trace，
    写入时校验取值域并过 SSRF 闸）定时经每个启用中的代理请求探测地址，刷新出口 IP / 国家 / 延迟；多实例时每轮由
    Redis 租约 `egress:probe:round` 选一个执行。**定时探测只记事实、不碰熔断**——探测地址不是上游，「能到 Cloudflare」
    证明不了「能到上游」（同一地址另被网关用来核实可疑代理，见上「失败归因」）。出口 IP 与上次不同时记 `previous_exit_ip / exit_ip_changed_at` 并发通知事件 `egress_ip_changed`
    （静态代理悄悄换 IP = 固定分配在它上面的账号全换了 IP）；有渠道在用（直接绑定、固定分配、经组或全局默认可达）的代理
    探测失败发 `egress_down`，没人用的不吵。两个事件走既有通知多路（webhook / 邮件、订阅过滤、频率闸）。控制台手动测试
    同样识别 IP 变化（成功仍清熔断，属人工确认）。【2026-10-19】`egress_down` 改为连续两轮探不通才发（Redis
    `egress:probe:fail:{id}`，三个探测间隔内有效，通了即清）：住宅代理偶尔一轮探不通很常见，线上出现过一轮两个代理不通、
    下一轮全好的情况，次次通知会淹掉真故障。每次失败都打一行日志，带代理 id、名称、错误码与连续轮数（原先只有个数，事后查不出是谁）。
  - **批量导入** `POST /admin/proxies/import`：每行一个，认完整 URL 与代理商常见的 `host:port:user:pass`（第二段是端口；
    第四段起都算密码，凭证按原文百分号编码，可含 `@ :`）、`user:pass@host:port`、`host:port`；缺省协议 socks5h；
    按（协议, 主机, 端口, 用户名）与已有（own 范围只比自己的）及同批查重；统一容量 / 并发 / 名称前缀；可选直接加进代理组
    （同事务对账）。回执逐行给出新建与跳过原因（`duplicate` / `invalid`），一次最多 1000 行。
  - **单代理并发上限** `proxies.max_concurrency`：`ChannelPermit` 一次准入同时占 key 租约与代理租约（`conc:px:{id}:v1`，
    与 key 租约同一套可续租成员租约），任一满了就当「渠道忙」改投下一候选（不耗重试预算、不动凭证健康），已占的那份**当场
    等退回完成再返回**，不会让紧接着的准入误以为被占；续租任一失败即整体失效。经 `account_control::execute` 的 HTTP 路径、
    Responses WS、token 计数自动生效，Realtime 与 custom_pass 显式带上。已知局限：轮换组某成员满了，这次尝试按渠道忙
    跳过，不在请求内换同组其它成员（下一次尝试会重抽）。
  - **请求诊断**记下每次尝试走的出口（`attempts[].egress_proxy_id`）；管理端日志详情显示代理名。门户日志的诊断白名单
    （`diagnostics::public`）不含 attempts，终端用户看不到。

**验收**：`egress_proxies.rs`（地址校验 / 封信封 / 只回掩码；绑定的代理真正经手且停用后 503 而非直连；固定分配一号一代理、
容量排队与放宽补分、停用不换 IP、移出组改分、手动改分的 `proxy_full` / `proxy_not_in_group`；轮换组分流；死代理只熔断代理不动 key、
换地址即恢复；全局默认作用于继承的渠道、删除保护；own 范围隔离）；`gateway_realtime` 的 Realtime 上游 WS 经代理握手；
`gateway_outbound`（绑定的代理经手、残留的 `settings.proxy_url` 不再生效）；`gateway_oauth_channels`（刷新与重新授权经绑定的代理）；
`console_manage`（`settings.proxy_url` 400）；store / providers 单测（绑定形状、分配算法、熔断不可用即错、URL 解析与掩码、
闲置淘汰、探测解析）；前端 `egress.spec.ts`。二期：`egress_proxies.rs` 的并发上限跨渠道共享、批量导入（代理商格式 / 查重 /
入组）、诊断记录出口、后台探测（IP 变化与在用代理不可达告警、只记事实不进熔断）；`channel_permit` 单测（代理上限跨 key
共享、满了退回 key 租约）；导入行解析与探测策略单测；前端导入 / 探测设置 / IP 变化标记用例。
复核（2026-10-06）：用第三方代理软件 pproxy 实测 http / socks5 / socks5h（含带 `@ : /` 的密码）的「测试」、
代理商格式导入后认证、网关经代理出站、代理挂了不改走直连与恢复；据此修正失败归因并补
`tunnel_failures_are_verified_before_tripping_a_shared_proxy`（上游挂了不连累共用代理、代理坏了核实后直接熔断）
与 providers `proxy_hop_markers`（钉住错误文本）。

### 11.42 Claude Code 外形的 TLS 握手与会话键（2026-10-07，对照 Sub2API / 9Router）

**问题**：请求头、请求体、cch 与版本指纹已与真机逐字一致（§11.38 之后的 2.1.293 校对），但连接层还是
reqwest + rustls：ClientHello 的 JA4 是 `t13d1011h2_61a7ad8aa9b6_0d308c48d2a3`，ALPN 带 h2、实际走 HTTP/2；
真机（Bun 内置 BoringSSL）是 `t13d1713h1_5b57614c22b0_6a3d802a7139`、只说 http/1.1。头和体再像，握手一眼就能分开。
另外 L2 会话粘性不认 Claude Code 自报的会话 ID，只按前两条消息哈希：开场相同的会话撞键、压缩上下文后同一会话换键。

**定案**：

- **仅限真机（2026-10-16）**：`client_profile` 加 `native_only: true` 后，这条渠道只收真实 Claude Code 请求。
  识别复用 auto 模式的判定（`profiles::is_native_claude_code`：CLI 形状的 `metadata.user_id`，加 `claude-cli/` UA
  或计费归因块），只在 `/v1/messages` 入口算一次；其它入口一律不算真机。选路时非真机请求跳过这类渠道，
  由同池其它渠道与降级池承接；被它筛空回 403 `claude_code_client_required`，也触发模型级降级。
  `count_tokens` 不带 metadata，只看 UA，不收时退本地估算。这是选路规则而非鉴权：照抄形状的客户端能通过，
  挡的是普通客户端误用订阅账号。对照 Sub2API 的分组 `claude_code_only` + 降级分组：这里按渠道设，
  降级沿用池链，不另设降级分组。
- **TLS**（`okapi_providers::client_tls`）：渠道配了 `extensions.client_profile = claude-code`（任何模式——
  auto / passthrough 转发的是真机请求，连接也该像真机）时，`HttpPool::send` 改走 BoringSSL 连接器 + hyper
  HTTP/1.1 连接池；其余渠道照旧 reqwest。请求仍由 reqwest 构造，转成 `http::Request` 发送，响应转回
  `reqwest::Response`，下游流式解析与错误处理不变。参数按 2.1.293 第一方抓包：14 个 TLS 1.2 套件（含 CBC
  老套件）、组 `X25519MLKEM768:X25519:P-256:P-384`、ALPN 只有 http/1.1、开 OCSP / SCT；扩展顺序与签名算法
  是 BoringSSL 原生值，无 GREASE。JA3 / JA4 与真机逐字相同，单测在本地截下 ClientHello 逐项比对。
  以上是 `/v1/messages` 与 count_tokens 那套（`Shape::Messages`）。
- **账号接口**（`Shape::Account`）：真机的换码、刷新（`platform.claude.com/v1/oauth/token`）与 `/api/...` 走 axios，
  握手是另一套——JA4 `t13d181000_5d04281c6031_78e6aca7449b`：15 个 TLS 1.2 套件（RSA 在 ECDSA 前、多一个
  `ECDHE-RSA-AES128-SHA256`），无 ALPN / OCSP / SCT。Claude 订阅的换码、刷新与用量查询（`oauth::anthropic_max::send_account`）
  一律走它（不看渠道扩展，这三类请求只有真机 CLI 会发），头照抓包：`Accept: application/json, text/plain, */*` 打头，
  换码 / 刷新 `Content-Type` + `User-Agent: axios/1.15.2`，用量 `Authorization` + `anthropic-beta` + `User-Agent: claude-code/<版本>`，
  然后 `Content-Length`、`Accept-Encoding: gzip, compress, deflate, br`、`Host`、`Connection: close`（axios 每次新开连接）。
  刷新请求体照 CLI 源码：`grant_type, refresh_token, client_id, scope`，总是申请含 `user:plugins` 的 `REFRESH_SCOPE`
  （`expires_in` 只出现在环境变量登录路径，不带）。被拒 `invalid_scope` 时只在凭证记下的已授 scope（token 响应的
  `scope`，存进 `OAuthCredential.scope`）确实不含 `user:plugins` 时退回原 scope 重试一次；已授过 plugins 的不降级，
  这次刷新直接失败（上游误报不该让新 token 永久丢掉 plugins）。没记录 scope 的旧凭证按授权早于 plugins 的 scope 退回。
- **`/v1/messages` 的头顺序与连接头**：真机（Bun fetch）的顺序是 `Accept`、`Authorization`、`Content-Type`、`User-Agent`、
  `X-Claude-Code-Session-Id`、`X-Stainless-*`（字母序）、`anthropic-*`、`x-app`、`x-claude-code-*`、`x-client-request-id`、
  `Connection: keep-alive`、`Host`、`Accept-Encoding: gzip, deflate, br, zstd`、`Content-Length`（主请求、起标题请求、sdk-cli
  三份抓包一致）。`client_tls` 在发送前补上缺的连接头、显式写入 `Host` / `Content-Length`（免得 hyper 追加到末尾），
  再按 `MESSAGES_ORDER` 重排；渠道额外头等表外的头排在 `x-client-request-id` 之后。
- **响应解压**：既然声明了压缩，上游就可能压缩，SSE 也不例外。`client_tls` 按 `Content-Encoding`
  （gzip / deflate(zlib) / br / zstd，`async-compression`）流式解压后去掉 `Content-Encoding` / `Content-Length`，
  下游拿到原文；上游只发出一个事件时下游就能读到它；总时限的超时照样以 `TimedOut` 透出。两套握手都经过这一层。
- **头名大小写**：hyper 写 HTTP/1 头名一律小写，真机按调用方写法原样发（`Content-Type`、`X-Stainless-OS` 与
  `anthropic-version`、`x-app` 并存）。hyper 不开放客户端指定拼写，于是在连接层改写：请求头部逐字节过一遍，
  头名按抓包表（`client_tls::WIRE_NAMES`）换回原拼写，只改大小写、长度不变；请求体按 Content-Length 原样放过，
  认不出边界（分块编码）的连接此后不再改写。两套握手都经过这一层。
- **出口代理**：连接器自建隧道（http / https CONNECT、socks5 / socks5h 含用户名密码），按代理 URL 缓存连接池。
  失败分类与 reqwest 路径一致：连不上代理、代理拒绝认证 → 代理这一跳（进 §11.41 被动熔断）；代理报目标不可达、
  目标握手失败 → 分不清，交给网关核实。总时限与 reqwest `timeout()` 同义，覆盖到响应体读完（超时报 `TimedOut`）。
- **会话键**（`sched_redis::session_hash`）：优先 `x-claude-code-session-id` → Anthropic 请求体 `metadata.user_id`
  里的 session（新版 JSON / 旧版 `_session_<uuid>`）→ `session_id` / `x-session-id` → 前两条消息哈希。
- **上游会话 id 按下游用户隔开**：客户端不带 `x-claude-code-session-id` 时，模拟出的 `metadata.user_id.session_id`
  由「装机 id（渠道 key）+ 下游用户 id + 首条用户消息」派生（`RequestContext::session_scope`）。此前不含用户：同一渠道 key 下
  两个用户开场白相同就会落进同一个上游会话（内容不串——Messages 无服务端会话状态，只是标签相同）。
- **构建**：BoringSSL 由 `boring-sys` 源码编译，需要 cmake / make / clang / libclang / git（Dockerfile 构建阶段已装、
  已在 `rust:1-slim-bookworm` 实测；GitHub ubuntu-24.04 runner 自带）。
- **证书校验不放松**：`SSL_VERIFY_PEER` + 主机名校验 + SNI，根证书用 webpki 的 Mozilla 集。`boring-sys` 自带的两个放松
  补丁（`relax-cert-validation`：RSA keyUsage 不符降为非致命；`allow-crl-extensions-bad-version`：容忍证书版本号）
  都挂在同名 cargo feature 后面，boring-sys 无默认 feature、我们也不开，所以都不进构建；唯一无条件打的是后量子补丁。
  升级 `boring` 时复核这两个 feature 仍是默认关、且没有新的无条件放松补丁。

**不照搬的**：Sub2API 去掉 cch（依据是经 `ANTHROPIC_BASE_URL` 接入时 CLI 不发，直连官方时一直在发）、它的 TLS
模板是 Node 24（与 Bun 不同）、按 GitHub 发版每小时自动改版本号（2.1.293 的起标题请求换了模型和 beta，只改版本号
会发出真机不存在的组合）；9Router 的 sha256 假 cch / 随机 build 段、工具名加 `_ide` 后缀与诱饵工具、压缩工具输出。

**验收**：`client_tls_tests.rs`（两套 ClientHello 与抓包逐项一致；头名拼写与顺序（含同一连接连发、任意切分写入）；四种压缩的解压、压缩 SSE 边到边解、解压路径的总时限；直连 / HTTP CONNECT / socks5 / socks5h 真实 TLS 往返与连接复用；
五类连接失败的 proxy_hop 判定；总时限覆盖响应体；明文 http 目标）；`anthropic_max` 账号请求的原始头逐行对照抓包；`session_hash_tests`、`client_session_tests`；
真实订阅冒烟 `claude_code_live` 3 例在新连接上通过。

### 11.43 运维监控面板（2026-10-09，后台「系统 → 运维监控」）

**问题**：站长看不到机器和中间件的状态。`/admin/diagnose` 只有「通 / 不通」，CPU、内存、磁盘要上服务器敲命令，
PG 连接打满、Redis 逼近上限、ClickHouse 吃满磁盘都要等出事才知道；WARN / ERROR 只在容器 stdout 里，多进程部署时散在各处。

**定案**（只读；会改数据的动作仍在「运维操作」页）：

- **服务器压力**（`okapi::ops::host`）：读 Linux `/proc`（stat / meminfo / loadavg / net/dev / self/status）与 `statvfs("/")`（rustix，
  项目禁 unsafe）。容器里 CPU、内存、负载是宿主机的，网卡是容器网络命名空间的；非 Linux 各项为空，面板显示「不支持」。
  CPU 与网卡速率要两次读数：实时接口隔 0.5 秒读两次，采样任务用上一分钟的读数。
- **中间件占用**（`okapi::ops::probes`）：PG（连接 / 上限、执行中、事务空闲、库大小、缓存命中、最长查询、本进程池、最大的表——分区父表把分区大小加回）、
  Redis（`INFO`：内存 / 上限、碎片率、客户端、每秒命令、命中率、淘汰、键数、持久化）、ClickHouse（`system.metrics` / `asynchronous_metrics` /
  `disks` / `parts`）、NATS（连接状态、收发计数、JetStream 账户与流）。每项独立 3 秒超时，挂一个不拖累其余；运行时查询，不进 `.sqlx`。
- **趋势**：worker 的 `ops_sampler` 每分钟采一个点 `RPUSH ops:samples`，`LTRIM` 保留 1440 点（24 小时）。多副本用 `SET NX EX 50` 租约，每分钟只采一次。
- **告警日志**（`okapi::ops::logbuf`）：tracing 层只收 WARN / ERROR，进程内环形缓冲 + 每 2 秒批量 `LPUSH ops:logs`（保留 2000 条，每次写入续期 7 天 TTL，带 node / role）。
  服务角色启动时各开一条独立 Redis 连接写日志；写失败只记 debug、整批放回待写队列等恢复后补写（仍按 2000 条上限丢最旧），
  不会回到本层形成回路；Redis 不可达时接口回退本进程缓冲并提示。凭证类字段（`api_key` / `token` / `password` / `secret` /
  `credential` / `authorization` / `cookie` 及 `*_token` 等后缀）的值写成 `[redacted]`——这里比 stdout 受众宽（共享 Redis +
  `settings.read`），单用户模式首启的 root key 就是 WARN 级带 `api_key` 打印的，只该出现在 stdout。
- **接口**：`GET /admin/monitor/overview | history?hours=1..24 | logs?level=error&q=`，权限 `settings.read`（主机与中间件内部状态与系统设置同级）。
- **前端**：`/admin/monitor` 三个页签（实时概况 / 趋势 / 告警日志），可选 10 / 30 秒自动刷新；占用条按 75% / 90% 分「正常 / 偏高 / 告急」，状态有文字不只靠颜色；
  趋势图字节类纵轴按窗口最大值换算 KB / MB / GB。e2e：`frontend/e2e/monitor.spec.ts`。

### 11.44 评审轮次的行为变更（2026-10-10）

- **入池只有全站范围能做**：池是全站共享的选路单元、没有属主。`channel.write.own` 的管理员能把自己的渠道挂进 default
  （或付费分组的池、带最高优先级覆盖），几秒后全站请求就路由到它的 `api_base`。现在 `POST /admin/channels/{id}/pools`
  与建渠道（控制台 / OAuth / MCP）对 own 范围：显式带池 → 403 `pools_require_all_scope`，不带 → 建成孤儿，由全站管理员审过再入池；
  前端对 own 范围隐藏池编辑器并提示。复制渠道沿用源渠道已审过的成员关系（复制体缺省停用），不在此限。
- **web 会话键同槽**：sid 改为 `<user_id>.<随机串>`，三把键 `sess:{uid}:web:<sid>` / `sess:{uid}:idx` / `sess:{uid}:meta:<sid>`
  同一 hash-tag，登记 / 校验 / 吊销的 Lua 在 Redis Cluster 下不再 CROSSSLOT。旧格式 cookie 全部失效、需重新登录（开发阶段不做兼容）。
  跨槽批量读（`auth:key:*`+`auth:ver`、`lat:ck:*`、`ch:test:*`/`ch:balance:*`）改为管道逐条 GET。
- **计数器原子带 TTL**：分组 / 模型 / key 固定窗限流与 spend / tok / usd 累加器统一走 INCRBY + 补 EXPIRE 的单脚本，
  丢一次 EXPIRE 不再留下永不过期的旧桶。Responses WS 连接租约改用 Redis `TIME`（与 `ws_lease_acquire` 同口径）。
- **流内错误保留类型**：Anthropic `error.type`（直通与 OpenAI 转换两条路）和 Gemini 错误帧的 `code` / `status` 映射回同义 HTTP 状态
  （529 / 429 / 500 / 503 …），重试矩阵与 key 冷却才能分流；认不出的仍按断流。Chat 转换流遇到解析不了的 data 行报 `chat_chunk_json`，
  不再当空对象吞掉一段文本；Gemini 请求里 chat 装不下的 part（`executableCode` / `codeExecutionResult`、model 里的媒体）报 400。
- **写入校验**：`retention_months` 只收 0..=1200 的整数（清理任务按 bigint 读，坏值会让它每轮报错）；倍率列加 `>= 0` CHECK
  （迁移 0004）；`override_kind` 只能是 `ratio` / `absolute`、`tier_ratios` 只能是对象或 NULL（迁移 0005，同样 `NOT VALID`）；门户用量明细的 jsonb 读数只认 JSON 整数，脏值按未观测，不让整页查询报错。前端兑换码 / 规则 / 保留期表单写错拦下提交，
  不再 NaN → null / undefined 悄悄改语义；生成兑换码按钮只对有 `user.balance_adjust` 的管理员显示。
- **保留策略的 DEFAULT 分区**：月分区只提前建下个月的，首月数据全落在三张分区表的 DEFAULT 分区，保留任务对它按
  `ORDER BY created_at, <主键> LIMIT 1000` 分批清理；迁移 0005 在这三个 DEFAULT 分区上建 `(created_at, 主键)` 索引（父表上没有以
  `created_at` 打头的索引），否则每批都是整表扫描 + 排序，数据量大了批批撞 10s 语句超时、永远清不动。只建在 DEFAULT 分区上，
  月分区的写入路径不多维护索引。0005 同时删掉 `users.aff_code` 上与 `users_aff_code_key` 重复的部分唯一索引。
  迁移门锁（`pg_try_advisory_lock` 轮询排队）等待超过 1 分钟每分钟记一条告警，超过 30 分钟报 `migration_gate_timeout`，
  不再无声地永远挂在启动里。
- **第四轮评审后补（计费上限 / 转换 / 入口一致性）**：
  - **缺省输出上限必须写得进请求**：`bound_default_output` 把 `generationConfig: null`（或 `generation_config: null`）视同缺席，
    上限写进客户端用的那种拼写的配置对象，不并排再造一个；此前 Gemini 臂在 `generationConfig: null` 上取不到对象就原样放行，
    预扣封顶 32768 而上游照模型 max_output 生成，余额被透支。
  - **转换不静默丢内容**：Anthropic → OpenAI 兼容上游时，`tool_result` 里的 image / document 块报 400
    `unsupported_content:tool_result.<类型>`（chat 的 tool 消息只装得下文本，丢掉后模型在看不到截图的情况下照常作答）；
    Gemini → OpenAI 时同一条 user content 里 functionResponse 的 tool 消息排在文本之前（上游要求带 tool_calls 的 assistant 消息后面
    紧跟各个 tool 应答）；Gemini 响应 `MAX_TOKENS` / `SAFETY…` 优先于 `tool_calls` 映射成 `length` / `content_filter`
    （截断的工具参数可能是残缺 JSON，客户端见到 `tool_calls` 会照着执行）。
  - **图片流式与非流式同口径**：候选渠道只是准入被拒（并发满 / 额度挡下）时换下一个渠道，全部被拒回 503 `no_available_channel`；
    此前流式路径直接 502 放弃。
  - **资金入口同一条不变量**：人工调账（`POST /admin/users/{id}/credit` 与 MCP `user_adjust_balance`）金额须在 ±2^53−1 内，越界 400
    `amount_micro`；套餐绑定的分组须已发布进价簿（409 `group_not_published`，与另两处设组入口同一道闸）。
  - **其余**：MCP `usage_stats` 的 group 维度改用视图里真实的 `group_code` 列（此前用不存在的 `group`，每次都查询报错）；
    Bedrock 流内异常帧中能对应 HTTP 状态的（`throttlingException` 等 → 429，`serviceUnavailableException` → 503，
    `internalServerException` → 500，`modelTimeoutException` → 408）按 `Status` 报，key 冷却与 retry-after 对流中限流才生效。
- **第五轮评审后补（store 写路径一致性）**：
  - **计价模式互切清掉另一种模式的列**：`upsert_model_per_call(_in)` 把 `tier_expr` 置空、`upsert_model_tiered` 把
    `per_call_price_micro` 置空，与 `upsert_model_ratio_in` / `model_config::save` 同口径——不看模式的对外定价清单、MCP 会把这两列
    原样列出来，旧阶梯表还会在下次误切 tiered 时复活。
  - **配额耗尽冷却到「次日 0 点（UTC）」**：连接池的会话时区是本机时区，`date_trunc('day', now() + interval '1 day')` 落在本地午夜
    （偏出时区偏移那么多小时），与文档和 `spend:ck:*` 的 UTC 日对不上；现在先换成 UTC 的无时区时间再截断 / 加一天。
  - **复制渠道带上 key 级护栏**：`rpm_limit` / `daily_spend_cap_micro` / `model_subset` 一并复制（此前只拷 6 列，克隆体对同一个上游账号
    变成「不限」）；人工封禁(5) / 凭证失效(6) 只能人工恢复，复制后保持原状态与 `last_error`，不因启用复制体复活；
    冷却 / 限流 / 配额这些运行态从 active 起步。
- **第六轮评审后补（部署模板 / 迁移 / 下线收尾 / 出站校验）**：
  - **nginx 模板与网关路由表对齐**：模板此前只把 `/v1/`、`/pass/` 转给网关，Gemini 的 `/v1beta/` 与无前缀的 `/images/` 任务别名落进
    `location /`，客户端拿到控制面 SPA 的 HTML 壳；server 级 `client_max_body_size 32m` 把网关明确放到 128MB 的
    `/v1/images/batches` 在反代就 413 掉（现在是精确匹配的专段 128m，其余入口仍 32m）；默认 combined 日志格式把 Gemini 的
    `?key=<API key>` 写进访问日志（网关自己特意只记路径）——现在用 `okapi_redacted` 格式把 key 参数值抹成 `***`。
    `guard-deploy-manifests.py` 按 `docs/api-surface.json`、路由里的 `DefaultBodyLimit` 与日志格式核对这三条，模板再漂移 CI 就红。
    出错请求在 nginx error_log 里的 `request:` 行仍带完整查询串，要彻底避免需客户端改用 `x-goog-api-key` 头。
    线上的 nginx 是另一份（`/etc/nginx/snippets/okapi-gateway.conf`）：`/v1beta`、`/images` 早就补上，批量上传的 128m 专段与日志脱敏没有。
  - **守卫的盲区**：`guard-i18n-keys.py` 此前只认命名空间的直接子键、且正则不匹配带点的 key，`t('admin:modelMeta.xxx')` 这类
    70 处嵌套调用整体逃过校验——现在由 `scripts/locale-keys.mjs` 让 Node 对前端实际装载的资源求值（含 spread 与
    `withModelEditorZh` 的合并）；`guard-no-float.sh` 此前只 grep `f32`/`f64` 记号，裸的 `0.5` 照样推断成浮点——现在剥掉注释与字符串后
    再找浮点字面量（`scripts/guard-float-literals.py`，带单测）；`dev-reset.sh` 漏掉单进程三合一的 `okapi all`；`smoke-all.sh` 在端口被旧实例
    占着时新进程退出了冒烟仍对旧实例通过——现在端口已有应答就拒绝，子进程死了立刻失败。
  - **迁移工具忠于源**：new-api 的 `tokens.expired_time` 此前整列被忽略，带过期时间的令牌迁过来永久有效（现在进 `api_keys.expires_at`，
    -1 / 0 = 永久，读不懂的值记注记）；两条迁移路径重跑时只改渠道行，源系统轮换 key / 调权重后仍是旧值——现在同步导入时建的那把 key 的
    凭证与权重（凭证没变不动，免得复位冷却 / 失效标记；渠道后来又有了第二把 key 就记注记不猜）；老 ok-api 的余额写了却解析不了（千分位、
    越界）此前静默按 0，现在记注记。
  - **Responses WebSocket 下线收尾**：SSE 被排水等待、Realtime 会话监听 `settlements.draining()`，唯独 Responses WS 的会话循环没有
    drain 分支，继续接新 turn，进程在 `SETTLE_DRAIN_CAP` 后退出时被腰斩的 turn 只剩一笔 10 分钟后被清扫全额退款的预扣——已流给客户端的
    输出永远不计费。现在下线时停止接新 turn、以 1001 `gateway_shutting_down` 关掉客户端这一侧，在途 turn 走断连后的读用量窗口
    （下线时 20s，平时 30s，给结算留在 30s 上限内）再按已累计用量结算。
  - **出站直连的 SSRF 连接时校验**：`console::ssrf` 只在保存时把域名解析一次，之后域名改指内网（DNS 重绑定）网关就会带着渠道凭证向内网
    发请求。现在直连的 reqwest client 与 Claude Code TLS client 在连接时对解析结果再过同一条判据（只要有一个私网地址就整体拒绝），
    并只连校验过的地址（无二次解析的空窗）；策略取 `settings.ssrf_policy.allow_private`，由各角色在构造 state 时同步一次、之后 15s 一次。
    只管直连：经 HTTP / SOCKS 代理出去的连接由代理解析目标；IP 字面量不经解析，仍由保存时的检查把关。**行为变化**：策略不允许私网时，
    此前保存时通过、之后解析到私网的域名渠道（含用 `migrate` 导入绕过保存检查的）现在会连接失败。
  - **其余**：分析页「调用明细」深链 `hours` 最大 8784 而日志页钳到 2160，超过 90 天的窗口被静默截断——现在更长的窗口带绝对起点 `from`；
    几处测试辅助函数的卫生（共享的 `payment_stripe.api_base` 用完还原、`chat_and_settle` / `settled_amount` 只认 `status = 20`）。
- **第七轮评审后补（跨方言输出上限 / TPM / count_tokens / CI）**：
  - **缺省输出上限先写进入口原文、再转换**：客户端没声明上限、模型 `max_output` 又大于预扣封顶值时往请求里补封顶值，这一步原来在
    `dispatch_chat` 里、出向转换**之后**按*入口*方言挑字段名，跨方言时落成上游不认的键——Gemini 上游多出顶层 `max_tokens`（OpenAI 入口）
    或 `max_output_tokens`（Responses 入口），却没有 `generationConfig.maxOutputTokens`；Anthropic 上游在自己的 `max_tokens` 旁多出
    `max_output_tokens` / `generationConfig`，Messages API 会拒；chat 上游收到 `max_output_tokens` / `generationConfig` 而没有 `max_tokens`；
    OpenAI 推理模型在 `completion_cap` 把 `max_tokens` 改名**之后**又被写进 `max_tokens`，请求被拒。现在 `build_upstream_body` 在转换前写
    （Responses WebSocket 路径本来就是这个顺序），`apply_effort` 仍看客户端原文，补上的缺省不会被当成客户端设的硬上限。
    `gateway_default_output_cap` 逐入口 × 逐上游方言核对上限只落在该上游自己读的字段。
  - **TPM 与预扣同口径**：按放大后的 prompt（客户端模拟加的身份块、分词器系数）加补全上限计，取主模型与各备选里最大的；备选模型冻结不下来
    （用量 / 报价过不了校验）改成跳过并告警，不再让整个请求失败。
  - **`/v1/messages/count_tokens` 逐个候选尝试**：被账号准入、key RPM 或渠道并发挡住的候选换下一个，能用的都被限速才回 429（带
    `channel_rpm` / `channel_concurrency`，与 input_tokens 端点同口径）；此前只取第一个通过账号准入的候选，它撞上限就整体 429。
  - **CI**：`console_spa_navigation` 的 405 断言改为 401（`/admin/` 先鉴权再分派方法，匿名请求不该得知方法表），405 改在公开的 `/auth/login` 上验；
    `ctutils` 0.4.2 → 0.4.5（RUSTSEC-2026-0385）、`tokio` 1.53.1 → 1.53.3（RUSTSEC-2026-0386），`cargo deny check` 与 `cargo audit` 通过；
    「启动 NATS JetStream」一步偶发以 125 退出（最近 25 次 run 里 10 次），改为最多 4 次重试（后两次换 Docker Hub 镜像），最终失败时输出
    docker 现场；另外 10 次 run 死在 clippy：CI 装当天的 stable（现在是 1.99），旧代码里 48 处断言判空（`assert_is_empty`）与 2 处
    `.ok().is_some_and(..)` 一直是红的，本地靠 `-A` 绕开——现在逐处补上失败信息 / 改成 `is_ok_and`，1.95 与 1.99 的
    `cargo clippy --workspace --all-targets -- -D warnings` 都不带 `-A` 通过；k8s 配方补上 `OKAPI_SETUP_TOKEN`（Ingress 之后的控制台不是直连环回，
    没有它首次初始化一律 403）。
- **第八轮评审后补（控制面写入 / 会话 / Responses 降级）**：
  - **密码重置 token 每个用户只留一把**：`pwreset:user:<uid>` 记着当前那把的哈希，发新的就作废上一把（先落新 token 再换指针，并发申请不会漏下
    删不掉的）；此前早先发出、可能已经泄露的链接在 30 分钟 TTL 内始终能重置密码，用户用新链接自救之后也一样。
  - **兑换码只把余额有效期往后推**：`GREATEST(balance_expires_at, now + N 天)`。有效期是整个钱包的时间点，到点连旧钱一起清零；此前已有 300 天
    有效期的用户兑一个 30 天的码，第 30 天就丢掉旧钱。原本没有有效期的钱包照旧按码设置。
  - **控制面数值与列宽对齐**：new-api 定价导入与分组倍率按 `numeric(12,6)` 卡上限（导入跳过并报告，不再中途 500、留下前半批）；按次价与兑换码
    面值 ≤ 2^53−1（HTTP 与 MCP 同一条，超限的码此前能生成、核销时才永久报错）；规则码走 `ensure_code`（空串 / 超长 / 怪字符 400）；
    `assign_role` 的子角色不存在回 404（外键）。
  - **渠道写入规整**：模型清单去空白、去重、空项 400，创建要求非空（MCP 同口径）；更新时地址去首尾空白；测活 / 模型发现先取启用的 key；
    MCP `channel_toggle` 对不存在的渠道回 404（all 范围不查属主，此前报成功还写审计）。
  - **Web 会话**：列会话时某条读失败（Redis 抖动）不再把它从用户索引里摘掉——`web_session_check` 要求成员资格，摘掉就是永久登出；
    控制台的会话鉴权（含团队接口）在会话存储不可达时回 503，不再伪装成 401 让前端把用户踢回登录页；`googlemail.com` 与 `gmail.com`
    共用发信额度。
  - **Responses 降级不再丢字段**：`text.format`（`json_schema` / `json_object`）映射成 chat 的 `response_format`（表达不了的类型 400）；
    `parallel_tool_calls` 带着工具时传给 chat，OpenAI → Anthropic 译成 `tool_choice.disable_parallel_tool_use`（Anthropic → OpenAI 反向译回）；
    chat 上游回的分段数组形 `content`（非流式与流式）按序拼成输出文本，不再丢掉却照样计费。订阅兑换码核销后回执渲染失败不再回 500
    （码已用掉，返回待定回执）。
  - **核实后未改**：`explain_bill` 的取行（`billing_records` 里同一 `request_id` 事实上只有一行：结算在同一把锁里先查 `billing_financial_records`）；
    对账 / 修复的 `limit`（`reconcile_scoped` 内部已钳到 1..1000）。
- **环境变量**：布尔大小写不敏感（`true/1/yes/on`、`false/0/no/off`），认不得的与数值解析失败都打 WARN 再用缺省（`okapi_store::env_config`）。
- **门户日志缺省近 30 天**：`/api/me/logs` 与 `/logs/stat` 不带日期时窗口取近 30 天（按 request_id 点查不加界），列表按
  `(created_at, id)` 倒序键集翻页（`before` 仍传上一页末行 id，服务端在同一属主下取它的 created_at），走 `idx_br_user_time`。
  此前无日期时 `ORDER BY id` 与唯一可用索引不匹配、分区也裁剪不了，成本随用户终身账单行数线性涨（保留期缺省永久）。
  前端「全部日期」改为「近 30 天」，密钥用量抽屉同口径；更长时段走日期选择（≤366 天）。
- **对账增量化**：周期对账每 5 分钟只查上一轮起点（回推 10 分钟）以来有账本事件的用户，进程启动后首轮与之后每 24 小时一轮全量。
  没有新事件的用户 PG 两侧数字不变，唯一漂移来源是 Redis 被外部改动，由全量轮兜底；控制台 / MCP 的手动对账仍是全量。
- **热路径索引（迁移 0005）**：`billing_events` 上 created_at BRIN（增量对账取活跃用户）与充值 / 调整 / 过期的部分索引（资金流入概要）；
  outbox 未入批的部分索引（chsink 每秒认领）；DLQ `ch_batch_id`（清理批次时的外键检查）。
- **前端产物缓存**：embed-web 形态下 `assets/`（文件名带哈希）回 `immutable` 一年，index.html 等入口 `no-cache`，发布后不再拿旧 shell。
- **时区**：时段折扣与统计页「今天 / 本月」按进程本地时区，多副本必须设同一 `TZ`；用量限额与渠道日 / 月计数器固定按 UTC 自然日 / 月重置（README 部署节）。
- **标识符统一校验（第十一轮，`console/identifiers.rs`）**：分组 / 池 / 套餐 / 出口组的 code 只收 `[A-Za-z0-9_.-]`
  （会拼进 Redis 键与 `mb:blocks` 的 `<group>|<channel_id>` 字段，`|`、`:`、空白进不来）；渠道名、key 名、套餐名、模型名
  按字符计长、禁控制与不可见字符（模型名合法地带 `:` `/` `@`，不套 code 规则）；用户名 NFC 后入库，注册与改名同一套规则，
  注册撞用户名回 409 `profile_username_taken`（此前唯一键报错是 500）；邮箱要求单个 `@`、dot-atom 本地部分、带点的域名。
  验证码键改为 `verify:email:code:<email>`，与冷却键 `verify:email:cd:<email>` 分开——此前邮箱 `cd:victim@…` 的码键就是
  victim 的冷却键，能定向挡住别人取码。超出 varchar 的写入（PG 22001）统一回 400 `value_too_long`，不再 500 + ERROR 日志。
- **日志与下载面**：`ops:logs` 捕获时把换行、控制字符与不可见字符转义成字面量，一条告警只占一行，伪造不出假的下一行；
  视频内容端点只回传 `video/*`（上游 JSON 错误体保留 `application/json`），其余一律 `application/octet-stream`，并带 `nosniff`。
- **用量 JSON 读数统一守卫（第十二轮）**：门户日志列表 / 汇总、来源统计与字符计量里对 `usage_details` 的
  `::bigint` / `::boolean` 强转都换成只认对的 JSON 类型（`usage_observations::pg_bigint` / `pg_flag`），脏值当未上报，
  一条坏记录不再让整页 500。团队 key 名与 OAuth 建渠道的渠道名也走 `identifiers.rs` 的显示名规则。
- **worker 可选任务开关**：`OKAPI_WORKER_DISABLE` 逗号分隔关掉只观测 / 只外联的任务（`egress_probe`、`ops_sampler`、
  `unit_calibration`）；记账相关任务不在清单里，写了只打 WARN。实现收在 `supervision::run` 一处。
- **统计写入只收 2/5/6（第十三轮）**：投递入口按 `okapi_store::ch::STATISTICS_LOG_TYPES` 过滤，别的 `log_type`
  事件照常完成、不写 `request_log_raw`——落进去会让对应统计桶永久判为历史不完整。清单与 population 规格的
  `CLASSIFIED` 由单测锁成同一份。日历历史守门支（`calendar::missing_days`）写成直白的 fail-closed，删掉永远走不到的双日挂接。
- **账本脚本边界**：`credit_pool` / `drain` 改走带 2^53−1 上界校验的脚本（此前裸 `HINCRBY` 能把余额推到 reserve 读不了的值，
  `drain` 经 double 回传会取整）；`hold_reserve` / `hold_repair` / `repair` 的数字解析只认规范十进制，`repair` 先校验旧值再写。
  旧低层 `sub_set` 把无周期身份的在途加回新窗、结算再退一次——只有测试调用，加回部分进了重置事件，账自洽；
  生产滚窗走 `hold_repair`（权威值 − 冻结在途），两者不要混用。
- **测试容器不再留卷**：`scripts/test-isolated.py`、`scripts/dev-deps.sh` 拆容器用 `docker rm -fv`。此前每跑一个套件留下几个
  匿名卷，攒满 Docker 虚拟机盘后 ClickHouse 写不进、套件成片失败。
- **第九轮评审后补（后台链路 / providers 剩余模块 / 前端依赖）**：
  - **出站目标判据合一（`okapi_providers::ssrf::is_private_ip`）**：保存 URL、出站连接时的解析结果校验、图片抓取共用一条判据，补上此前漏掉的
    IANA 特殊用途段——共享地址空间 `100.64.0.0/10`（阿里云元数据 `100.100.100.200` 就在里面）、Azure WireServer `168.63.129.16`、`0.0.0.0/8`、`192.0.0.0/24`、文档段
    （`192.0.2.0/24`、`198.51.100.0/24`、`203.0.113.0/24`）、`224.0.0.0/4` 多播与 `240.0.0.0/4` 保留段；v6 在 `2000::/3` 之外的全部，
    以及 `2001::/23` 协议保留、`2001:db8::/32`、`3fff::/20`；v4 映射、v4 兼容、NAT64 `64:ff9b::/96`、6to4 `2002::/16` 落到内嵌的 v4 上判。
    **升级影响**：走 Tailscale 等共享地址空间的自建上游，现在要开 `ssrf_policy.allow_private`。基准测试段 `198.18.0.0/15` 通用判据不拦
    （代理软件的 fake-ip DNS 会把所有域名解析进去，流量由本机代理接走），图片抓取（调用方给的 URL）仍拒。
  - **预扣清扫批量读**：每分钟扫全部用户时，一页（1000 个）用户的在途预扣用一次流水线读完（`BalanceLedger::list_reservations_many`），
    此前逐用户 `HGETALL` 是用户数那么多次往返。读到处理之间被正常结算的预扣仍由 commit / refund 的幂等兜住（预扣的 deadline 创建后不会被延长），
    单个用户的坏回执只影响它自己那一格。
  - **对账差异日志封顶**：一轮对账最多逐条记 20 个用户的 error，其余合并成一条汇总；Redis 被清空 / 回滚到旧快照时全员漂移，此前一轮写出用户数那么多行
    （增量每 5 分钟、全量每日）。`drift` 通知本来就只带前 20 个，完整名单走 `GET /admin/reconciliation`。
  - **两个裸 `spawn` 的循环每轮兜 panic**：出口代理流量落库与运维告警日志写 Redis 的循环，某一轮 panic 此前会让任务无声无息地死掉、之后永远不再执行；
    现在 `ops::guarded` 兜住并记一条 error，下一轮照常。
  - **Bedrock 流式响应补总量上限**：与 SSE 路径同口径（64 MB，`limits::charge`），此前只有单帧上限，源源不断吐合法帧的上游能把这条流拖到天荒地老。
  - **Retry-After 走同一份解析（`retry_after::seconds`）**：WS→HTTP 桥、图片流、原生批处理与 Vertex 令牌端点此前只认整数秒；现在和其他上游路径一样认 HTTP-date，
    并读 Codex / Claude 订阅窗口头——订阅窗口用尽时上游只发 `x-codex-*`，此前冷却是 None，被撞上的账号几秒后又被选中。
  - **`Mailer::from_pg` 区分读库失败**：库读不出来不再报成「SMTP 未配置」（通知通道写 error 日志，`POST /admin/settings/smtp/test` 回 500 而不是 501）。
  - **迁移工具逐行读导出**：JSONL 先整份扫一遍校验（只解析不留存，非法行在该文件任何一行写库之前报出），再惰性逐行处理，内存里只有当前一行；
    此前整份读成字符串再解析成 `Vec<Value>`，导出文件大了会占几倍于文件的内存。
  - **前端**：去掉没人引用的 `zod`、`@tanstack/react-table`（`zod` 仍作为路由插件的传递依赖留在锁文件里），删掉误提交的 `features/channels/Okapi.code-workspace`；
    请求扩展配置反序列化不再深拷贝一份（`profiles::extensions` 借着 `&Value` 解析）。
  - **核实后未改**：PG 连接池没有 `statement_timeout`——全局加会误伤迁移、分区维护、回填这类长语句，要先看 `slow statement` 日志，再按角色
    （`ALTER ROLE … SET statement_timeout`）设；`nats_relay` 结算每行一个事务（每行要单独 `FOR UPDATE` 复核租约）与 chsink 每轮 create-or-update consumer
    （一次 JetStream API 调用）；每个上游适配器自带一个 `HttpPool`（共享要改所有 `Upstream::new()` 的构造，收益只是少几个空闲连接池）；
    `MetaScanner` 解析失败的事件按空值原样透传（透传形态不因解析失败断流）；`ProfilePage` 热力图 60 秒轮询（后台标签页 react-query 自动暂停）；
    `use-paged-catalog` 的 `gcTime: 0` 与每次挂载一个 scope（不同 key 的分组过滤结果不留在缓存里）；`crates/okapi-providers/tests/responses_ws_transport.rs` 里
    30 秒的 sleep 是最后被 `abort` 的「沉默上游」，用例自己断言 3 秒内结束。

### 11.45 线上日志排查后的修正（2026-10-19）

- **用户日志汇总改读生成列**：`GET /api/me/logs/stat` 每行从 `usage_details` 取约 30 个值、在 SQL 里引用 280 次，每次取 JSON、
  判类型、正则校验再转型。线上 5135 行要 3.2 秒（EXPLAIN：扫描 10ms，聚合 3.1s、46 万次 TOAST 缓冲读），每行只取一次 JSON
  也还要 2.3 秒，且随行数线性增长。迁移 `0008_usage_detail_columns`（当天并入基线，见 §11.10）给 `billing_records` 加 29 个 STORED 生成列（与 CH 事件表
  同名同义：缓存写入与 TTL 拆分、模态 token 与上报标志、上游原值、来源、计量单位、`request_failed`），写入时由 PG 按原先的守卫
  算一次，脏值仍是 NULL = 未上报；汇总、`errors_only` 过滤、按日序列与列表的错误标记都改读列，列表展示的原始 JSON 不变。
  顺带修了一处口径错误：按 token 计的请求写的是 `input_characters: null`，旧 SQL 用 `usage_details->'input_characters' IS NULL`
  判（JSON null 不是 SQL NULL），`token_requests` 恒为 0、计量单位覆盖率显示 0%；列上 JSON null 就是 NULL，与 CH 的 `isNull` 一致。
  来源判定也与 CH 对齐：上游原值不是整数（缺失、null、脏值）一律算估算；字符计量行也照 CH 的 `VALID_CHAR` 只认 token 全为 0 的
  （`input_units::PG_VALID_CHAR`，计量单位与输出速度两处共用），带 token 的字符行此前在 PG 算字符、在 CH 算未知，两边对不上。
- **出口探测告警**：见 §11.41「后台探测」，连续两轮不通才发 `egress_down`，每次失败日志带代理 id 与错误码。
- **容器日志**：compose 给 Okapi 各角色的 json-file 日志加大小上限（50MB × 5）。json-file 日志随容器删除，部署一次就清空，
  线上排查时网关日志只剩 12 小时；单机部署在宿主机 override 里换成 journald（Docker Desktop 不支持，所以不设成仓库缺省）。
- **【2026-10-20】启动时的迁移慢语句告警**：单机模式网关、控制台、worker 三个角色同时启动、各跑一遍迁移，sqlx 用阻塞的
  `pg_advisory_lock` 排队，后到的等过 1 秒就记一条 `slow statement`（线上每次部署 2–3 条，混进运维告警）。
  `okapi_store::run_migrations` 先用会话级 `pg_try_advisory_lock` 每 100ms 轮询排队（锁 `OKMIGRAT`），轮到时 sqlx 自己那把锁
  已无人争用；锁放不掉时关掉这条连接，免得持锁的连接回池。多副本同时启动同样受益。测试 `okapi-store/tests/migrations.rs`：
  空库上三路并发迁移都成功、结束后不留咨询锁。

### 11.46 对照 new-api / Sub2API 的差距补齐（2026-10-20，`docs/competitive-gap-2026-10.md` 逐条核实后）

核实结论：文档 P0-1（Codex 模型目录）前提不成立——Codex 0.160 接自定义网关只发 `POST /v1/responses`，
不请求 `/models`，二进制里也没有 `models?client_version`；P1-2 余额定时刷新、P1-1 参数覆盖 DSL 对当前只有订阅账号
的部署没有收益，暂不做。做了四项：
- 额度余量不再推翻池策略 + `soonest_reset` + 结构化跳过原因：见 §11.14 末尾。
- Codex 的 `openai-model` / `x-reasoning-included` 回传：见 §11.38 的 turn-state 一段。
- 审计兜底：见 §11.15 末尾。
- **工具丢失的诚实拒绝**（本节，对照 new-api `tool_loss_policy`）。
- 随后对照两家的客户端识别，补了 **Codex 渠道仅限官方客户端**（本节末尾）。

**问题。** 各方言之间的转换只搬普通函数工具，其余静默丢掉：Responses 降级成 Chat 时 `responses_to_chat` 只留
`type: function`（Codex 的 apply_patch 是 `custom`、还有 `web_search` / `local_shell` / `computer_use*`）；Chat 的 `custom`
到 Anthropic、Anthropic 带 `type` 的客户端工具（bash / text_editor / computer / memory）到 OpenAI / Gemini、Gemini 的
googleSearch / codeExecution 等到别家同样如此。客户端给了工具、上游没收到、模型凭空作答，只在跨方言时出现，最难排查。
文档原文举的「没有 name 的工具被过滤」本是非法请求，不是要害；要害是上面这些。

**做法。** `okapi_providers::convert::tool_loss::foreign_tools(入口格式, 请求)` 列出转成别家方言会丢的工具类型，分两类：
上游托管（搜索、代码解释器、取图、远程 MCP）丢了模型照样能答；客户端执行（`custom`、本地 shell、computer use、
Anthropic 的 bash / text_editor）丢了 agent 就没法干活。渠道 `settings.tool_loss_policy`：
- `safe`（缺省）：只丢托管工具；会丢客户端工具的候选不走。
- `strict`：会丢任何工具的候选都不走。
- `allow`：全丢照转（此前的行为）。

请求特征里带上这份清单，候选筛选时只看「这条渠道的执行计划要转换方言」（`ExecutionPlan::converts`）的候选；全被挡下时
回 400 `tool_conversion_unsupported`，param 是挡住它的工具类型（safe 下是客户端工具），而不是笼统的「没有可用渠道」，
也不打上游。确实丢了（safe 的托管工具、allow 的全部）时，请求诊断记 `dropped_tools`。直转 Responses 撞上 404 就地降级
那条旁路同样按策略判断，策略不接受就不降，把上游的 404 报出去，不静默丢工具。控制台渠道「请求与计费行为」页加下拉，
写入只认三个取值。

**验收**：`tool_loss` 单测（各方言的分类、三种策略）、`gateway_responses::downgrade_rejects_or_records_tools_it_cannot_carry`
（safe 拒 custom 且不打上游、托管工具照转并记诊断、strict 拒托管工具、allow 照转）、`console_channel_writes`（取值校验）、
前端 `write-forms` 渠道行为页。

**【2026-10-20】Codex 渠道仅限官方客户端**（对照 Sub2API `codex_cli_only`，对应 Claude 的 `client_profile.native_only`）：
此前任何第三方客户端都能经 Codex 订阅账号发请求。渠道 `settings.extensions.codex_client = {official_only, min_version,
max_version}`（`RequestExtensionKind::CodexClient`，只登记给 codex）。`profiles::codex_client::detect` 只看请求头：UA 以
官方前缀开头（`codex_cli_rs/` `codex-tui/` `codex_exec/` `codex_vscode(_copilot)/` `codex_app/` `codex_chatgpt_desktop/`
`codex_atlas/` `codex_sdk_ts/`，只做前缀匹配）或 `originator` 是官方取值（精确匹配，另认 `Codex ` 开头的桌面端），并且带
至少一个 `x-codex-` 头；配了版本窗口时还要从 UA 解析出版本并落在窗口里。前缀表与 codex-rs 的 first-party 判定一致，
并用本机 Codex 0.160 二进制核过。不符合的请求跳过这类渠道（同池其它渠道、降级池照常承接），全被跳过时回 403
`codex_client_required`，param 说明原因（`official_client` / `client_version` / `min_version:x` / `max_version:x`），模型级降级
链对它与 `claude_code_client_required` 同样处理。HTTP 与 WS 走同一个 `prepare_chat`，握手头一样参与判定。控制台写入
校验版本格式（`x.y.z`、下限不高于上限），非 Codex 渠道不收这个扩展；渠道「请求与计费行为」页加开关与版本窗口。
与 native_only 一样是路由规则而非鉴权：抄全这些头的客户端照样通过。没有照搬 Sub2API 的全局黑白名单与可配置指纹信号表，
单站点用不上。验收：`codex_client` 单测（官方判定、伪造前缀、缺 `x-codex-` 头、版本窗口、写入校验）、
`gateway_oauth_channels::codex_channel_can_accept_only_official_clients`、前端 `channel-controls`。

### 11.47 分组锁定、未发布分组与渠道回来的时刻（2026-10-21，线上排查后）

**分组锁定。** 线上一位用户被配到私有池，管理员以为「给用户打上分组」就只能用这个组。实际是：可选范围 = 分配的 ∪ 开放自选 ∪
默认组，默认组永远在；key 绑定的组也不随分配变化。现在规则是：**管理员给用户分配了分组，可选范围就只剩分配的组和开放自选的组，
不再带默认组**；没分配时照旧。套餐带来的组（`user_subscriptions.granted_group`、套餐有效）不算管理员分配，随套餐收回，
买了套餐照样能选默认组。判定写在 `okapi_store::admin::selectable_group!`，门户可选清单与 `set_user_groups` 共用；
模型广场的四处可见性条件（`portal/pricing/filter.sql`、`sort-input.sql`、`sort-output.sql`、`groups.rs`）同步改，
与 `docs/catalog-group-visibility.md` 的「广场与门户同一条规则」保持一致。

`set_user_groups` 在同一事务里把他名下绑在新可选范围之外的 key 改回「跟随用户分组」，响应与审计带 `keys_reset`：
分配私有组时收走绑在默认组上的 key，移出私有组时收走绑在它上面的 key。**没有在鉴权时逐笔复核 key 的绑定**：
new-api 迁移来的令牌分组、管理员在后台给 key 直接钉的组都可能在用户可选范围之外，鉴权时一律改写会悄悄换掉它们的价与池；
只在管理员改分配这个明确动作上收口。

**未发布的分组。** 新建分组要发布一次定价才进价簿，之前分配给用户、给 key 选，之后每笔请求都会在计价处撞 `UnknownGroup`
（fail-closed 回 500）。原先只有管理端「分配给用户」挡了，报的是 400 `bad_request` + param，前端显示成「请求参数有误
（group_not_published）」；门户自选和后台给 key 钉组都没挡。现在：新错误码 409 `group_not_published`（param = 分组码），
管理端分配与给 key 钉组都校验；门户可选清单只列价簿里有的组（列之前追一次最新 epoch）；分组列表带 `published`，
页面标「未发布」；保存分组时响应带 `requires_publish`（新组或倍率与价簿不同），前端提示去「模型定价」发布。
渠道池、自选、限流不用发布，即时生效。没有做「保存即发布」：发布会把别的未就绪改价一并推上线。

**渠道回来的时刻。** 候选全空的 503 `no_available_channel` 现在带 `Retry-After`：取被上游额度挡下的账号里最早的窗口重置
（`account_control::retain_available` 返回）与池链里能服务该模型、冷却中（status 2/3/4）的 key 最早的 `cooldown_until`
（`channels::next_key_recovery`）中较早的那个；都不知道时不带，不编数字。只在 chat / messages / responses 这条路径上做，
负毛利熔断（`margin_blocked`）与全忙（并发满）不带。

**验收**：`console_auth_web::assigned_groups_lock_the_user_in`（分配后清单不含默认组、只有绑在默认组上的 key 被改回、
公开档位照常、改回默认组 403、移出私有组收回绑定、未发布的公开档位不列）、`console_subscriptions` 套餐组不锁定、
`catalog_visibility` 广场对被分配用户不显示默认组、`console_pricing_write` 409 `group_not_published`、
`gateway_m2_sched::cooling_pool_reports_when_a_key_comes_back`、`error.rs` 单测、前端 `write-forms`（未发布徽章、保存提示、
分配时挡下未发布组、`keys_reset` 提示）。

### 11.48 价目目录建议价与新建渠道时拉上游模型（2026-10-24，对照 Sub2API 内置 LiteLLM 目录 / new-api FetchModels）

新模型上线的两处手工活：渠道里一个个敲模型名，价簿里一个个查官方文档录价。

- **价目目录建议**（详见 `docs/pricing-catalog.md`）：`okapi_pricing::catalog` 把 LiteLLM 社区价目表的裁剪快照（约 3900 条、1 MB，
  `scripts/refresh-pricing-catalog.py` 刷新）编进二进制；`GET /admin/pricing/catalog/lookup|search`（`pricing.read`）按**完整名字**给出建议：
  输入 / 输出 USD/1M、缓存读写 / 1 小时倍率、输入输出上限、能力、长上下文加价 / 服务档位 / 弃用等备注、同名备选。
  它只是模型表单的输入辅助——建议卡上点「填入建议价」「带入规格」才进表单草稿，保存、发布之后价簿快照才是计费依据（可回放不变）；
  **不**像 Sub2API 那样做成请求时的定价解析链。匹配只认同一个名字（大小写、`@` 与 `-`、`厂商/` 前缀不计较，不做前缀 / 近似猜测），
  同名取第一方；换算全程整数十进制（`Dec`，18 位小数，无浮点），守卫 `guard-no-float.sh` 照样盖到。校验基准：填的价与参考价
  （预设核对价优先，其次目录价）差一倍以上或不到一半时提醒，不拦保存。
- **新建渠道时拉上游模型**：Okapi 早有 `GET /admin/channels/{id}/fetch-models`（保存后的渠道，openai 兼容 / anthropic / gemini / azure 部署 /
  bedrock / codex 订阅目录），缺的是**新建**时——渠道还没落库就没有入口。新增 `POST /admin/channels/fetch-models`（`channel.write`）：
  用表单里的 `provider` / `api_base` / `credential` / `settings` / `egress` 拉，校验与建渠道同一套（地址过 SSRF 闸、设置合法、出口对操作者可见），
  凭证只用于这一次请求、不落库；订阅账号（OAuth）的凭证是登录换出来的令牌，没有草稿凭证，回 400 `fetch_models_requires_saved_channel`。
  两个端点共用 `discover_models`。抽屉里按钮新建态也可用；拉回来的名字**并入**清单（此前是覆盖，手填的别名会被一键清掉），
  并提示其中哪些还没在价簿里建模型、链到模型定价页补价。

**验收**：`okapi-pricing` `catalog` 单测（匹配 / 换算 / 备选 / 联想 / 坏快照拒绝 / 真快照与前端预设核对价一致）、
`console_pricing_catalog`（401 / 403 / 400 / 响应形状 / 联想封顶）、`console_channel_test::draft_model_discovery_works_before_the_channel_exists`、
前端 `model-catalog.spec`、`channel-fetch-models.spec`。

### 11.49 线上日志排查（2026-10-30）：四处误报 / 误分类

读 25 小时的应用日志（WARN 以上 20 来条）加 ClickHouse 请求日志、PG 审计，逐条归因后修了四处；其余（代理 2 / 4 的传输故障、
`quota observation unavailable`）是外部原因，同 key 重试 + failover 都按预期工作，没动。

- **对账告警把结算窗口当成漂移**：`reconcile_and_notify` 一遍扫描恰好落在"Redis 已扣、PG 事件还没落"之间，就记一条
  「对账差异（不会自愈）」error 并派发 `drift`。线上那条差额 66,249µ 正好等于同一秒结算的一笔请求，之后十几个小时零差异。
  修复路径早有这层保护（`stable_drift` / `repair_drifted` 隔 `SETTLE_WINDOW` 采两次样），告警路径没有。现在首轮扫出的差异隔一个窗口
  逐用户复核（`confirm_drifts`），仍不平的才记 error / 通知，报复核时的读数；复核读失败保留首轮结果（宁可多报）。
  真漂移不受影响，只是这一轮多等 1.5 秒。`GET /admin/reconciliation` 与 `repair_drifted` 不变。
- **Codex 换码被拒回 502**：控制台只认字符串形 `{"error":"invalid_grant"}`，auth.openai.com 回对象形
  `{"error":{"code":"token_exchange_user_error",…}}`（授权码贴错 / 过期 / 已用过 / PKCE 对不上的统称），落进"上游故障"分支回了
  502 `upstream_error`，页面只能显示网关错误。`okapi_providers::oauth::is_rejected_code` 两种形状一起认，回 400 `oauth_code_invalid`。
- **首字前的流内 error 事件被记成 `empty_completion`**：ChatGPT 后端过载时先回 200 和开场事件，约 7 秒后在流里发
  `{"type":"error","error":{"code":"server_is_overloaded",…}}`。Anthropic 适配器早把流内 `error` 翻成带等价 HTTP 状态的错误；
  Responses / OpenAI chat 的流没有这一步，网关只看到一条没有产出的流：原因丢了（渠道"测试"按钮的审计里倒是留着原文），
  重试矩阵与 key 冷却也按空回复走。新增 `okapi_providers::stream_failure`，网关的首字缓冲遇到失败事件（Responses 的
  `error` / `response.failed`，chat 流里没有 `type` 的块带顶层 `error` 对象）时：认得出的 `code` / `type` 按等价状态走原有矩阵
  （`server_is_overloaded` / `slow_down` / `service_unavailable_error` → 503；`rate_limit_exceeded` / `usage_limit_reached` /
  `insufficient_quota` → 429，冷却取上游给的 `resets_in_seconds` / `resets_at`；`server_error` → 500；`context_length_exceeded` /
  `invalid_prompt` → 400 原样回给客户端）；认不出的照旧当空流、不计费，只把说明写进诊断。**不**从流里的一句话推 401 / 403：
  状态会驱动 key 状态机，判一把 key 失效不能凭它。Codex 非流式聚合（`collect_json`）遇到 `error` 事件走同一套分类（此前一律 502）。
- **attempt 的 `duration_ms` 只算到响应头**：上面那两次失败的诊断写着 0.7 / 0.8 秒，整条请求却是 7 / 8 秒，白白怀疑了一阵"请求前
  有 7 秒空转"。响应头一到就收过一次尾，之后才发现失败时不再更新。现在失败按尝试起点重算，成功仍记到响应头。
- **出口代理探测的连续失败计数是固定窗口**：`incr_by_with_ttl` 的 TTL 从第一次失败起算，不顺延；代理 4 不通了 50 分钟，日志里的
  `consecutive` 是 1,2,3,1,2,3（每 3 个周期归一）。探测专用 `incr_sliding`（INCR 与 EXPIRE 同一脚本，每次失败顺延），
  "跨三轮有效"的本意才成立。其余固定窗口的调用方（限流、月累计、配额退避）语义不变。

**验收**：`worker_notify::a_gap_that_closes_within_the_settle_window_is_not_alerted`（瞬时态不报、真漂移照报且多等一个窗口）、
`oauth` 单测 + `gateway_oauth_channels::rejected_codex_authorization_code_is_a_client_error`、`stream_failure` 单测 +
`gateway_oauth_channels` 的四个 `codex_*_error_before_output_*` 用例（503 重试与诊断原话 / 400 原样回 / 429 按恢复时间冷却 /
认不出的仍是 `empty_completion` 但诊断有原话）、`diagnostics` 单测、`egress_proxies::consecutive_failure_counter_slides_with_every_failure`。

### 11.50 对照 new-api / Sub2API 的适配与故障恢复差距（2026-10-31）：一个真 bug 与三处补齐

对照 new-api（main d04c118，2026-09-23 的浅克隆，未必等于线上 rc.37）与 Sub2API（v0.2.19）的源码，逐条核对我们自己的
代码。key 状态机、首字窗口、流前失败分类、失败退款与对账不输两家；下面几处是确认该修的，其余见"没动"。

- **原生 `output_config.effort` 被改写成 `medium`（真 bug，c785c03 起）**：Claude Code 的请求带 `thinking:{adaptive}` 加
  `output_config.effort`，`reasoning::parse_request_value` 不读后者，把 `thinking` 对象映射成"开启、缺省档"，
  `effective_effort()` 取缺省预算 8000 → medium；`apply_effort` 再无条件 `insert("effort", …)` 覆盖。`/effort high|xhigh|max`
  一律变 medium，`low` 反而更费（对 sonnet-5-5 / opus-5-5 / opus-4-6 实测 15 组全中；不带 `thinking` 才幸免）。
  现在档位来源按「统一字段（`reasoning_effort` / `reasoning.effort`）> 同方言原生 `output_config.effort` > thinking / 后缀折出的档位」；
  原生值原样保留，也不拿档位表去裁决（表可能落后于上游，上游不认会自己 400）。后缀负责打开思考时仍补 `thinking:{adaptive}`，
  只写 effort、没开思考的请求不被动。
- **账号级错误被包在 400 里**：Anthropic 预付费余额用完是 `400 invalid_request_error "Your credit balance is too low…"`，
  组织停用是 `400 "This organization has been disabled."`，Gemini 的 key 无效 / 过期也是 400（`details[].reason=API_KEY_INVALID`）。
  400 一类状态一律按"请求本身有问题"原样回客户端，key 状态机看不见——这把 key 会一直被选中，落到它头上的那部分请求全部白白失败
  （new-api 能靠关键词摘但当次不重试，Sub2API 摘并当次换号）。新增 `okapi_providers::account_fault`：只认**不回显调用方输入**的位置——
  `error.code` / `error.type` / 顶层 `code` 的枚举值（`billing_hard_limit_reached`、`billing_not_active`、`insufficient_quota`、百炼 `Arrearage`）、
  Gemini 的 `details[].reason`、`error.message` / 顶层 `message` 的**句首**（回显的模型名 / 工具名不会出现在句首，
  所以任何能指定模型名的用户都没法把共用 key 打失效）；不做整段正文的子串匹配，正文超过 16 KiB 不读。命中后
  `UpstreamError::retriable_before_first_token` 为真（chat / embeddings / 视频 / count_tokens / WS 一并换渠道；图片仍不重发但登记 key），
  `failure_kind_of` 把余额类登记成 `quota_exhausted`（冷却到次日 UTC 0 点）、凭证 / 组织类登记成 `invalid`（仅人工恢复）；
  同一个 403 不带凭证关键词、正文说组织停用时也一样。普通的 400 不变。
- **全部失败后客户端只见 502**：上游限流 / 过载的语义和 `Retry-After` 丢了，SDK 把它当网关故障重试。现在以最后一次失败为准：
  429（key 登记为限流，不含 `insufficient_quota`）→ 429 `rate_limited`（`param=upstream`），529 → 503；其余仍是 502 加上一次失败的错误码。
  `Retry-After` 只在整个池都试过了时给，取最早有 key 回来的时刻（与"零候选"同一个 `recovery_secs`）；次数用尽（`MAX_ATTEMPTS`）
  或请求不许改投时候选里可能还有好的，不替客户端编等待时间。请求日志的 `error_code` / `upstream_status` 仍记真实的上游失败，
  不随对外状态变。
- **Retry-After 来源补全**：`retry-after-ms`（OpenAI / Azure OpenAI；标准头缺席或读不出来时用，向上取整）、`x-ratelimit-reset-requests|tokens`
  （"1s"、"6m0s" 这类时长，只取余量已为 0 的维度，两个都用完取较晚的，排在标准头之后）、Google 系正文里的 `RetryInfo.retryDelay`
  （头里没给时由 `UpstreamError::retry_after_secs` 退而读正文）。key 冷却不再统一落到缺省 60 秒。

**没动（核实后的取舍或未验证）**：404 / `model_not_found` 仍是请求错误——Responses 直转撞上 404 / 405 改走降级链的判断依赖它；
Gemini 工具 schema 不清洗（两家竞品都清洗；没有 Gemini key 没法实测，线上也没有 Gemini 渠道）；Anthropic API-key 渠道不转发客户端
`anthropic-beta`（线上只有 `anthropic_max`，它会转）；公共路径不修补采样参数（`docs/model-parameters.md` 写明"拒绝不静默改写"）；
thinking 签名失配没有矫正（"签名是否绑账号"没验证）；key 冷却不分模型；没有主动探测、`invalid` 不自愈；OpenAI 兼容非流式的
200 + 错误体当成功；`MAX_ATTEMPTS=3` 写死。另有一处同源的小问题没改：`thinking:{adaptive}` 且没带 effort 时仍会折成 `medium`
写进去，而 sonnet-5-5 的上游缺省是 high。

**验收**：`model_parameters` 六条单测（含"后缀开思考、档位仍是原生值""统一字段仍压过原生字段并受表约束""预算式 thinking 仍折档位"）+
`gateway_reasoning_param::native_messages_effort_reaches_the_upstream_unchanged`；`account_fault` 九条单测（含防回显的反例）、
`chat::failure_scope_tests` 两条、`gateway_m2_sched` 新增 `account_level_400_fails_over_and_registers_on_the_key` /
`a_plain_400_still_reaches_the_client_and_leaves_the_key_alone` / `exhausted_rate_limit_reaches_the_client_as_429_with_the_earliest_return` /
`rate_limit_with_untried_keys_left_has_no_retry_after` / `the_last_failure_decides_what_the_client_sees` /
`upstream_overload_reaches_the_client_as_503`；`retry_after` 五条单测。期望随之改动的旧用例：
`gateway_m2_sched::key_state_machine_branches` 的 429 分支、`gateway_oauth_channels::codex_usage_limit_error_before_output_cools_the_key_until_the_reset`
（流内 `usage_limit_reached`）由 502 改为 429。

### 11.51 订阅额度预判（2026-11-01）：补上轮询看不见的那一段，缺省只记不拦

线上取证（2026-10-31，两周 15 375 次订阅请求）：账号不同质（4 个 Pro + 1 个 Max 5x，调度里 weight 全是 1）；Pro 的 5 小时窗只值
约 $30–39 的 API 等价成本，一笔 300k 的 Opus 冷启动 ≈ $1.5（≈ 窗口的 5%），907k 的 ≈ $4.5（≈ 14%）；8 次上游 429 全落在没有
`quota_limits` 的 Pro 渠道上，其中三簇是「一笔大冷请求落在已用 80–100% 的窗口」，之后该号 4–23 小时没有成功请求；冷请求只占 4.9% 的
调用却占 47% 的成本，其中同账号空闲 ≥ 5 分钟后重写缓存的 464 笔（≈ $809）缓存早已失效，换账号零代价，却被 1 小时粘性钉回原账号，
真正的热迁移只有 63 笔（≈ $105）。准入看的是 5 分钟一次、整数向上取整、最长 10 分钟有效的观测，既追不上烧速，也不看请求大小。

- **观测（P1）**：①上游响应的 `anthropic-ratelimit-unified-*` 头由 `okapi_providers::unified_limits` 解析，传输层拿到响应头就报给
  网关挂上的钩子（task-local sink，成功与失败都报；没挂钩子的调用方零代价；钩子 panic 当场吞掉）。`infer_via` 只给订阅 provider 挂：
  写进本次尝试的诊断 `attempts[].rate_limit`（429 也有，P4 分类要用），并在后台喂预判。头是否出现在 200 响应上、`utilization` 的单位
  （按 0–1 的小数处理，折成百分点后超过 105 的读数丢弃）都是待线上核实的假设。②粘性映射新增伴随键 `…:at`（该会话上一次**成功**的时刻），
  映射本身的值不变——回滚到旧版仍读得懂；旧映射没有伴随键按「热」算，保持此前行为。③结算后把 `upstream_cost_micro` 累加进
  `burn:ck:{key}`（单调计数，两条结算路径各一处）；轮询与响应头读数都带上当时的计数作外推基线；样本落 `quota:hist:ck:{key}`（Redis 列表，封顶 6 000，
  响应头样本每分钟一条）。没有新迁移、没有新依赖。
- **预判（P2）**：每个账号 × 窗口一个换算系数 θ（窗口百分点 / API 等价美元），先验按档位（Pro 5h 100/33、周 100/240；Max 5x 100/161、100/1200），
  用相邻读数的 Δu/ΔC 之比在线标定（折扣按花费量、先验权重 $3、夹在先验的 0.2–5 倍；跨窗口 / 零花费 / 计数回退的配对作废）。现在的用量估计
  û = u_obs + θ·（观测后又花的成本），σ 由取整、θ 误差（30%）与外部使用漂移（0.8 点/√小时）合成；观测过期（20 分钟）或窗口已过重置点就是「未知」，
  不外推也不据此拦。请求自己的增量用价簿同一个计价器对合成用量折价：冷（新会话，或会话上一次成功已超过 270 秒）= 整段 prompt（估计值 ×1.1）
  写缓存；热 = 只有 3 000 token 要写、其余读缓存；再加 700 个输出 token、乘渠道相对成本。û + 1.28σ + 增量 > 线即标记。
- **开关与双阈值**：`account_control.quota_forecast` = `shadow`（缺省，只写诊断 `forecast`，不影响选路）/ `enforce`（排除被标记的候选，理由 `forecast`，
  最早重置时刻进 `Retry-After`）/ `off`；`quota_limits` 在预判下就是**放置线**（新会话与冷请求），新增的 `quota_keep_limits` 是**保留线**
  （缓存还热的粘性会话可以用到它，不低于放置线；没配放置线则无效），连逐次尝试的 `admit` 也认（`ChannelCandidate.warm_affinity`，由调度队列发出时给粘性命中且缓存还热的那把 key 打上），
  热会话不会在触线那一刻被踢去冷迁移。缺省不配保留线，既有渠道行为不变。粘性映射的读取挪到准入之前（要先知道缓存热不热），
  提到候选首位仍在准入之后——被额度挡下的账号，亲和不越过准入。
- **回滚**：`account_control` 带 `deny_unknown_fields`，旧版遇到含 `quota_forecast` / `quota_keep_limits` 的渠道设置会判成无效策略、整条渠道不可用；
  回滚前先清掉这两个键（没写过的渠道不受影响）。新增的 Redis 键旧版都忽略，`quota:ck` 里多出的 `burn_micro` 旧版也忽略。
- **没做**：按预测的投影利用率重新放置（含空闲超过缓存 TTL 的会话每次重新选号）、429 按 `unified-status` / `representative-claim` 分类冷却、离线回放评估器
  （P3–P5）；评估口径、ClickHouse 查询配方与转 `enforce` 的判据见 `docs/quota-forecast.md`。

**验收**：`unified_limits` 六条单测 + `unified_limits_sink` 两条本地 mock 上游用例（200 / 429 / 流式都在拿到响应头时上报，429 的 `Retry-After` 语义不变）；
`forecast::model` 十二条（θ 在量化读数、跨窗口下收敛，窗口变化 / 零花费 / 计数回退不入估计，nowcast 外推与未知条件）、`forecast::tests` 七条（冷 / 热 / 保留线 /
观测取新 / 学到的 θ 与档位先验 / 成本系数 / 老的整数轮询路径上的保留线）、`sticky_hit_tests` 两条、`scheduler::warm_affinity_marks_only_the_sticky_candidate_when_emitted`、
`diagnostics::attempt_notes_attach_to_the_latest_attempt_only`、`policy::forecast_defaults_to_shadow_without_keep_lines`；集成套件 `quota_forecast` 八条
（限额头进诊断 / 烧速计数等于账上的上游成本 / 粘性时刻；升级前的映射照常路由；轮询带烧速基线并教会 θ；shadow 只记、enforce 拒绝并给 `Retry-After`、off 不写；
保留线让热会话继续而新会话与过期会话被拒；准入函数直接喂请求形状；整数轮询路径上的双阈值端到端（含逐次尝试的闸）；单位不对的读数留在诊断里但不进预判）。
全部 121 个集成套件通过；16 处变异（观测钩子漏报错误 / 不挂钩子、解析放过离谱值、结算不记烧速、粘性时刻写错、保留线失效、enforce 不排除、
`warm_affinity` 不打标、热窗口边界、缺省改成 off、重置边界、跨窗口配对、并列取舍、单位丢弃、热候选按放置线、轮询不带基线）都被对应用例抓住。

### 11.52 渠道 API 地址允许 http（2026-11-01）

起因：站长把渠道的 API 地址填成自建 / 转售上游的明文端口（`http://<公网 IP>:8893/v1`），保存被拒——写入口校验缺省只收 https，
放开它要去「设置 → 上游访问策略」里开 `allow_http`，而线上没有这条设置行，表单里也看不出原因。scheme 并不是 SSRF 的防线
（防的是私网 / 环回 / 云元数据目标，那道闸在保存时和连接时各查一次，与 scheme 无关），明文传输的风险是管理员自己的取舍，
所以渠道地址缺省放开 http，并留一个强制 https 的开关。

- **按用途分两档**：`console::ssrf` 里 `Purpose::UpstreamBase`（渠道的 `api_base`）缺省接受 http；其余出站地址（`oauth_token_url`、Vertex `token_uri`、
  回调 / 通知、支付网关、探测地址、比价源……）仍缺省仅 https，`allow_http: true` 才放开。两档由 `settings.ssrf_policy` 里两个互不牵连的键决定：
  `allow_http_upstream`（缺省 true）管渠道地址、`allow_http`（缺省 false）管其余；`allow_private` 不变。强制渠道地址只收 https：`{"allow_http_upstream": false}`。
  只有一个入口改了：`validate_upstream_base`，用在建渠道 / 拉上游模型 / MCP / OAuth 登录建渠道共用的 `channel_creation::endpoint`、更新渠道的 `api_base`、
  图片批任务绑定里的渠道地址；原来的 `validate_api_base` / `validate_url` 语义不变。
- **升级影响**：已有 `ssrf_policy` 行里 `allow_http: false` 的站点，渠道地址从此也能填 http（想保持只收 https 就加 `allow_http_upstream: false`）；
  `allow_http: true` 的站点行为不变。http 地址的私网目标照旧被拒（`api_base_private_target`，scheme 放开不等于放开私网）。
- **界面**：渠道抽屉的 API 地址是 `http://` 时（不分大小写、忽略首尾空白）在输入框下提示明文传输；设置页「上游访问策略」编辑器多一个
  「渠道 API 地址允许 HTTP」开关（缺省开，没写 `allow_http_upstream` 也显示为开），原「允许 HTTP 上游」改名「其它地址允许 HTTP」，
  列表徽标分成「渠道…」「其它地址…」两条；保存时显式写出三个布尔，未识别字段照旧保留。

**验收**：`ssrf::tests::http_policy_is_decided_per_purpose`（真值表：缺省 / 老策略行 / 强制渠道 https 而放开其它 / null 当没写）；`console_ssrf`
（缺省下公网 http 建渠道与改地址都过、私网 http 照拒；`allow_http_upstream:false` 后 http（含大写 scheme）被拒而 https 照过；`allow_http:true` 不放开渠道地址、
却放开令牌端点；令牌端点缺省仍仅 https）与 `console_channel_test`（回环地址被私网闸而不是 scheme 拦下）；前端 e2e：抽屉提示（大小写 / 空白 / 清空）、
设置页两个开关互不牵连并保留未识别字段、列表徽标，五处变异（去掉提示、提示区分大小写、缺省读成关、保存丢键、徽标无视新键）均被抓住。

### 11.53 渠道测活与真实请求走同一条路（2026-11-01）

起因：站长把一台 new-api 站点配成 `anthropic` 渠道，地址先后填成 `https://<ip>:8893/v1`、`https://<ip>:8893`、`http://<ip>:8893`、`http://<ip>:8893/v1`。
审计里的测活结果恰好相反：地址**缺** `/v1` 时带模型的测活 `ok:true`（2.2s，真调通了），而真实请求与「拉取上游」都落在站点的网页前端
（`200 text/html`）上，分别记成 `empty_completion`（502）与 `upstream_models_not_json`（400）；地址**写对**后，带模型的测活反而 404
（`Invalid URL (POST /v1/v1/messages)`），真实请求却是通的。根因是两套约定：真实请求与模型发现都是「`api_base`（已含 `/v1`，缺省
`https://api.anthropic.com/v1`）+ `/messages` / `/models`」，唯独 `probe_request` 的 anthropic 带模型分支在地址后面又拼了 `/v1/messages`。

- **探测改成与流量同一条路**：anthropic 带模型探测 = `{api_base}/messages`；其余协议路径不变。官方端点缺 `anthropic-version` 直接 400，
  探测与模型发现现在都带上网关真实请求同款的头（`anthropic::ANTHROPIC_VERSION` 改为 `pub`，站长在设置里额外配了同名头就用站长的）。
- **2xx 不等于通**：测活（两种范围）与此前就有的模型发现一样，要求 2xx 的体是 JSON，否则 `ok:false`、`error_code: upstream_not_json`，
  `upstream_body` 带体的前 160 个字符（一眼看出打到的是网页）；不带 `http_status`——列表「最近测试」列有它就只显示「HTTP 200」，看不出为什么算失败。
  体读不出来是 `upstream_body_unreadable`；`custom_pass` 是任意路径透传，体不一定是 JSON，不检查。
- **没改**：数据面（真实请求）完全不经过测活代码，订阅（`anthropic_max` / `codex`）与 bedrock / vertex 走各自的探测，不受影响。
  非流式真实请求遇到上游 200 + 非 JSON 仍按成功转发并按估算计费，另案处理。

**验收**：`console_channel_test::channel_test_follows_the_traffic_path_and_a_web_page_is_not_ok`（mock 站点：`/v1/models`、`/v1/messages` 是 API，其余路径 200 网页；
地址含 `/v1` 时带模型测活命中 `POST /v1/messages`、不带模型命中 `GET /v1/models`、拉模型同路，三次都带 `anthropic-version` 与 `x-api-key`；地址缺 `/v1` 时
两种范围都 `ok:false / upstream_not_json`、带网页开头、无 `http_status`，命中路径是 `POST /messages` 与 `GET /models`）与 `admin::probe_request_tests`（三条单测）。

### 11.54 上游 2xx 回了网页不算成功（2026-11-01）

起因同 §11.53：渠道地址缺 `/v1` 时，上游站点的网页前端对任何未知路径回 `200 text/html`。流式请求会因为没有任何输出事件记成 `empty_completion`
（换渠道、不计费），非流式却不会：`attempt_json` 把这页 HTML 当成功补全转发给客户端（还贴着 `content-type: application/json`），
用量解析不出来就走估算，**照常计费**——线上 Claude Desktop 的一次非流式请求就这样记成了 463 / 1 token 的成功；`count_tokens` 把网页悄悄换成
`{"input_tokens": 0}` 回给客户端（客户端据此以为上下文是空的）；embeddings / rerank 同样把网页当成功并按估算付费。

- **判据** `chat::non_json_kind(body)`：2xx 的体不是 JSON 对象就返回它是什么（`empty` / `html` / `malformed_json` / `other`），是则 `None`。UTF-8 BOM
  与前导空白不算错（个别 Windows 上游的 JSON 带 BOM，此前能用，现在也要能用）；用 `serde::de::IgnoredAny` 校验，不分配 `Value`。
- **三处接入**：`attempt_json`（所有入口方言的非流式，在写回执 / 估算用量 / 结算之前）、`count_tokens`（改回 502，客户端自己会退本地估算）、
  `embeddings::forward`（embeddings 与 rerank 共用的候选循环）。流式不用改（空流本来就不计费、换渠道），images 的信封解析本来就严格，audio 的体可以是文本 / 二进制。
- **失败语义**：`Retriable`、错误码 `upstream_error`、`upstream_status` 记真实的 2xx（同 key 重试只对 5xx / 无状态的瞬态失败生效，这种确定性的失败不必再试一遍）、
  `KeyFailure::Transient`（和空流一样计入 key 的失败阈值，指错地址的渠道不会一直吃流量）；换到下一个候选，全部失败回 502。诊断只记种类与长度——
  `upstream_not_json (html, 1166 bytes)`，不留体的内容（体里可能回显提示词，与 `error_details` 不存上游正文同一原则）。
- **界面**：渠道抽屉里 Anthropic / Gemini 的地址只写了主机名（没有 `/v1`、`/v1beta`）时提示要带版本段（OpenAI 兼容不提示：有的厂商本来就不带）；
  行测试返回 `upstream_not_json` 时直说「上游返回的是网页而不是 JSON」；拉取上游模型的 400（`upstream_models_not_json`）也换成同样的说明，
  不再是「请求参数有误（upstream_models_not_json）」。

**验收**：`gateway_non_json_200`（单渠道指到网页：502 `upstream_error`、失败终态行金额 0、无成功记账、余额不动、只请求一次；Anthropic 入口两个候选第一个是网页：
200、只为第二个付费、`failover_count` 1；正常 JSON 对照；`count_tokens` 网页 502 / 正常 42；embeddings 网页换渠道只付 240 micro，单渠道 502 且不扣费）与
`chat::non_json_body_tests`（种类归类、BOM / 空白、诊断文本）；七处后端变异（不检查、不记 2xx 状态、count_tokens 编 0、embeddings 不检查、html / 残缺 JSON 当成功、
不容忍 BOM）与五处前端变异（提示不显示 / 对 OpenAI 兼容也显示 / 带路径也显示、拉取失败回通用文案、测试 toast 丢专用文案）均被抓住。

### 11.55 架构评审第一批：收口重复实现、媒体端点补渠道 key 闸（2026-11-01）

起因：架构评审发现几处「同一件事写了好几份，各份口径不同」：七个计费入口各拼一遍计价上下文与预扣；渠道 key 的
RPM / 当日消费闸只在 chat 里生效；渠道删除、api_key 删除在 store 里各有两三份实现；`okapi-store` 只为一张协议表依赖 `okapi-api`。

- **准入片段收口**（`gateway::admission`）：`calc_context`（计价上下文，含站点本地分钟数）、`limit_caps`、`reserve`（预扣 + 429 映射）。
  chat / embeddings / audio / images / videos / realtime / custom_pass 改用它们；各入口自己的准入顺序（成员月限、分组限流、候选、失败退款）不变。
- **渠道 key 闸各入口一致**（`gateway::key_gate`）：`check` = key 级 RPM + 当日消费上限，chat 主链路、Responses WS、embeddings、images（含流式）、videos、
  audio、realtime 都在真要用某个候选时才判（RPM 是固定窗计数，判一次占一格）；被挡下的候选不算一次尝试，全部被挡回 503 `no_available_channel`
  （与 chat 同口径）。count_tokens 不花钱，只判 RPM（`rpm_ok`）。`rpm_limit <= 0` 一律当作不限（此前 chat 当作全挡、count_tokens 当作不限；控制台没有写这一列的入口）。
  custom_pass 绑定的是渠道而非 key 候选，没有这道闸。
- **当日消费在落账处累加**（`AppState::record_key_spend`）：成功落账（`log_type = 2`）且带 `channel_key_id` 的账，在
  `settle_success` / 后台补写 / 重试日志补写三处插入成功时累加 `spend:ck:*`；同一 request_id 只落账一次，不会重复。此前只有 chat 的成功结算与重试补写会累加，
  媒体端点的花费 least_usage 与日消费上限都看不见。chat 的选路反馈只剩时延 EWMA（`record_channel_key_latency`），媒体请求不进时延样本（出图、转写的耗时与对话不可比）。
- **媒体端点落 `client_ip`**：embeddings / audio / images / videos / custom_pass 的结算与失败账、realtime 的会话账都记来源 IP（此前只有 chat 记；
  `settings.record_ip_log` 开关照旧在 `prepare_settlement` 统一生效）。
- **单删渠道与批删同口径**：`DELETE /admin/channels/{id}` 改走 `mutate::delete_channel`，软删的同时停用其下 key（`status = 2`）；
  删掉只有测试在用的 `admin::soft_delete_channel`。退出登录作废会话 key 的裸 SQL 收进 `admin::soft_delete_session_keys`。
- **删掉没有调用方的 store 函数**：`mutate::{ChannelPatch, patch_channel, delete_api_key, set_api_key_status, api_key_owner}`、`admin::claim_redemption`
  （不带事务的版本一调用就作废兑换码却不入账）、`egress::resolve_for_channel`、`listing::role_user_count`，连同 7 个 `.sqlx` 缓存。
- **协议目录挪到 `okapi-domain::provider_contract`**：存储解码与适配器注册共用；`okapi-store` 不再依赖 `okapi-api`（改 usage 解析不再连带重编 store / ledger）。
- **providers 样板**：`error::classify`（reqwest 传输错误分类，原先四份逐字相同）、`openai::status_error`（非 2xx → `Status`，九处逐字相同）。
- **日志标签**：`anthropic_max` 渠道的上游端点记成 `/v1/messages`（此前落到 `/v1/chat/completions`）；`AppState.gemini` 从未被读，删掉。

**没动**：价目目录 `okapi_pricing::catalog` 仍留在 pricing（挪去 console 会丢掉 pricing crate 的禁浮点 / 禁 panic 守卫）；各入口的 failover 循环语义不同（images 非幂等只对
401/402/403/429 换渠道、audio / realtime 只发一次），只统一了闸，没统一循环。

### 11.56 依赖方向：gateway / worker 不再引用 console（2026-11-01）

角色之间的依赖只许一个方向：console、worker → gateway，反过来不行（gateway 是数据面，也是眼下各角色共用的内核所在）。
此前有 8 处反向引用，挪到它们真正的归属后归零，行为不变：

- **SSRF 校验** `console/ssrf.rs` → `gateway/ssrf.rs`：管理面写入、网关的图片批量绑定与视频下载跳转、worker 的通知 webhook 共用同一套判据。
  §11.31、§11.52 里的 `console::ssrf` 指的就是它。
- **看板查询缓存的类型与构造** → `gateway::state::{QueryCache, build_query_cache}`：缓存本体本来就挂在 `AppState` 上，网关构造状态时不该引用 console。
  读写（`allowed`、`query`）仍在 `console::stats_cache`。
- **会话 cookie 名与解析** → `gateway::auth::{SESSION_COOKIE, session_id}`：网关校验会话绑定的登录 key 时要用，控制台的登录 / 会话管理照旧从这里取。

之后若把 gateway 里各角色共用的部分（error / extract / state / auth / ssrf 等）抽成独立模块或 crate，这几项随之一起走。

### 11.57 各角色共用的底层抽成 `kernel`（2026-11-01）

gateway 原先兼做「数据面」和「各角色共用的底层」：console 对 gateway 的引用里，大半是错误类型、提取器、客户端识别这类
与数据面无关的东西。不依赖数据面的那部分挪到新模块 `crate::kernel`，行为不变：

| kernel 里的模块 | 内容 |
|---|---|
| `kernel::error` | `AppError`、各存储 / 账本 / 定价错误的转换、协议错误壳、Retry-After |
| `kernel::extract` | 返回 `AppError` 合同的 `Json` / `Path` / `Query` / `Multipart` 提取器 |
| `kernel::clients` | 客户端类型识别、来源 IP 与信任代理策略 |
| `kernel::ssrf` | 出站地址的 SSRF 校验（入参改为 `&PgPool`，此前要整个 `AppState` 只为取 `pg`） |
| `kernel::pricing_loader` | 从 PG 装载价簿 |
| `kernel::sched_redis` | 调度用 Redis 门面 `SchedulerRedis` 及其各领域子模块 |

规矩：kernel 不引用 gateway / console / worker 的任何东西；三个角色都可以引用 kernel。为此先切断了三处与数据面的牵连：
按入口协议生成流内错误事件的 `stream_error_event` 从 error 挪到 `gateway::ingress`（它要用 `Ingress`）；渠道准入被挡的
`blocked()` 从 `account_control` 挪到 `kernel::sched_redis::channel_permit`，前缀改成常量 `CHANNEL_CONTROL_PREFIX`，
两边共用；ssrf 的入参如上。

`AppState`（`gateway::state`）与鉴权（`gateway::auth`）仍在 gateway：AppState 的字段（上游客户端、图片对象存储、额度策略缓存……）
与方法（结算重试、候选缓存、额度预判……）都挂着数据面，鉴权又读写 AppState。console 现在对 gateway 的引用主要就是这两个
（state 74 处、auth 21 处），其余是它真要调用的数据面能力（playground、测活、OAuth 刷新、诊断）。拆开 AppState 之后它们才能进 kernel。（同日 §11.58 已拆：共用状态与鉴权进了 kernel。）

早先章节里的 `gateway::extract`、`gateway::clients::TrustPolicy`、`gateway/sched_redis.rs`、`console::ssrf` / `gateway/ssrf.rs` 指的就是上表这几个模块。
`scripts/guard-error-codes.py` 对 `Self::new(StatusCode::…)` 的扫描限定在 error.rs 所在路径，已随之改成 `kernel/error.rs`——不改的话这几处
error_code 会被静默漏扫（CI 照样绿）。

### 11.58 AppState 按用途分组，共用状态与鉴权进 `kernel`（2026-11-01）

`AppState` 原先是 38 个平铺的字段，各角色共用的连接与数据面专用的缓存、闸、上游客户端混在一起，
console / worker 拿到的永远是整个数据面。现在拆成两层，行为不变：

| 位置 | 内容 |
|---|---|
| `kernel::state::CoreState`（`state.core`） | pg、ledger、sched、pricebook、node、ch、nats、master_key、settings 缓存（连同 `setting_cached` / `try_setting_cached` / `record_ip_log`）、看板查询缓存、在途量计数（`kernel::inflight`）、下线跟踪 `settlements` |
| `state.upstreams` | 七个上游客户端（原 `upstream` 改名 `openai`）与订阅凭证刷新的单飞闸 `refresh_gate` |
| `state.routing` | 模型 / 候选 / 渠道成本 / 账号控制策略 / 负毛利熔断的进程内缓存 |
| `state.health` | 渠道 key 与出口代理的失败标记 |
| `state.flow` | 按用户排队（准入、结算）、结算写入闸、积压上界与泄压态 |
| `state.media` | 图片下载 / 批量提交的并发闸与私有对象存储 |

`AppState` `Deref` / `DerefMut` 到 `CoreState`：`state.pg`、`state.sched`、`state.setting_cached(..)` 这类访问照旧，
测试里改 `state.ch` 之类也照旧；数据面字段要写全组名（`state.flow.settle_backlog_max`）。只用到共用部分的函数收
`&CoreState`，传 `&AppState` 时自动解引用。

鉴权 `authenticate`（连同会话 cookie 与无效 key 计数）挪到 `kernel::auth`，收 `&CoreState`；数据面在它前后另加的
准入（结算积压泄压、key 级 IP 白名单）留在 `gateway::auth::authenticate_data_plane`，成员月限、分组限流、结算计数
也留在 gateway。数据面的方法（预扣、结算、候选、额度预判……）仍是 `impl AppState`，在 gateway 里。

之后若要让 console 的处理器只依赖 kernel，只读共用部分的处理器可以改用 `State<CoreState>`（axum `FromRef`）；
playground、测活、OAuth 刷新、诊断这些确实要调数据面的，继续用 `AppState`。

### 11.59 角色之间的依赖理成一棵树（2026-11-01）

拆 crate 之前先把模块之间的环断开，现在是 kernel ← gateway ← {console, worker}，console 与 worker 互不依赖，kernel 不依赖任何角色。行为不变：

- **对账与修复进 `kernel`**：`kernel::reconcile`（三方对账、漂移复核）与 `kernel::repair`（按 PG 账本重建余额）原在 worker，
  网关的热余额自愈、控制台的手动对账也在调，于是网关反过来依赖 worker。worker 只留定时对账的告警（`worker::reconcile::reconcile_and_notify`）。
- **后台任务策略进 `kernel::policies`**：`RefreshPolicy`（OAuth 预刷新）与 `ProbePolicy` / `EGRESS_PROBE_SETTING`（出口探测）只是 settings 的形状与取值域，
  控制台写入时校验、网关核实出口时读、worker 按它跑；跑的循环仍在 worker。
- **原在 crate 根的共用模块进 `kernel`**：config、shutdown、margin（负毛利熔断表）、text、security_headers、mail、ops。
  `mail::Mailer::from_state` 改收 `&CoreState`（只读 settings）。`okapi::config` / `okapi::mail` / `okapi::margin` / `okapi::ops` / `okapi::shutdown`
  由 lib.rs 再导出，bin 入口与集成测试的写法不变。

### 11.60 bins/okapi 拆成四个角色 crate（2026-11-01）

在 §11.59 把依赖理成树之后，`bins/okapi` 的库按角色拆成独立 crate，行为不变：

| crate | 内容 | 依赖 |
|---|---|---|
| `crates/okapi-kernel`（约 8k 行） | 原 `kernel`：错误、提取器、共用状态、鉴权、调度 Redis、SSRF、价簿装载、配置、发信、运维监控、对账 / 修复、后台任务策略 | 只依赖底层库 crate |
| `crates/okapi-gateway`（约 28k 行） | 原 `gateway`：数据面 | kernel |
| `crates/okapi-console`（约 26k 行） | 原 `console`：控制面（编进二进制的前端产物由主程序经 `embed_web_assets` 注册） | kernel、gateway |
| `crates/okapi-worker`（约 3k 行） | 原 `worker`：异步面 | kernel、gateway |
| `bins/okapi` | bin 入口、迁移工具与门面 lib：`okapi::{kernel, gateway, console, worker}` 及 `okapi::{config, mail, margin, ops, shutdown}` 都由它再导出 | 以上四个 |

- **路径**：门面让 `okapi::gateway::…` 等写法与拆分前一致，bin 入口与集成测试没改。各 crate 内部的 `crate::<自己>::` 改成 `crate::`，
  引用别的角色写 `okapi_kernel::` / `okapi_gateway::`；`pub(in crate::<角色>)` 改成 `pub(crate)`。
- **可见性**：跨 crate 用到的 49 处 `pub(crate)` / 私有项按编译器报错放宽成 `pub`，其余不动。
- **依赖**：每个 crate 的 `[dependencies]` 只列它源码里用到的；`bins/okapi` 的 dev-dependencies 补上集成测试与 `examples/loadgen` 用到的。
  发布构建照旧 `cargo build --release --bin okapi --features embed-web`（`embed-web` 与 rust-embed 在主程序 crate，启动时把查找函数注册给 console；只改前端时 console 不重编。前端产物路径仍是 `../../frontend/dist`）。
- **脚本**：`api-surface.py` 改为扫描门面与四个角色 crate，路由只许出现在 gateway / console（端点集合不变，348 条）；
  `guard-error-codes.py`、`guard-deploy-manifests.py` 里写死的文件路径随之更新。文档里指向 `bins/okapi/src/<角色>/` 的链接都改到新位置。
- **日志 target 变了**：tracing 的 target 来自模块路径，`okapi::gateway::…` 现在是 `okapi_gateway::…`。默认过滤（`info,sqlx=warn`）与运维日志面板不按 target 过滤，
  只有自己设 `RUST_LOG=okapi::gateway=debug` 之类的要改写成 `okapi_gateway=debug`。
- **编译**：改控制面只重编 okapi-console 与门面（约 26k 行，原先是整个 66k 行的库）；改 worker 约 3k 行；console 与 worker 互不依赖，可以并行编译。改 kernel 仍会带动全部。

### 11.61 集成测试按 crate 拆开（2026-11-01）

§11.60 之后 122 个集成测试仍全在 `bins/okapi/tests`：它们同属依赖四个角色的 `okapi` 包，改哪个角色都要把 122 个测试目标全部重编。
现在每个测试按它（连同 `#[path]` 引进来的 support 文件）实际用到的角色放进对应 crate：

| 位置 | 套件数 | 放进来的条件 |
|---|---|---|
| `crates/okapi-gateway/tests` | 45 | 只用到 gateway 及以下 |
| `crates/okapi-console/tests` | 40 | 用到 console、不用 worker（含 5 个借控制面接口造数据或核对结果的 `gateway_*`） |
| `crates/okapi-worker/tests` | 8 | 用到 worker、不用 console |
| `crates/okapi-store/tests`、`crates/okapi-providers/tests` | 2 + 1 | 只用到这两个底层 crate：`channel_pools`、`schema_shape`；`responses_ws_transport` |
| `bins/okapi/tests` | 26 | 同时用 console 与 worker 的端到端，以及迁移工具（`migrate_*`）、真实二进制（`gateway_shutdown`） |

- **support 文件**：只有一个 crate 用的跟着它走；三个跨 crate 共用的放在使用方共同依赖的最低一层——`published_pricing.rs`、`raw_ws.rs` 在 okapi-gateway，
  `paged_lists.rs` 在 okapi-console，上层的测试用相对 `#[path]` 引用。只许顺着依赖方向引：console / worker / 门面的测试可以引 gateway 的 support，反过来不行。
- **路径**：搬走的文件不再经门面，`okapi::gateway::…` 写成 `okapi_gateway::…`，`use okapi::{console, gateway}` 写成 `use okapi_console as console;`
  加 `use okapi_gateway as gateway;`；留在门面的测试照旧写 `okapi::…`。测试逻辑没有改动。
- **依赖**：各 crate 的 dev-dependencies 只补它的测试用到的；门面删掉不再用到的 7 个。
- **怎么跑**：测试目标名（文件名）不变，`scripts/test-isolated.py` 与 CI 的逐套件报告按目标名收集，不受影响；
  单跑一个套件要换包名，例如 `cargo test -p okapi-gateway --test gateway_m1`、`cargo test -p okapi-console --test console_manage`。
- **效果**（实测：`touch` 一个 crate 的 `lib.rs` 后 `cargo test --workspace --no-run`，数重编的集成测试目标）：改 okapi-console 重编 66 个（console 40 + 端到端 26），
  改 okapi-worker 重编 34 个（worker 8 + 端到端 26），改 okapi-gateway 重编 119 个（它下游的全部）；拆之前这三种情况都是 122 个。

### 11.62 控制面读设置收进 `CoreState`（2026-11-02）

console 里六处各自手写 `SELECT value FROM settings WHERE key = …` 的地方，改调 `CoreState::setting_fresh`
（`try_setting_cached` 缓存未命中时也走它），这条 SQL 只剩一处：

| 位置 | 设置键 | 读不到库时 |
|---|---|---|
| `auth_web::site_base_url`（邮件链接、OAuth 回调、支付回跳用的站点地址） | `site_url` | 报错，同原来 |
| `oauth::load_provider`、`oauth::list_providers` | `oauth_providers` | 报错，同原来 |
| `pay::load_cfg`（易支付 / Stripe 配置） | 调用方给的键 | 报错，同原来 |
| `pay::aff_reward`（充值返利） | `aff_percent_bp` | 按 0 处理、不挡充值，同原来 |
| `admin::get_setting`（`GET /admin/settings/{key}` 回显） | 路径里的键 | 报错，同原来 |

- 这几处**故意不走**设置缓存（moka，60 秒 TTL，跨副本靠 TTL 收敛）：站点地址拿来拼认证链接，OAuth 与支付配置里是凭据，
  回显要读最新值，管理员改了都得在每个副本上立刻生效；`console_smtp` 的找回密码用例就钉着 `site_url` 这一条。
  缓存只给展示、遥测这类读到旧值也无妨的设置用。
- `aff_percent_bp` 设置页存的是 JSON 数字，写成数字字符串的也认——和原先 SQL `(value #>> '{}')::bigint` 收的范围一样。
- 其余直读没动：`mcp_write_enabled`（MCP 写工具总闸）在 SQL 里做布尔转换与缺省；kernel 的 SSRF 策略、SMTP、草稿底价，
  store 的出口缺省与保留月数，worker 的毛利熔断与通知都只拿到 `PgPool`，读法也各有转换。

### 11.63 定价发布只有一条路径（2026-11-02）

REST `POST /admin/pricing/publish` 与 MCP 写工具 `apply_pricing` 原来各写一遍「读规则 → 读草稿底价 → 全量编译 → 存快照发 epoch →
NATS 广播」，现在都调 `admin::publish_pricing_inner`。

- REST 的 `expected_base_per_1m_micro` 传进这个函数，和编译、快照用的是同一次读到的底价；不符仍回 400 `pricing_base_changed`。
  MCP 不带它：它的 dry-run 只回模型数和分组数，没有底价可比对。
- 编译失败的 warn 日志随之对两条路径都打（原来只有 REST 打）。
- 鉴权、审计与发布人仍各归各的调用方：REST 记 `admin:{actor_user_id}` 审计，MCP 记 MCP 审计、发布人取密钥的 `user_id`。

### 11.64 前端语言包按语言、按 admin 分块下载（2026-11-02）

原来 `lib/i18n.ts` 静态引入两种语言，全站共享块 478 KB 里约 365 KB 是语言包，登录页、门户、公开价目页都要整份下载。

- 每种语言拆成两块各自成 chunk：通用包 `locales/{lang}.ts`（admin 以外的命名空间）由 `initI18n` 按当前语言下载，下载完再挂 React；
  `locales/{lang}.admin.ts`（admin 命名空间，约占原语言包六成）由 `/admin` 路由的 `beforeLoad` 调 `loadAdminCopy` 下载，
  到位前不渲染管理端。切语言时把已用到的块一并补齐；zh 的模型编辑器覆盖（`model-editor-zh.ts`）分别并进两块。
- 构建实测：共享块 478 → 108 KB；门户与公开页首屏的文案块 en 74 KB / zh 71 KB（zh 另加 8 KB 模型编辑器覆盖）；
  admin 块 en 107 KB / zh 96 KB，只在进管理端时下载。
- 为此先把门户与公开价目页用到的 admin 键搬到 common / portal / logs / catalog（角色名、密钥启停、套餐名与额度、日志详情字段、
  倍率名、模型规格词表，文案不变），`admin:keyTotal`（七个管理页当通用计数用）改为 `common:totalCount`。
- 守卫（`guard-i18n-keys.py`）：
  - 从每个 /admin 以外的路由（含根布局）顺着运行时 import 走，走到的文件里出现 admin 键就失败——那里 admin 包还没下载，会露出原始键。
  - 死键报告，只报不拦：语言包里有、代码里找不到引用的叶子键（写死的键字符串、复数形式、引用上级对象、模板字符串前缀都算引用）。
    整个命名空间都被动态拼键的（`logs:${key}` 之类）证不了死，只报个数。本次按报告删掉 159 个键（admin 137 个）。
- 渠道控制项的三个标签原来在渲染时拼 `admin:` 前缀，是 admin 唯一的整命名空间动态拼键，改成在配置里写全键。

### 11.65 前端 query key 全部出自工厂，跨实体失效集中写（2026-11-02）

写操作后按前缀失效依赖「key 都从 `lib/query-keys.ts` 的 `qk` 来」，此前有三类例外：

- **字面量 key 8 处**（系统监控 3、试用台 2、门户日志汇总、日志页的密钥筛选、发布价格后的失效）。实例：发布价格只失效
  `['public-pricing']`，试用台的模型目录挂在 `['playground-catalog', userId]` 下，最多旧 60 秒。现在它们都在工厂里声明，
  试用台目录挂到 `qk.publicPricing` 前缀下；日志页的密钥筛选挂到 `qk.keys` 下，建 / 删密钥后一起失效。
- **调用点自己拼的分页 / 筛选变体 18 处**（`[...qk.adminPlans, pager.offset, pager.limit]` 之类）：工厂里补了
  `xxxPage(…, page)`、`adminGroupOptions`、`adminModelTemplates`、目录分页与详情、首页区间等，调用点直接传 pager。
  实体搜索框与管理列表第一页本来就共用缓存，现在两边同一个工厂函数；渠道那一路原来少了状态筛选那一位、其实没共用上。
  `ChannelsPage.tsx` 那一处等手上未提交的改动落地后再换成 `qk.adminChannelsPage`（key 形状已一致）。
- **跨实体失效各处手写**：`lib/invalidate.ts` 按实体登记连带关系——出口（代理、代理组、缺省出口、渠道行上的生效出口）、
  站点设置（总表、单键与派生视图：门户公告、注册策略、OAuth 登录方式、试用台预设、模型价格的基准价）、价格发布、
  用户详情、登录会话。保存后已用 `setQueryData` 回填单键的四张卡片（注册、公告、通知、SMTP）走 `invalidateSettingViews`，
  只刷总表与派生视图、不重读单键——它们的用例数着请求次数，防的是更早发出的读取把刚保存的快照盖回去。
  顺带补上了数据保留月数改完不刷新设置总表的漏洞。只刷一个前缀的照旧直接调 `invalidateQueries`（剩 21 处）。

`scripts/guard-query-keys.py`（CI 前端 job）拦截 `queryKey: ['…']` 与 `setQueryData([…])` 等字面量 key（允许跨行写法）。

### 11.66 前端接口层：一个端点一个函数一个类型（2026-11-02）

前端类型全部手写，后端 console 的响应多用 `json!` 拼、没有可生成类型的结构体，所以**暂不做代码生成**（那要先把约 770 处
`json!` 改成类型化 DTO）。约定改为：每个 feature 一个 `api.ts`，一个端点对应一个取数函数和一个响应类型，别的 feature
要读这个端点就 import 它，不再各写一份（样板：`channels/account-controls/api.ts`）。这次先收拢已经分叉的几处：

- `GET /api/me/keys`：门户密钥页、试用台、日志页的密钥筛选、新手引导各写了一份行类型（试用台的 `model_allowlist` 是
  `unknown`，密钥页是 `string[]`），现在都用 `portal-keys/api.ts` 的 `MyKey` / `fetchMyKeys`，字段照后端 `portal/keys.rs`。
- `GET /admin/roles`：角色页与用户抽屉的 `RoleRow` 合成 `roles/api.ts` 一份。
- 渠道协议的缺省地址不再在前端手抄：抽屉只认 `/admin/channels/providers` 的 `default_base`（后端注册表），注册表明说没有
  缺省地址的协议才必填；目录还没到或不认识的协议前端不判必填，保存时后端照样校验。e2e 的协议目录桩补上了与后端一致的
  `default_base`。`apiBasePlaceholder` 只剩输入框占位示例。
- `apiFetch` 增加 `headers`（额外请求头，鉴权与 Content-Type 仍由它设置）：试用台参数接口原来自己拼鉴权头调 `fetch`，
  登录 key 失效时不触发复核与登出，现在走 `apiFetch`；成功状态码配非 JSON 体仍按上游异常处理。

其余内联的 `apiFetch` 调用（115 个文件里 224 处）按 feature 逐步迁，改到哪个 feature 顺手收进它的 `api.ts`；管理端日志页的
行类型随 `AdminLogsPage.tsx` 的拆分收进 `admin-logs`。

### 11.67 前端共享件挪出 feature，analytics 与 stats 不再互相引用（2026-11-02）

依赖方向定为 `routes → features → components / hooks / lib`，下层不引上层。此前有几处倒挂：

| 原位置 | 现位置 | 谁在用 |
|---|---|---|
| `features/analytics/types.ts`（立方体端点的响应类型）+ `advanced-search.ts` + `search.ts` 里的 `cubeParams` / `effectiveDays` | `lib/cube.ts`（新增 `CubeQuery`，`AnalyticsSearch` 在它之上加视图参数） | 分析页、首页、质量页、渠道健康时间线、管理端日志、用户 / 密钥的用量列 |
| `features/analytics/FreshnessNotice.tsx` | `components/freshness-notice.tsx` | 分析页、质量趋势、收入卡 |
| `features/analytics/UsageCell.tsx` | `components/usage-cell.tsx` | 用户列表、管理端密钥列表（analytics 自己并不用） |
| `features/stats/DaysPicker.tsx` | `components/days-picker.tsx` | 分析页、质量页、收入页 |
| `features/public-pricing/VendorIcon.tsx` | `components/vendor-icon.tsx`（入参改成只要 `{ name, icon? }`） | 价目页、试用台、模型页、渠道的模型选择 |
| `stats/types.ts` 的 `WARN_BP` / `BAD_BP` | `lib/health.ts` | 渠道列表与时间线、统计卡片、用量拆分表 |
| `users/types.ts` 的 `roleLabel` / `BUILTIN_ROLES` | `lib/roles.ts` | 顶栏（`components/layout.tsx` 原来反向引用 users）、个人中心、用户列表与抽屉 |
| `portal-overview/types.ts` 的 `Scope` | `hooks/use-usage-scope.ts` | `components/usage-scope.tsx` 原来反向引用 portal-overview |

- analytics ↔ stats 的环（分析页借 stats 的 `DaysPicker` 与阈值、stats 借 analytics 的 `FreshnessNotice` 与 `Freshness` 类型）随之拆掉；
  `components/`、`hooks/`、`lib/` 里已没有 `@/features/…` 的引用。
- `stats/types.ts` 暂时转出 `WARN_BP` / `BAD_BP`：渠道列表的 `ChannelHealthCell.tsx` 手上有未提交的改动，等它落地再改引 `lib/health`、删掉转出。
- 有业务归属、被别的 feature 复用的组件留在原处，作为那个 feature 对外的入口：`models/model-input`（候选来自已配置的模型目录）、
  `entity-search/EntitySearchInput`（本来就是单独的目录）、`logs/LogSummary`（日志汇总；管理端日志与密钥用量抽屉复用是正当的）。

### 11.68 列表页骨架收成三件共用件（2026-11-02）

套餐、角色、分组、渠道池、计价规则、代理与代理组、门户密钥、团队、用户、管理端密钥、兑换码、模型定价这些分页列表，
各自逐字重复「分页查询 + 四态三元」。现在：

- `hooks/use-paged-query.ts`：`usePagedQuery({ queryKey: (page) => …, queryFn: (page) => … })` 把 `usePagination`、按页取数、
  翻页保留上一页数据（`keepPreviousData`）合成一处，返回 `{ query, pager, rows }`；`pagedPath(path, page, filters)` 拼
  `?limit=&offset=` 再接筛选（空值不带，顺序与原来一致，e2e 里按查询串断言的用例不受影响）；`withFilters(patch)` 是
  「改筛选写进地址并清掉页码」的 search 更新（用户、密钥、兑换码、模型定价、质量页）。
- `components/ui/list-state.tsx`：`<ListState query skeleton empty>` 出错（带重试）→ 首次加载骨架 → 空态 → 表格。
- `lib/load-all.ts`：选择器要的全量目录（代理、渠道池、已配置模型三份几乎相同的翻页循环）合成 `loadAll(base, id)`：
  首个请求取接口缺省页（不带 total 的老接口一次回全部），不够再按 200 一页翻；后端忽略 offset、total 不合法、未到 total
  就回空页时报错。渠道池与模型原来就这么取（e2e 钉着这个请求序列）；代理的首个请求原来带 `limit=200&offset=0`，现在一样不带。
- 代理页的工具栏改用共享 `Toolbar`，计数按页头约定写成朴素文字，不再套 `Badge`。

不做通用增删改框架：各页的行渲染、删除提示与抽屉差别很大，抽象只会多一层参数。统计卡片（`stats/*Card`）的接口回
`total_items`、带时间窗，形状不同，没套进来；渠道列表 `ChannelsPage.tsx` 等手上的改动落地后再换。

### 11.69 前端大文件按已有边界拆开（2026-11-02）

只搬代码、不改行为（声明原样平移，import 按用到的名字裁剪），e2e 全量与拆之前同样通过：

| 文件 | 拆法 |
|---|---|
| `admin-logs/AdminLogsPage.tsx`（976 行） | 内部本来就是独立函数：`search.ts`（检索草稿 ↔ 地址 ↔ 查询参数）、`types.ts`（行类型、统计类型）、`api.ts`（`useAdminLogs`）、`RangePicker` / `StatBar` / `FilterBar` / `LogTable` / `RefundInline` / `RowDetail` 各一个文件、`export-csv.ts`；页面本体剩 98 行 |
| `channels/ChannelDrawer.tsx`（840 行） | 15 个表单状态与由它算出的校验进 `drawer/use-channel-form.ts`；四个页签各成一个分区组件（`ConnectionSection` / `ModelsSection` / `ScheduleSection` / `BehaviorSection`，开头从表单状态里解构要用的名字，JSX 原样平移）；请求头 / 注入字段编辑器进 `drawer/request-editors.tsx`，每把 key 的调度与凭证状态进 `drawer/key-panels.tsx`。抽屉本体剩提交用的 4 个 mutation、页签与分区编排（194 行）。仍是一个抽屉：新建与编辑共用表单状态，分区只按页签显示 |
| `proxies/ProxiesPage.tsx`（488 行） | 两张互不相干的表各成一个文件（`ProxyList` / `GroupList`），共用的工具栏进 `ListToolbar.tsx` |
| `auth/LoginForm.tsx` | 密码登录、注册即登录、OAuth 回调三处「兑换会话 key → 存起来 → 进门户」合成 `enterPortal` |
| `routes/portal.security.tsx` | 唯一把业务 mutation 写在路由文件里的页面：组件挪到 `features/security/SecurityPage.tsx`，路由文件只剩挂载 |

`ChannelsPage.tsx` 手上有未提交的改动，没动；等它落地再把 8 个 mutation 收成 `useChannelActions`。

### 11.70 线上日志排查（2026-11-06）：被拒 beta 自愈、count_tokens 换候选、两处告警噪声

读第 32 次部署之后的应用日志（WARN 以上）加 ClickHouse 请求日志，逐条归因。起因是线上一度出现订阅账号的 `count_tokens` 被上游以
「未知 beta」400 拒绝、网关回 502；顺着这条链路收拾了同类的几处，另有两处纯噪声（没人受影响，但淹没真正要紧的告警）。

- **订阅适配器：被点名拒收的 beta 去掉重发并记住**：同一个 beta 是否被接受取决于端点与组织，抓包里看不出来。真机自己有一份「被拒 beta」闩锁
  （二进制里的 `requestLatches.refusedBetaHeaders`），碰到 400「Unexpected value(s) `x` for the `anthropic-beta` header」就把点名的 beta 去掉重发、
  之后不再带。`anthropic_max` 的 `messages` 与 `count_tokens` 现在照做：点名了本次请求里**非必备**的 beta（必备的 `claude-code` / `oauth` /
  `interleaved-thinking` 永不拉黑，缺了订阅路径本身就过不了）时，去掉它们重发**一次**，并按账号记一小时（账号 UUID；只导入了 token 的用 token 哈希，不存 token 本身）；
  之后一小时这个账号一开始就不带。点名的东西不在请求里的 400、重发后仍 400 的，原样交回调用方。一个被拒的 beta 不该变成客户端可见的错误。
- **`count_tokens` 一个候选失败就整体 502**：原先只取第一个放行的 Anthropic 候选，任何失败都是 502。一个账号的组织禁用 OAuth（403
  `oauth_not_allowed_for_organization`）会让所有计数失败，哪怕另一个账号能答。现在最多试三个候选；全部失败且每个都是「端点不存在」（404 / 405 / 501）就回
  **501**（真机收到 501 会改用一个 token 的采样计数，而不是粗估），其余仍是 502；请求体本身改写不了（本地就能判断的 400）立即回、不换候选；
  上游 200 回网页的 502 不变（可能先换候选再 502）。仍然不返回估算值（"不给假数"的约束没动）。
- **用量端点被组织拒绝后每小时重试**：同一个 403 `oauth_not_allowed_for_organization` 也出现在额度观测上——这是组织策略，不是抖动，等到一小时的退避上限再试仍是同样的答案，
  同一个 key 每两小时记六条 warning。现在 permission_error 类的 403 之后下一次尝试等**六小时**，其余失败仍走指数退避（120 秒起翻倍、上限一小时）。
- **没人用的死代理每十分钟一条 warn**：代理 3 不通了、也没有渠道用它，出口探测每十分钟记一条 warning（上次看已连续失败 53 轮）。现在没有渠道使用的代理在第 1、3 轮
  和每 36 轮（约六小时）warn，其余记 debug；有渠道在用的代理仍每轮 warn；`egress_down` 通知不变。

没动的：①11-04 一次 `claude-sonnet-5-5` 的 400「To turn thinking off on this model, send thinking {type: between_tools}」只出现一次，等再现、知道是哪类请求触发再决定要不要反应式重试；
②代理 3 本身该停用或删除，归用户；③渠道 1 的组织级 OAuth 限制是外部原因（现在计数会换账号、额度观测六小时才问一次）。

**验收**：`tests/anthropic_beta_refusal.rs`（脚本化的本地服务端：重发一次并按账号记住、别的账号不受影响、其它 400 原样交回）、
`gateway_non_json_200` 的 `count_tokens_fails_over_when_the_first_account_is_refused` 与 `count_tokens_reports_a_missing_endpoint_as_501_and_other_refusals_as_502`
（原有的网页 502 用例不变）、`quota` 与 `egress_probe` 各一个单测；变异检查：不重发 / 首个失败即返回 / 缺端点仍 502 三处各被对应用例咬住。

### 11.71 媒体端点按注册表选渠道；落账的身份字段一处填（2026-11-06）

起因：架构评审遗留的两处「同一件事写了好几份」。媒体端点各写一份 provider 黑名单，五份口径不一：embeddings 放行 gemini，
realtime 放行订阅渠道，五个端点都放行 custom_pass 和注册表外的 provider。七个计费入口逐字段拼 `SettlementInput`，
媒体失败账（`failure::Guard` 兜底写的那条）因此一直没有来源 IP 和客户端类型。

- **媒体面声明进注册表**（`registry::MediaSurface`、`ProviderDescriptor.media`，替代只给这几处筛选用的 `chat_only`）：

  | provider | embeddings / rerank | audio | images | videos | realtime | 图片批量 |
  |---|---|---|---|---|---|---|
  | openai、openai_compat | ✓ | ✓ | ✓ | ✓ | ✓ | |
  | azure | ✓ | ✓ | ✓ | | | |
  | gemini、vertex | | | | | | ✓ |
  | anthropic、anthropic_max、bedrock、codex、custom_pass | | | | | | |

  候选统一走 `candidates::media`：取模型的候选，排成 failover 序，只留声明了这一面的，再过毛利护栏，一个不剩就回 503。
  图片批量的可选渠道和请求里的 `provider` 校验也查注册表。和此前黑名单的差异只有「放行 → 排除」，没有反方向的：
  - gemini 不再接 embeddings / rerank。这条路径按 OpenAI 形态调用：渠道没配地址时，会带着 Gemini 的 key 打到 api.openai.com，
    回 401 后这把 key 被判成失效。
  - codex、anthropic_max 不再接 realtime。另外四个端点早就排除了它们。
  - custom_pass 不再接五个媒体端点。它只走 `/pass/{id}`，那里有路径白名单和按次计费；此前它的 models 里列了模型，
    媒体请求就会绕过白名单直打它的地址。
  - 注册表外的 provider 也排除。控制台本来就建不出这种渠道。

  2026-11-06 核对：线上渠道里没有这几种组合，媒体端点也没有请求。
- **渠道级开关统一**：每一面都认渠道的 `capabilities.<面> = false`（embeddings / audio / images / videos / realtime；
  图片批量认 `batch_images` 与 `images`），只有布尔 `false` 算关。此前只有 realtime 和图片批量认，所以 `images = false`
  现在对同步出图也生效。
- **落账的身份字段一处填**（`admission::Origin` / `Payer`）：入口取一次请求来源（客户端类型 + IP），由 `Payer::settlement`
  填好请求 id、用户、key、分组、节点、来源、池与订阅窗口。结果字段缺省是「失败、没扣钱、没选上游」的零值，各入口写
  `SettlementInput { 结果字段…, ..payer.settlement(…) }` 覆盖。`failure::Guard` 也带着来源，所以媒体失败账从此记
  client_ip 与 client_type。realtime、custom_pass 的类型仍是固定的 `realtime`、`custom_pass`。图片批量按落库时冻结的批次行结算，不在此列。
- **chat 不再被反向引用**：模型解析与候选缓存（`resolve_model_cached`、`cached_candidates`）挪到 `candidates`，
  上游失败的分类（`failure_kind_of`、`non_json_kind`）挪到 `upstream_failure`。媒体端点、图片流、count_tokens 和
  `AppState::candidates_for_model` 改为引用这两处，chat 自己照旧经根模块引用。

**验收**：注册表单测锁住上表；`candidates` 单测覆盖声明和开关（只有布尔 false 算关）；
`gateway_embeddings::embeddings_skip_channels_that_do_not_serve_the_surface` 验证 gemini、custom_pass、`embeddings = false`
三种渠道都不被选上，也不算 failover；`gateway_images::image_failure_refunds_and_records_a_failed_terminal` 新增断言，检查失败账的 IP 和客户端类型。

### 11.72 模型 RPM 管到媒体端点；chat 方言矩阵穷举匹配；媒体按池策略选路（2026-11-07）

起因：§11.71 之后评审剩下的几处。`model_rpm_limits` 只在对话和 count_tokens 上查，媒体端点不受限。chat 的三张矩阵
（构造请求体、推理强度、分派）按方言字符串匹配、带 `_` 兜底，加一种操作时编译器不会指出漏掉的分支。账单上的上游端点
标签和诊断里每次尝试记的端点是两张表，口径不同。媒体端点不看池的选路策略，一律加权随机。

- **用户×模型 RPM 管到媒体端点**（`admission::check_model_rpm`，对话与 count_tokens 也改用它）：
  - 新增检查的入口：embeddings、rerank；audio 的 speech / transcriptions / translations；images 的 generations / edits
    （同步、流式；异步任务在执行时查，被拒时任务失败，和执行时被分组限流拒掉一样）；videos 只在创建时查，轮询和取片不算；
    realtime 在握手时查，一条会话算一次。
  - 查在成员月限、分组限流之后、预扣之前，超限回 429 `rate_limited`（param `model_rpm`），被拒的请求不预扣。
  - 计数和对话、count_tokens、图片批量共用一个（`rl:{uid}:m:<model>:rpm:<分钟>`）。
  - custom_pass 不在内：请求里没有模型，计费模型是渠道配的。
- **chat 三张矩阵按「入口 × `plan.operation`」穷举匹配**（`chat/upstream.rs`）：不再出现方言字符串，也没有 `_` 兜底。
  编计划时就排除的组合（Messages 入口配 Gemini 方言、Responses / Compact 操作配别的入口）单列一臂，回 `unsupported_endpoint`。
  逐个组合核对过，每种组合用的转换器和传输都和原来一样。
- **上游端点标签由计划推导**（`ExecutionPlan::endpoint`）：账单与日志的 `upstream_endpoint`（`chat::pump::upstream_endpoint`）
  和诊断里每次尝试记的端点用同一个值；`infer_via` 改为接收调用方给的标签，此前它按 `inference::Surface` 另记一张表。
  - 账单标签除 Vertex 外不变。Vertex 改记真实路径：Claude 是 `/publishers/anthropic/models/{model}:rawPredict`
    （流式 `:streamRawPredict`），Gemini 是 `/publishers/google/models/{model}:generateContent`（流式
    `:streamGenerateContent`）。此前一律记 `/publishers/{publisher}/models/{model}:predict` / `:stream`。
  - 诊断里的端点因此变了的：bedrock 由 `/v1/messages` 变成 `/model/{model}/invoke…`；vertex、gemini（此前记 `generateContent`）、
    azure（此前记 `/v1/chat/completions`）都改记各自的真实路径。其余不变。
  - 编不出计划的候选发不到上游，标签记空串。
- **媒体端点按池的选路策略排**（`candidates::media` 与对话共用 `candidates::queue`；额度排序同对话，`QuotaOrder::of`）：
  - least_latency、least_usage、least_concurrency 池在同一优先级层内按读数排 failover 序。priority_weighted 和 soonest_reset
    仍是加权随机：soonest_reset 读的额度观测只有订阅渠道才有，媒体渠道没有。
  - least_latency 的时延样本仍只来自对话，媒体请求的耗时与对话不可比，不进样本；没有样本的 key 按层内中位数排。
  - least_concurrency 池里媒体请求和对话一样登记在途（同一份 `conc:ck:*` 租约），对话读到的在途数包含媒体请求。
    realtime 会话整段算一个在途：`ChannelPermit::acquire_parts` 加了 `count` 参数，custom_pass 按渠道直达、不登记。
  - 出口轮换组每次请求重抽（经 `CandidateIter`）。此前媒体在候选缓存的 5 秒内一直用同一个出口。
  - `AppState::candidates_for_model` 没有调用方了，删掉。

2026-11-06 只读核对线上：没配 `model_rpm_limits`；没有 bedrock、vertex、gemini、azure 渠道；池策略只有 priority_weighted 和
soonest_reset，也没有轮换组。以上几项对线上都没有影响。

**验收**：
- `billing_surface_parity::model_rpm_limits_every_model_billed_endpoint`：chat、images、audio.speech、videos 各打两笔，
  embeddings 之后接一笔 rerank，第二笔都回 429 `model_rpm`；chat 之后的 realtime 握手也被拒；被拒的请求账本里没有事件。
- `execution_plan` 单测拿原来那张标签表对照每种编得出计划的组合，只有 Vertex 不同；`pump` 单测检查编不出计划时记空串。
- `gateway_embeddings` 两个端到端用例：least_usage 池里四笔都落到当日消费少的 key；least_concurrency 池里慢请求在途时
  登记一份，结束后退回。
- `gateway_realtime::a_least_concurrency_pool_counts_a_realtime_session_in_flight`：会话期间在途一直是 1，断开后归零。

### 11.73 对照 new-api 补差距（2026-11-07）

用户问「我们中转站和 new-api 的差距还有哪些」，对照 new-api rc.48 源码与 rc.49 发布说明（我们这边按 dd3162f 查代码），
挑出五项先做：`/v1/models` 带规格、渠道主动探测与自动恢复、重试 / 禁用策略可配、渠道上游余额定时刷新、Gemini 工具 schema 清洗与
Anthropic API-key 渠道转发 beta。README「明确不做」的（长尾供应商专属渠道、订阅账号池转售、后台一键自升级、沙盒插件运行时、
内置敏感词中间件）不在其内。

- **`/v1/models` 一个响应两边都能读**：原先每个模型只有 `id` / `object` / `owned_by`。现在同一条还带 Anthropic `models.list` 的
  `type` / `display_name` / `created_at`（RFC 3339）/ `max_input_tokens` / `max_tokens`，OpenAI 的 `created`，管理员在模型配置里填过的
  `context_window` / `max_output_tokens` / `description`，以及放进 `okapi` 扩展对象的厂商、类型、模态和能力白名单；列表本身带
  `has_more` / `first_id` / `last_id`。没填的字段不出现，不按名字猜。`capabilities` 这个名字没占：Anthropic 的是对象、我们的是布尔表，
  混用会让严格的解析失败，所以放在 `okapi.capabilities`（只列明确为 true 的）。
  - 实测依据：本机 Claude Code 2.1.311 在设了 `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` 时请求 `GET {base}/v1/models?limit=1000`，用
    zod 校验 `{data:[…]}`，只保留 id 含 claude / anthropic 的条目，`/model` 选单的标签取 `display_name`、说明取 `description`（缺了就显示 id 与
    "From gateway"）。旧响应能过校验，只是没有显示名；新响应经同一个二进制验证，缓存里是 `{id, display_name, description}`。
  - **没做 Codex 目录**：Codex 0.166 只有两种情况会向端点拉 `/models`——ChatGPT 登录，或自定义提供方设了 `model_catalog_url`
    （内置 openai 提供方改 `openai_base_url` 也不拉，请求日志里没有）。拉的是 Codex 自己的 `ModelInfo` 目录（`{"models":[…]}`，四十多个字段），
    OpenAI 形状解析不了，退回「Model metadata not found，用兜底元数据」。要支持得照上游目录原样透传，没有真实 Codex 账号无法验证，
    且只有设了 `model_catalog_url` 的用户受益。new-api 同样不对下游提供这个目录（只用它发现模型名）。
  - 验收：`models::tests` 两条（一条条目同时满足 OpenAI 与 Anthropic 读者、能力只列明确为 true 的且排序；一条没填的字段不出现）、
    `gateway_models_list` 补了字段断言；三处变异（去掉 `type`、`capabilities` 与 Anthropic 撞名、缺省窗口按猜的补）各被单测抓住。
- **渠道 key 后台探测与自动恢复**（缺省关）：被动的 key 状态机只在真实请求踩到时才变——凭证失效（6）要人手动复活、配额耗尽（4）等到次日
  0 点、长冷却（2）等到期。new-api 有定时测渠道 + 自动启用，我们补上同类能力，但按自己的状态机做：worker 新增 `channel_probe`，读
  `settings.channel_probe_policy`（`enabled` 缺省 false；`mode` = `recover` 只探被摘出轮转的 key、`all` 连正常的也探；`interval_secs` 60–86400
  缺省 900 是同一把 key 两次探测的最小间隔；`concurrency` 1–8；`batch_size` 1–200），对 key 发一次 16 token 的最小补全（挑渠道里排第一个
  此刻真能被调用的**对话**模型：模型表里启用、种类是 chat、在该 key 的 `model_subset` 内；过 `model_mapping`；只探 `/models` 会对一个实际 403 的
  模型报通，所以一律模型级）。探通：被摘出轮转的放回（冷却保留失败计数——半开，同「冷却到期自动恢复」；限流 / 配额 / 失效清零，失效同时清最近错误），
  正常的清失败计数；探不通：被摘出去的原样不动，`all` 模式下正常的 key 按真实失败登记（同一张 `failure_kind_of` 表，401 + 凭证被拒的体直接判失效，
  5xx 计瞬态，请求级和连接级失败不动 key）。2xx 的体不是 JSON 对象（站点的网页前端回 `200 text/html`）不算通。
  - **不碰的**：控制面「停用」一把 key 也写 2，但冷却期是空的（`patch_channel_key` 清掉）——那是人工决定，探测只认**带冷却期**的 2；
    停用 / 软删的渠道、不在任何池里的渠道（谁都打不到，别白花上游额度）、订阅 OAuth 与云厂商（bedrock / vertex）与 `custom_pass`
    （凭证流程不同或没有通用的最小补全；`PROBEABLE_PROVIDERS` = openai / openai_compat / azure / anthropic / gemini）、`settings.health_probe = "off"`
    的渠道（单渠道退出）、出口不可用的 key（探测绝不退回直连换 IP 去试）。
  - 多副本：每把 key 的探测由 Redis `probe:ck:{id}`（SET NX EX，TTL = 间隔）选出一个副本，占位同时是「最近探过」的标记；Redis 不可用时放行。
    结果写进渠道列表「最近测试」同一处（`ch:test:{channel}`，带 `auto: true` 与 `key_id`）。
  - 实现上把控制台「测试」按钮的请求拼装（`probe_request` / `with_protocol_headers` / `probe_body_problem` / 凭证头）挪到 `okapi_gateway::channel_probe`，
    控制台与 worker 共用；`admin/settings.rs` 写入 `channel_probe_policy` 时校验形状；设置页目录（`setting-catalog.ts`）给了条目，用通用 JSON 编辑。
  - 验收：`policies` 单测两条（缺省关、取值域与未知字段）；worker `channel_probe` 集成用例五条——被摘出轮转的 key 探通放回且各状态的计数口径正确、
    人工停用的不被探；仍探不通 / 200 网页不算通；`all` 模式下正常的 key 401 判失效、5xx 计瞬态，`recover` 模式不碰正常的 key；退出探测 / OAuth key /
    非对话模型 / 不在池里的渠道都不探；同一把 key 在间隔内只探一次。
- **重试与失效判定可配（`settings.request_policy`）**：new-api 的请求策略页能调重试次数、可重试状态码、自动禁用的状态码与关键词；我们原来全写死——
  尝试次数在 chat / 图片 / 视频 / 向量各有一个常量 3，失败归类是一张固定的表。现在 `request_policy` 可调，**缺省就是现行行为**，写了才变：
  - `max_attempts`（1–10，缺省 3）：一个请求最多试几个渠道 key，chat / responses / messages / WebSocket / 向量 / 图片 / 视频 / count_tokens 都按它。
  - `retry_statuses`（状态码范围数组，如 `["404", "520-529"]`）：内置重试矩阵之外，上游回这些码时也换渠道重试。只给对话 / 向量 / 计数——
    图片、视频、语音不是幂等的，重发可能让上游重复出东西，它们的重试矩阵刻意更窄，不受影响。被重试的码不动 key 状态（404 说明不了凭证）。
  - `invalid_statuses`、`invalid_keywords`：上游回这些码、或错误正文（前 16 KiB，不分大小写）含这些词，按「凭证失效」登记 key；`quota_keywords`：按
    「配额耗尽」登记（冷却到次日 UTC 0 点）。优先级 凭证失效的码 → 凭证失效的词 → 配额耗尽的词，都先于内置的表（站长点名的以他说的为准）。被策略判成账号级
    故障的错误同时算「可换渠道重试」——问题在这把 key，不在请求。
  - 都是**追加**：内置的重试矩阵和账号级错误识别（`account_fault`）照常生效，策略只多认几种；关键词统一小写、去重，每类最多 32 条、每条 ≤ 64 字符。
  - 取用方式：数据面路由的中间件（`request_policy::scope`）每个请求开头取一次策略（`AppState::request_policy`，10 秒进程缓存，写设置时随路由缓存一起失效，
    多副本靠 NATS 广播）放进任务本地；`failure_kind_of` / `retriable` / 各处尝试上限在需要时读它，没有作用域（测试、worker、控制台试用台进程内直接调处理器）
    就是缺省策略。Responses WebSocket 的会话任务与每个请求的任务都是升级后另起的、不继承任务本地，所以每个 WS 请求在自己的任务开头再取一次（长会话里改了策略，下一个请求就生效）。写入 `request_policy` 时控制台校验形状与取值域。
  - 验收：kernel 单测五条（缺省不变、范围写法、关键词大小写与优先级、只扫正文开头、坏值全拒）；网关单测一条（作用域内追加、作用域外只有内置的表）；
    `gateway_m2_sched` 四条端到端——`max_attempts` 缺省 3 / 调成 1 / 调成 5 各试几个渠道、404 默认原样回给客户端而点名后改投下一个渠道且不动 key、
    内置认不出的账号级 400 靠关键词点名后改投并把 key 登记成失效 / 配额耗尽、写设置后策略缓存随路由缓存一起失效；`gateway_responses_ws`、
    `gateway_embeddings`、`gateway_messages` 各一条（WebSocket 请求、向量请求、count_tokens 也受 `max_attempts` 约束）；`console_manage` 写入校验。端到端用例只填**自己网关状态**的
    设置缓存、不写共享的 `settings` 表——同库并行的其它用例读到的仍是缺省策略，不会被 `max_attempts: 1` 误伤。
  - 变异检查（把一个决策点改坏，看对应的测试红不红）：重试上限（chat、向量）、WebSocket 请求取策略、中间件、缓存失效、状态码 / 关键词判定与优先级、
    关键词大小写与只扫正文开头、取值域、控制台写入校验，共 18 处改坏，16 处被抓住（`count_tokens` 的上限是补了端到端用例之后才抓住的）。**图片、视频两处的上限没被抓住**：它们和其它端点调同一个
    `request_policy::max_attempts()`，但这两个套件里原本就没有「第一个渠道失败、改投第二个」的夹具，端到端没有专门用例；改这两处循环时要自己留意这个旋钮。
- **渠道上游余额定时刷新、低余额通知与停调**：控制台「查询余额」（§11.33）只在人点的时候查一次，列表上的余额很快过时，渠道用光了要等客户端开始
  4xx 才知道。new-api 有「更新所有渠道余额」和「余额不足自动禁用」；这里补上定时的那一半，**缺省关**（`settings.channel_balance_policy.enabled`）。
  - 刷新：worker 任务 `channel_balance`（和 `channel_probe` 同一套骨架）对 openai / openai_compat 渠道的**第一把静态 key**（同按钮口径，探针按主机选：
    new-api dashboard、DeepSeek、SiliconFlow、OpenRouter、Moonshot）查一次余额，写进和按钮同一处留痕（`ch:balance:<id>`，列表的 `last_balance` 自动更新，
    多一个 `auto: true`）。`interval_secs`（300–86400，缺省 3600）是同一渠道两次刷新的最小间隔，`concurrency`（1–4）、`batch_size`（1–200）限每轮的量。
    渠道 `settings.balance_refresh = "off"` 退出；官方 `api.openai.com` 没有给 API key 用的余额接口，不查；已停用（手动）的渠道也刷新——才看得出因余额低停掉的何时可以回来。出口不可用的 key 不查，绝不退回直连。
    查不到（上游报错、形状认不出）时留痕和渠道状态原样不动。
  - 低余额规则在**渠道**上：`settings.low_balance = {"threshold_micro": N, "action": "notify" | "stop"}`。金额是上游余额接口报的那个货币的 micro 整数
    （列表里 `balance_micro` 同一个单位，美元和人民币各算各的）；余额**小于等于**阈值算低。`action` 缺省取全局 `low_action`（缺省 notify）。没写
    `low_balance` 的渠道只刷新、不通知、不停。写入渠道设置时控制台校验形状（阈值 0 ~ 10^15、动作只认两个值、不认识的字段拒绝）。
  - 低了以后：发 `channel_balance_low` 通知（通知多路里新增的事件，设置页的事件清单和文案同步加了；载荷是 `channels: [{channel_id, name, currency,
    balance_micro, threshold_micro, action, stopped}]`）。只在**转入低**时发一次，仍低则每 24 小时提醒一次——靠 Redis 里的「低」标记
    （`ch:lowbal:<id>`，90 天 TTL，仍低时续期）判断；通知多路自己的频率闸（`min_interval_secs`）若恰好压住了它，最迟 24 小时后补一次提醒。
    动作是 `stop` 时，同时把渠道停用（状态 2），清路由缓存（NATS 广播），留一条审计 `channel.low_balance_stop`。
  - 余额回到阈值之上：渠道**还停着、且标记上记着是这里停的**，才自动再启用（审计 `channel.low_balance_resume`，不发通知）；标记清掉。管理员自己停的渠道
    没有这个标记，余额再多也不动；低的时候管理员又自己启用的渠道，`stop` 动作下下一轮会再停一次（要留着就改成 notify 或去掉阈值）。停 / 启用都是
    条件更新（`WHERE status = 旧值`），读状态到写状态之间管理员动过它就让位给人。Redis 丢了标记的最坏后果是停掉的渠道要人工启用，不会误启用别人停的。
  - 取舍：只用一次读数就停，不等第二次确认——余额是预付费口径，晚一个间隔多花的钱比误判一次更实在；但开 `stop` 前要先在列表里确认该渠道显示的余额对得上
    （有的中转站对不限额的 token 报 `hard_limit_usd: 0`，阈值设 0 就会把它停掉）。只查第一把 key，多 key 渠道各 key 额度不同时看的是第一把。
  - 实现上：余额的探针、解析和请求从控制台挪到 `okapi_gateway::channel_balance`（控制台按钮和 worker 共用，错误归因 `BalanceError` 由控制台映射回原来的
    响应码）；`ChannelBalancePolicy` / `LowBalance` 在 kernel 的 `policies`（控制台写入校验、worker 读取共用）；多副本靠每个渠道一个 Redis 占位
    （SET NX EX，TTL = 间隔）；商店查询 `balance_targets` 用运行时 `query_as`，不动 `.sqlx`。
  - 验收：kernel 单测三条（缺省关且不停、取值域、渠道规则的读法与边界）；worker 单测七条（官方 OpenAI 不查 + 判断表：健康不动 / 转入低只通知一次 / 提醒到期 / 已停不重复停 /
    人停的不启用 / 管理员重新启用后再停）；`channel_balance` 集成九条（进程内 dashboard 替身 + webhook 接收端）——定时回填列表且间隔内不重查、notify 只通知一次并在 24
    小时后提醒、渠道自己的动作压过全局缺省、stop 停用 + 审计 + 充值后自动启用且启用无通知、人停的不启用、读不到不动、坏规则忽略、退出 / 非 openai 协议 / 已删除
    的渠道不查、出口不可用的渠道不直连、停用 / 启用的条件更新；控制台写入校验（全局策略与渠道设置各一组）；控制台原有的余额接口用例原样通过。
  - 变异检查（读哪些渠道、读数怎么留痕、通知 / 停用 / 启用的每个判断、阈值与动作的读法、控制台校验）共 23 处，全部被抓住——其中「把非 openai 协议的渠道也选进来」第一次没被抓住
    （任务本来就会跳过它，只有跳过的计数不同），补了「候选里根本没有它」的断言。
- **Gemini 工具 schema 清洗**：Gemini 的 `functionDeclarations[].parameters` 只认一小撮 OpenAPI 字段，多一个整条请求 400（`Unknown name "additionalProperties"`）。
  OpenAI 侧客户端导出的工具参数几乎每个对象都带 `additionalProperties` / `$schema`，pydantic / zod 的还有 `$ref` / `$defs`、`anyOf: [{…}, {type: null}]`、
  `type: ["string", "null"]`、整数 enum、`format: uri`、不在 `properties` 里的 `required`——原先 `convert_tools` 把 `parameters` 原样塞进去，这些请求在 Gemini
  渠道上全是 400（new-api 对此有白名单清洗，我们没有）。新模块 `convert/gemini_schema.rs`：
  - 只留 Gemini 认的字段；能等价改写的改写——`$ref` 沿文档内 JSON pointer 内联（循环、过深 6 层、外部或悬空的收成裸 `{"type": "object"}`）、`anyOf` 里的
    `{"type": "null"}` 变 `nullable`（只剩一个分支就并回本节点）、`oneOf` 当 `anyOf`、`allOf` 合并（`properties` / `required` 取并集）、类型数组取第一个非 null 并 `nullable`、
    元组 `items` 取第一个、`const` 字符串变单值 enum、`enum` 里的 null 变 `nullable`；
  - 不能表达的丢掉：非字符串 / 非字符串类型的 enum、Gemini 不收的 `format`（字符串只留 `date-time`，整数 `int32` / `int64`，数字 `float` / `double`）、`default: null`、
    不在属性里的 `required` / `propertyOrdering`；int64 边界写成 `3.0` 的改成 `3`；嵌套超过 32 层只留类型与说明；
  - 没有参数的函数（对象且没有属性）不带 `parameters` 字段（Gemini 不收 `properties: {}`）；原先缺 `parameters` 时补的 `{"type": "object"}` 也一并去掉；
  - 已知有损：自由形式的字典（没有 `properties` 的对象）Gemini 描述不了，只剩 `{"type": "object"}`；数组没写元素类型补 `items: {"type": "string"}`；没有任何类型线索的叶子当字符串。
    这些都丢「约束」而不丢「结构」，模型照样看得到有哪些参数、各是什么类型。结构化输出的 `responseJsonSchema` 本来就收标准 JSON Schema，没动。
  - 验收：模块内 7 条单测（典型导出 schema 逐字比对、无参数函数、allOf / oneOf、enum、无类型与退化节点、「输出里只有白名单字段且清洗是不动点」、200 层深不爆栈）；
    `convert_gemini` 一条经 `request_openai_to_gemini` 的端到端（additionalProperties / `$ref` / 类型数组 / 整数 enum 都到不了上游，无参数函数不带 `parameters`）。
  - 没做：用 `parametersJsonSchema`（新版 Gemini 才认）原样发 misfit 的 schema——要兼容老端点，选了清洗。
- **Anthropic API key 渠道转发客户端的 `anthropic-beta`**：Claude Code / SDK 靠这个头开 `effort`、`interleaved-thinking`、`context-1m`、`files-api`、`fine-grained-tool-streaming` 等功能；
  订阅账号路径早就合并转发它，**API key 渠道却把客户端的这行整行丢掉**（`prepare_anthropic` 只在客户端画像接管时才碰它），功能悄悄失效，或者上游因缺 beta 直接 400。现在：
  - 没有客户端画像（模拟 Claude Code）接管时，messages 与 count_tokens 都带上客户端的 beta：渠道自己配的（`extra_headers` 里的 `anthropic-beta`）在前，客户端的随后，去重，
    **发一行**（渠道配的那行从 `extra_headers` 摘掉，免得发出两行同名头）。画像接管时一个字不动，仍由画像管 beta。
  - 客户端的值先过形状闸：只放行形如 `prompt-caching-2024-07-31`（小写字母 / 数字开头，其后小写字母、数字和 `-_.`，≤ 64 字符），最多 32 个，别的直接丢，不把任意字符串写进上游头。
  - 自愈：上游 400「Unexpected value(s) `x` for the `anthropic-beta` header」点名拒收时，去掉点名的重发一次，并按这把 key 记一小时（之后一开始就不带）；不是点名 beta 的 400、
    点名的值这次请求里没发，都原样交回。渠道自己配的 beta 永远不被自愈丢掉（站长明说要发的，被拒就是错误）。
  - 实现上把订阅路径里的「拒收闩锁」（`REFUSED_BETAS`、解析 400、去掉点名值重发一次）挪到共用的 `beta_latch` 模块，订阅路径（记录归属是账号）和 API key 路径（归属是 key 的哈希，
    不存凭证本身）共用同一份；订阅路径的行为不变（必备的三个 beta 仍不丢）。
  - 验收：`anthropic_beta_forwarding` 八条（messages 与 count_tokens 转发、没带就不发、渠道配的与客户端的合成一行、形状不对的不转、最多 32 个、拒收后去掉 / 按 key 记 / 别的 key 照带、
    count_tokens 同样自愈、渠道配的不被丢且别的 400 不重发、客户端画像接管时 beta 一行不多）；`gateway_messages` 一条端到端（客户端头经网关到 key 渠道，messages 与 count_tokens 各一次）；订阅路径原有的 `anthropic_beta_refusal` 两条不变。
  - 变异检查共 31 处（Gemini 清洗的每条规则、转发的每个判断、共用闩锁的几处），30 处被抓住；「画像接管时不碰 beta」第一次没被抓住，补了画像用例；唯一没被抓住的是
    `unknown-keys-kept`，它是等价改动——白名单在构造节点时就只复制认得的字段，收尾的 `retain` 只是第二道保险，去掉它输出不变。

### 11.75 登记 Claude Fable 5.2（2026-11-09）

用户：「Fable 5.2 发布了，查下价格、配置，加到支持列表里」。发布当天对照 platform.claude.com 的模型页（`models/fable-5-2/overview`）、what's new、迁移指南与定价页逐项核对：

- **规格**：模型 ID `claude-fable-5-2`（Google Cloud、Foundry、Claude Platform on AWS 同名，Bedrock 为 `anthropic.claude-fable-5-2`；Foundry 另有快速模式的独立模型 `claude-fable-5-2-fast`）；
  上下文 1M、最大输出 128K；自适应思考恒开（`thinking` 的 `enabled` / `disabled` 返回 400），强制 `tool_choice`（`any` / `tool`）返回 400，文档要求不传 `temperature` / `top_p` / `top_k`；
  effort 五档（`low` / `medium` / `high` / `xhigh` / `max`），API 缺省 `high`；`computer_20251124` 在 Bedrock 以外返回 400；要求 30 天数据保留（零留存下不可用）。这些与 Fable 5.1 是同一份合同。
- **价格**（USD / 百万 token）：输入 8、输出 40，5 分钟缓存写 10、1 小时缓存写 16、缓存读 0.20（输入价的 0.025 倍，与 5.1 同一倍率）；Batch 五折（4 / 20）；快速模式 16 / 80（两倍，不进预设）。
  比 Fable 5.1（10 / 50）便宜 20%。Claude Mythos 5.2 规格与价格相同，只对通过 Anthropic 验证计划的组织开放，不进预设（5.1 的 Mythos 也没有）。
- **登记两处**：①前端模型预设（模型表单的「官方预设」，现 33 条）加 `claude-fable-5-2`：核对日期单独记 2026-11-09（其余仍是 2026-09-30，所以 e2e 不再要求全部相同，只要求日期格式正确且不早于批次日期）；
  ②`model_parameters.rs` 的 Anthropic 精确 ID 表：Fable 5.2 与 Mythos 5.2 并入五档、缺省 `high`、不收采样参数（与 5.1 同一份合同）。
- **没动**：价目目录快照（LiteLLM，约 3900 条）没有 5.2 这一条——它是社区价表的整体快照，选了预设时本来就不查目录；要补就整体跑 `scripts/refresh-pricing-catalog.py`，会带进上游这段时间的所有变动，另做。
  请求路径上没有按模型名写死的价格或限制：运行时「支持」仍由管理员在模型定价里建 `claude-fable-5-2`、发布价格并加进渠道的模型列表决定（未定价的请求会被拒）。

**验收**：`model_parameters::tests::fable_and_mythos_5_2_share_the_5_1_contract`（已知、五档、缺省 high、与 5.1 逐字段相同、不收 temperature、`minimal` 档被拒、5.3 不在表里仍透传）与 `native_effort_survives_adaptive_thinking` 的 Fable 5.2 一行；
前端 `model-config.spec.ts` 的预设白名单用例（33 条、来源域名、核对日期格式、Fable 5.2 的价格 / 缓存倍率 / 规格 / 来源）；`tsc -b`、`oxlint`、clippy 1.99 干净；
变异检查：预设里改输入价 / 输出价 / 缓存读 / 上下文 / 最大输出 / 核对日期 / 显示名、整条删除，八处都被白名单用例咬住。

### 11.76 渠道列表显示 Fable 周用量（2026-11-10）

用户：「渠道列表也显示下 fable 用量」。Max 订阅账号除了 5 小时和 7 天两个窗口，还有一条只管 Fable 的周限额，真机 `/usage` 里叫「Current week (Fable)」。

- **数据从哪来**：读 Claude Code 2.1.321 二进制里 `/usage` 的实现——用量应答（`/api/oauth/usage`）多一个 `limits[]` 数组，按模型分的周窗口是其中 `kind: "weekly_scoped"` 的项：
  `scope.model.display_name`（服务端给的标签，如 `Fable`）、`percent`（0–100）、`resets_at`（Unix 秒的数字，或 RFC 3339 字符串，真机两种都认）。
  真机再按一份「纳入额外用量的模型」白名单（缺省 `Fable` / `Fable 5` / `Fable 5.1`）筛一遍。没有真实订阅凭证可以拉一份原始应答来对，所以这里照二进制里的读法实现，并对形状做防御性解析：
  缺字段、畸形的项直接跳过，不影响另外两个窗口。
- **只展示，不管放行**：`Snapshot` 新增 `scoped` 列表（`ScopedWindow { model, used_percent, resets_at, window_secs }`；空时不写，旧记录读回来是空），**不放进 `windows`**——
  `windows` 里任何一个窗口 100% 都会让账号整体零余量（`headroom`），`next_reset` 与额度预判也只看 `windows`。Fable 周限额用尽只说明这个模型族暂时不能用，其它模型照旧可用，
  不能因此把账号摘掉；渠道配的 7 天百分比上限同样不套在它身上。目前只收名字带 fable 的项（名字只许字母数字与 ` ._-`、≤ 40 字符）；Sonnet / Opus 有自己的顶层窗口，不重复收。
- **界面**：渠道列表行与编辑抽屉里的额度条，在账号的 5 小时 / 7 天之后多一条 Fable 周用量（行内标签是模型名，悬停与读屏名为「Fable · 7天」），颜色规则同其它条；
  渠道的上限竖线只画在账号 7 天窗口上，Fable 那条不带。
- **不确定的地方**：线上订阅账号的真实应答里有没有这个 `limits[]` 项、`display_name` 是不是正好叫 `Fable`，部署前核对不了；没有这一项时界面与之前完全一致。
  上线后看渠道列表行有没有 Fable 那条；没有就读一次某个订阅账号的额度观测（Redis 里 `quota:ck:<key id>` 的 JSON，不含凭证，看有没有 `scoped`）或用量应答的键，再调。
  **上线后已核对（2026-11-10 01:52–01:57Z，第三十八次部署后各轮询一轮）**：四把 Anthropic 订阅 key 的额度观测里都出现了 `"scoped":[{"model":"Fable","used_percent":0,"resets_at":…,"window_secs":604800}]`，
  形状与读二进制得到的一致；Codex 那把没有。

**验收**：provider 单测三条（`the_fable_weekly_window_is_shown_but_never_gates_the_account`：Fable 100% 时账号 `headroom` 仍是 80、`windows` 仍只有两个、Sonnet 项不收；
`scoped_windows_accept_both_reset_formats_and_ignore_malformed_rows`：小数向上取整、两种重置格式、缺百分比 / 名字带标签 / 非对象的项跳过；`a_snapshot_without_scoped_windows_keeps_its_old_shape`：空列表不写、旧记录读得回来）；
网关 `account_control` 27 条单测（含额度预判）；前端 `channel-controls.spec.ts` 一条（列表行与抽屉里都出现 `Fable · 7天额度用量`、值 37，账号两个窗口各自的值不变，抽屉里只有账号 7 天窗口一条 80% 上限竖线），
渠道 / 额度 / OAuth / 模型配置相关 e2e 一并回归；变异检查：不画 Fable 行 / 上限竖线套到 Fable 上 / 行内标签不是模型名 / 抽屉标签不是模型名 / 读屏名缺窗口，五处都被那条用例咬住。

### 11.77 渠道额度上限：任何渠道都能按成本 / Token 封顶（2026-11-13）

用户：「渠道没有限制额度功能」。查下来确实如此：订阅渠道能按上游窗口设百分比上限（`quota_limits`），折在「调度 → 订阅额度与授权」里；
API key 渠道在界面上什么上限都设不了。早先那套「请求数 / Token / 成本」的本地限额在 10 月初整套停用了（`usage`，只读入、不生效），
接替它的 `local_tokens` 后端对任何渠道都生效，界面却只在订阅渠道露出；金额这一项干脆没有了。key 级的 `daily_spend_cap_micro` 网关一直在判，但没有接口也没有界面能设。

- **策略**：`account_control` 多一项 `local_cost: { cap_micro, period }`，和 `local_tokens: { cap, period }` 并列，任何渠道都能设；周期共用一个
  `LocalPeriod`：`total`（缺省，累计总量、不重置）/ `day` / `week` / `month`（机器时区的自然周期，周一起；Token 上限从此也能按月）。
  `cap_micro` 取 1 到 2^53−1，0、小数、未知周期都拒绝。
- **数什么**：成本数的是这条渠道已落账的**上游成本**（`billing_records.upstream_cost_micro` = 模型标价 × 渠道相对成本系数，媒体端点同样有），
  不是向用户收的钱——站长要管的是「这条渠道花了我多少」；成本未知（NULL，例如带未定价的服务端工具）的请求按 0 计，不因此把渠道挡掉
  （停用的那套是「窗口里有一条成本未知就整条渠道不放行」，这是它难用的原因之一）。
- **存储**：`channel_token_totals` 加一列 `cost_micro`，仍由 `billing_records` 的插入触发器在同一事务里累加（成功 2 与流式中断 5；NULL 与负数加 0），
  所以累计值不受账单保留期影响；按周期的读数现算：留存账单 + 归档回执（回执带着 `upstream_cost_micro`），在保留锁下读。
  迁移 `0006_channel_cost_totals.sql`：加列、换触发器函数、把现有账单与回执的成本回填进去（线上有真实数据，不回填的话「累计」会从部署那一刻算起，
  和同一行里含历史的 Token 累计对不上）。`okapi_store::channel_usage::local_usage(pool, channel, period)` 一次读回 Token 与成本（原 `token_snapshot`）。
- **判定**：`account_control::local_block`——先成本后 Token，周期相同只读一次，没设上限的渠道不产生查询；选路前的筛选（`retain_available`）与每次尝试前的
  `admit_with` 都判。到上限 → 候选被排除，诊断里的原因是 `local_cost` / `local_tokens`，按周期的上限带 `resets_at`（周期结束时刻）；
  候选因此全空时这个时刻进 `Retry-After`（和上游额度的窗口重置走同一条路）。读不到用量按挡下处理（`local_usage_unavailable`），不当成没到上限。
  只拦新请求：在途请求结算后才计入，所以可能略超——和 `local_tokens` 一贯的口径相同。**没加缓存**：每次判定读一次库（累计是主键查一行，
  周期是按 `(channel_id, created_at)` 索引的聚合），量大的站点按月聚合会偏重，到时再给读数加短缓存；现有集成测试依赖「落账后下一次判定立刻看到」。
- **管理接口**：`GET /admin/channels/{id}/usage` 多返回 `cost_usage { cost_micro, window_start, window_end }`，`token_usage` 形状不变；两项各按自己的周期给
  （查询参数 `cost_period` / `token_period`，缺省是已配置上限的周期，没配就是累计总量）。保存仍走渠道的 `settings.account_control`，`Policy::parse` 校验。
- **界面**：抽屉「调度」页里把额度相关的并成一段**「额度上限」**（所有渠道都有）：订阅渠道先是「上游订阅额度」（各窗口百分比上限 + 观测到的用量条，原样搬来），
  再是「本站记录的用量」（成本上限 / 周期、Token 上限 / 周期，已有渠道在输入框下显示本周期已记录多少）；API key 渠道只有后者。
  折叠时摘要写明设了什么（`5小时额度 ≤ 80% · 成本 ≤ $50（每月）`），没设是「未设上限」。授权续期单独成段（原先嵌在「订阅额度与授权」里）。
  列表行「···」菜单多一项「额度上限」，直接打开抽屉到这一段并展开。金额按精确小数解析（最多 6 位），不四舍五入。
- **列表**：「额度 / 余额」列——订阅渠道的用量条上，配了百分比上限的窗口画一道刻度（此前只在抽屉里画）；设了成本 / Token 上限的渠道多一组「已用 / 上限」仪表
  （`成本 · 每月 63%`、`$31.87 / $50.00`），到了上限变红并写「已满，X 后恢复」。只有订阅渠道和设了上限的渠道才查用量，上限从列表行自带的设置读，保存后立刻跟着变。
- **日志**：请求诊断「跳过的候选」认 `local_cost`（「成本上限已满」），按周期的本地上限后面带重置时间。
- **回滚**：`account_control` 是 `deny_unknown_fields`，旧版二进制遇到带 `local_cost`（或 `local_tokens.period = month`）的渠道会判成策略无效、整条渠道不可用——
  回滚前先把这些键从渠道设置里去掉；迁移 0006 回滚要删列并换回旧触发器函数、去掉 `_sqlx_migrations` 里的第 6 行（旧版迁移器不认识它）。
- **没做**：key 级的 `rpm_limit` / `daily_spend_cap_micro` 仍然没有界面（它们按向用户收的金额、UTC 日计，口径和这里不同，没有混在一起）；
  「累计」没有「从某天起重新计」的按钮，上游充值后调高上限即可；`docs/provider-architecture.md` 里「本地 Token 上限只在订阅渠道显示」那句没改（该文件有未提交的本地改动）。

**验收**：策略单测（`local_caps_default_to_none_and_keep_their_own_periods`、坏值拒绝）；集成 `channel_controls` 22 条，新增五条——
`local_cost_limit_gates_an_api_key_channel_on_recorded_upstream_cost`（只数已知上游成本，差一微美元不挡，别的渠道不受影响）、
`periodic_local_caps_count_only_the_current_window_and_survive_archiving`（日 / 周 / 月：400 天前的账单不占本周期、归档成回执后读数不变、两项都到报成本）、
`a_settled_request_trips_the_daily_cost_cap_and_the_client_is_told_when_it_resets`（真实链路：结算落成本 → 下一条 503 + `Retry-After` + 诊断带 `resets_at` → 调高上限即恢复）、
`a_capped_channel_is_not_used_while_its_usage_cannot_be_read`、触发器用例加成本；管理接口用例加校验与 `cost_usage` / 周期参数。
相关套件一并回归（网关单测、`egress_proxies`、`pg_settlement`、`quota_forecast`、`schema_shape`、`migrations`、`gateway_oauth_channels`、`gateway_images_contract`、`gateway_token_count`、`gateway_messages` 等 12 组全过）；
`cargo +1.99.0 clippy --workspace --all-targets -D warnings` 干净。迁移的升级路径单独验过：停在 0005、已有账单与回执的库灌 0006，回填值与触发器口径一致、Token 累计不变、新账单两项都累加。
前端 `channel-controls.spec.ts` 34 条（新增五条：任何渠道设成本 / Token 上限、列表「已用 / 上限」与清空即移除、到上限的提示、行菜单直达、百分比刻度只画在对应窗口）、`channel-list.spec.ts` 菜单项；
全量 e2e 793 过，另 5 条是沙盒里固定失败的老用例（按预览端口推地址的三条、读仓库相对路径的一条、窄屏表格那条）。
变异检查：后端 15 处（判定取等、拿 Token 当成本、不判成本、两项混用周期、不带重置时刻、重置时刻不进 `Retry-After`、读不到却放行、周期读数漏回执 / 不限窗口、累计成本读成 0、触发器多算失败记录 / 不挡负数、0 上限放行、接口两处周期取错）、
前端 17 处，全部被用例咬住（前端有两处起初漏网：列表行的刻度画到 Fable 窗口上、授权续期折起后错误消失，已各补一条断言）。

### 11.78 站点公告：多条列表、弹窗开关、未读红点（2026-11-13）

用户：「公告应该是有列表的多条 然后可以设置是否弹窗 没打开过会有红点」。原来只有一条公告（`settings.site_notice`），展示成每页顶上的横幅，关掉按 `updated_at` 记。

- **存储**：换成 `settings.site_notices`——一个数组，每条 `{ id, title, body, level, popup, enabled, updated_at }`，最多 50 条，标题 80 字、正文 4000 字（按字符数）。
  仍然不开新表（§11.12 的判据没变：一个站同时挂着的公告也就几条，写入走现成的设置权限、审计与按键失效）。
  `crates/okapi-console/src/notices.rs`：`valid` 在写入口（`POST /admin/settings`）整份校验——不是数组、缺 `id`、`id` 重复或带非法字符、时间不是 RFC 3339、
  级别不认识、布尔项不是布尔、超长，一律 400 `site_notices`；`published` 给公开接口用，逐条认（库里被手改坏的一条跳过，其余照常），只留已发布且正文非空的，按时间新的在前，只带六个白名单字段。
- **接口**：`GET /api/notices` → `{ data: [...] }`（无鉴权，登录页也要用；60s 进程缓存，本机写入即时失效）。`GET /api/notice` 去掉了，前端是它唯一的调用方。
- **迁移 `0007_site_notices.sql`**：线上可能有一条在用的公告，所以把 `site_notice` 搬成列表里的第一条再删旧键：没有正文的不搬；`updated_at` 是 ISO 时间就原样保留，否则用这一行的写入时间；
  搬过来的这条设成弹窗——原来它是所有人都看得见的横幅，不弹的话只剩一个红点。六种旧值形状（已发布 / 未启用 / 级别与时间不合规 / 超长 / 没正文 / 不是对象 / 没有这个键）用脚本在 0006 的库上验过，
  写出来的形状同时是单测里 `valid` 的一条用例。
- **用户侧**（`components/notice-center.tsx`，顶栏与登录页右上角各放一个）：喇叭按钮，有没看过的公告就亮红点、读屏名带未读数；没有已发布的公告时入口不出现。
  点开是右侧抽屉里的公告列表（新的在前，级别配色沿用原横幅），每条收起时是标题、时间和两行摘要，**点开才算看过**，红点随之消失；另有「全部标为已读」。
  设了弹窗、又没看过的公告进站时一条条弹（新的先弹，带「还有 N 条」），按钮、关闭、Esc、点遮罩都算看过；列表开着时不叠弹窗。原来每页顶上的横幅去掉了（重大通知原先不可关闭，现在一样是点了才算看过，要强提醒就开弹窗）。
- **看没看过记在哪**：这台浏览器的 `localStorage`（`okapi.notices.read` = `{ id: 看过的那一版的 updated_at }`）。公告不登录也能看，没有账号可挂；换设备会再提醒一次，可接受。
  标记时顺手丢掉已经不在列表里的条目；别的标签页看过了，这边的红点跟着灭（`storage` 事件）。改版前关掉横幅时记的 `okapi.notice.dismissed`（那条的 `updated_at`）继续认，已经关掉它的人不会因为改版再被弹一次。
- **再次提醒的规则**：`updated_at` 变了就算新的一版。后台编辑时只有改了标题、正文、级别，或从未发布变成发布才换时间；只动弹窗开关不换——保存前抽屉里有一句话说明这次改动会不会让看过的人再看到未读。
- **后台**（设置 → 站点公告）：从单条表单换成列表 + 抽屉。列表每行标题、发布状态、级别、是否弹窗、摘要和更新时间，可编辑、删除（要确认）；新建 / 编辑在抽屉里，带预览。
  整份写回同一个键：保存前拿当前缓存里的列表改一条再写，两个管理员同时改是后写的赢（公告改动不频繁，没为它加版本号）。高级设置里手加的其它字段原样保留。
  id 用 `crypto.getRandomValues` 生成（`randomUUID` 只在安全上下文里有，站点按 IP 走 http 时没有）。
- **没做**：看过的记录不跟账号走；没有定时发布 / 过期时间；正文仍是纯文本（保留换行），没有 Markdown。
- **【2026-11-14 同日稍后】信纸样式**（用户看了线上：「颜色 符合主题别蓝色浅色框了 有点质感纸信箱的质感」）：公告不再用蓝 / 黄 / 红的浅色底框区分级别，
  弹窗、列表里的每一封、后台预览都换成一张信纸（`index.css` 的 `.letter*`，令牌 `--letter*`，浅色 / 深色各一套）：象牙色纸面（比卡片暖、比便签白）、
  一层极淡的纸纹（SVG 噪点做成 data URI；CSP 只管脚本，图片不受限）、暖褐细边与两层很浅的投影；标题用衬线体，信头下一道双线，正文落在横格线上
  （格线跟着内容滚动、对齐 `leading-7`——`text-sm` 会顺带改行高，组件层的 `line-height` 压不过它，所以写在元素上）。
  级别改成右上角一枚斜盖的墨色印章：提醒是赭黄墨、重大是朱红墨，普通通知不盖章；列表里没看过的那封封口有一枚火漆（仍是红点），信封图标随看没看过在合上 / 打开之间换。
  入口图标从喇叭换成信箱，红点不变；弹窗的「我知道了」是墨色描边按钮，焦点环也换成墨色，不再是主色蓝。用例与断言不变（`data-slot` 与读屏名都没动）。

**验收**：`notices.rs` 单测两条（整份校验的十几种坏值、长度按字符数、50 条上限；公开内容只含已发布、新的在前、白名单字段、坏条目跳过）；
集成 `console_manage`（坏值 400 且一条都不落库、发布后公开接口立刻可见、清空后立刻不再展示）、`console_portal_pages::public_notices_list_what_is_published`、`route_error_envelope`、`console_ops`，
`cargo +1.99.0 clippy --workspace --all-targets -D warnings` 干净；迁移 0007 的六种旧值形状用脚本验过。
前端：用户侧三条（弹窗一条条弹 / 红点 / 逐条点开才算看过 / 换版再提醒 / 记录清理；全部已读、没有公告不显示入口、接口返回畸形数据不影响页面；登录页的入口与弹窗、改版前关掉的横幅不再提醒），
后台九条（读取失败与旧形状不能新建、多条与排序、只改弹窗不换时间、删除要确认、字数与空正文、保存中锁定与失败保留草稿、三种宽度不溢出）；原先靠横幅占位的四处布局用例改成「有公告时顶栏多一个入口」。
全量 e2e 794 过，另 5 条是沙盒里的老失败（按预览端口推地址的三条、读仓库相对路径的一条、窄屏表格那条抖动）。变异检查：后端 11 处、前端 20 处全部被用例咬住——前端有一处起初漏网：公告数据畸形让页面崩掉时，用例在应答到达前就已判定通过，改成等应答渲染后再看。

### 11.79 线上告警日志复查：停用渠道的代理、额度探测被 401（2026-11-21）

读第 48 次部署后的应用日志 + 三天的请求日志、nginx、PG / Redis / CH / NATS 容器日志。应用 ERROR 为零，WARN 只有两类，各修一处：

- **只挂在停用渠道上的死代理每十分钟告警**：代理 2 只绑着已停用的渠道 3，连续 1732 轮（约十二天）探不通，每轮一条「在用的代理不可达」warning，
  还发一次 `egress_down`。停用的渠道不发请求，这个代理其实没人用。`probe_targets` 的「在用」现在只看**启用中**（`status = 1`）的渠道，
  只挂在停用渠道上的代理按「没人用」处理（第 1、3 轮和每 36 轮 warn，不发 `egress_down`）；渠道重新启用后立刻恢复每轮告警。
  删除保护（`proxy_in_use`）不变：停用的渠道仍在引用它。
- **额度探测被 401 只退避、不刷新**：codex 渠道 5 自 11-08 起没有请求，凭证 11-16 自动刷新过一次，之后额度探测每小时 401 一次，key 却一直是正常状态。
  推理遇到 401 会在锁内强制刷新一次再试（§4.3），额度探测以前没有。现在托管刷新（`refresh_mode` 不是 external）的 OAuth key 额度探测被 401 时，
  拿被拒的那个 token 走同一条 `force_refresh_for`：刷新成功就用新 token 再探一次；刷新被 `invalid_grant` 拒绝时由刷新路径把 key 置为失效（status 6，
  `oauth_invalid_grant`），控制台上看得见。每把 key 六小时最多强制刷新一次（Redis `quota:reauth:ck:{id}`），免得端点本身不认这个账号时每次退避到期都轮换一遍 token。

没动的：①渠道 11 是唯一启用的订阅账号，5 小时窗口碰到自己配的 90% 上限后到重置前全部 503（设计如此，是否加账号或调上限归用户）；
②代理 2 本身该修或解绑，归用户；③四次 `/v1/messages` 404 是客户端请求了没登记的模型，这类请求不进请求日志，看不出是哪个模型；
④PG 日志里的两条 ERROR 是取证时手写 SQL 的错，不是应用。

**验收**：`egress_proxies::background_probe_tracks_exit_ip_changes_and_alerts_on_down_proxies` 多一个只绑停用渠道的死代理 parked，两轮后 `egress_down` 里只有 dead；
`channel_controls::a_quota_probe_rejected_with_401_refreshes_the_token_once`（401 → 刷新一次并读到额度、新凭证落库；六小时内再 401 不刷新；invalid_grant → status 6）。
变异检查三处（查询去掉 `c.status = 1` / 401 不刷新 / 去掉六小时租约）各被对应用例咬住。`cargo +1.99.0 clippy --workspace --all-targets -D warnings` 干净。

### 11.80 架构复查：口径收拢、双后端读法、构建（2026-11-23）

11-21 那次之后进了 53 笔（engine 拆出、DataPlaneBridge、CH 宽视图、存档、审计、验真……），按网关 / providers / console+store /
kernel+工程 / 前端五块重看一遍。改的只挑行为不变的收拢和几处坐实的 bug；大块的（结算后副作用挪到最后一帧之后、`UpstreamError::Build`
分类、非 chat 操作进适配器注册表、处理器返回类型化 DTO、CH 入库攒批）只记不动。

- **池策略一处读**：`RequestBilling::{attempt_cap, apply_pool_policy, deadline}`。HTTP 的失败转移本来按池策略的 `max_attempts` /
  `first_output_timeout_secs` 走，Responses WebSocket 那条一直用请求策略的缺省值；8 分钟总时限的字面量四处合成 `REQUEST_DEADLINE`。
  Responses 的 `input_tokens` 不再写死最多试 3 个。Anthropic `count_tokens` 不记模型 RPM 是有意的（Claude Code 几乎每轮都数一次），注释改成实话。
- **`response.incomplete` 不再记成上游失败**：到了 `max_output_tokens` / 被内容过滤是请求造成的正常收尾（chat 的 `finish_reason: length`
  一直记 200），此前诊断探针把它当失败，流泵据此把这次请求记成 502 `upstream_error`、拉低渠道成功率；WebSocket 一轮还会因此判失败。
  判断收在 `stream_failure::incomplete_by_request`，诊断与 WebSocket 共用；认不出的原因照旧按失败记。
- **`okapi all` 的控制台与 worker 共用一道结算闸**（`AppState::sharing_pg`）：两份流控各把闸开到后台池的一半，合起来占满整个池。
  在途结算计数仍各算各的。
- **CH 双后端读法只在 ClickHouse 不可用时回退**：`StoreError::is_ch_unavailable` 区分连不上 / 5xx / 流中断与查询写错（4xx，或 500 但异常码是
  43、47、62、386 这类分析期错误——ClickHouse 不少分析错误走缺省的 500）。存档的列表 / 详情 / 统计按它回退，查询错误照实报，不再伪装成「暂无数据」
  （11-22 同名别名就是被回退藏住的）。ClickHouse 写失败落进 PG 的存档以前只有详情和统计认，列表现在按时间与 CH 合并后再切页；
  列表与统计报的 `backend` 是实际读的那个。console 里四份一样的 `ch_or_disabled` / `ch_i64` / `ch_str` 合成 `ch_access`，取值函数下沉到
  `okapi_store::ch::row`；门户密钥用量读 CH 失败不再静默成 0，留 warn。
- **零碎**：`PageQuery::bounded` 与 `slice` 一模一样，删掉；providers 删掉没有调用方的 `openai_to_anthropic::chat`、`openai_to_gemini::chat`、
  `request_chat_to_responses`，五份 `NON_STREAM_TIMEOUT` 合成 `http::NON_STREAM_TIMEOUT`。
- **构建**：`okapi-store` 的 `test-support` feature 去掉（模块只校验环境变量，常驻）——dev-dependency 打开的 feature 让 `cargo build` 与
  `cargo test` 各编一份 store 及全部下游。镜像构建钉 `rust:1.99.0-slim-bookworm`（与 `rust-toolchain.toml` 一致，不再每次下载工具链），
  cargo 注册表 / git / `target` 走 BuildKit 缓存挂载，二进制编完拷出；`.dockerignore` 加 `docs` / `IMPLEMENTATION.md` / `.claude` / `.verify`。
- **前端**：用户抽屉的角色下拉、日志页的密钥筛选以前只拿到第一页（后端缺省 20 条），改走 `loadAll`（`roleOptions` / `fetchAllMyKeys`）；
  金额输入统一 `usdToMicro`（只认十进制、最多 6 位小数），管理员入账、兑换码、充值不再把 `1e3` 读成 1000；设置卡片保存后写缓存的
  「先停在途读取再写」收成 `commitSetting`（注册策略卡以前漏了停读取）；渠道时间线抽屉、用户用量页签按需加载，渠道 / 用户列表首包不再带 recharts。

**验收**：store `conversation_archive` 四条（CH 列回 + 时间过滤、PG 落盘行合并分页、CH 不可用回退、查询错误报错不回退——最后一条用假 CH 回 500 + Code 43）；
`error::tests`、`ch::row::tests`；gateway `native_stream_cut_at_the_output_cap_is_not_logged_as_an_upstream_failure`；`stream_failure` 与诊断的单测；
engine `state` 用例加 `sharing_pg`（同一道闸、在途计数分开）；e2e `write-forms` 的入账多五种非法输入与一笔负数。
全量隔离套件 177 个目标 2421 过、3 败，三条在 9e4d3bd 上一样红：`route_error_envelope` ×2（`api-surface.py` 读到 `kernel/metrics/snapshot.rs`
的路由写法就抛异常）、`usage_provenance::partial_usage_retains_known_counts_and_sources_through_protocol_hops`（44 轮各建一个连接池，`PoolTimedOut`）。
交互 e2e 814 条 809 过，4 条在 9e4d3bd 的构建上一样红（account-mask、date-popover、model-config:630、write-forms 池成员），1 条是沙盒里读不到
`crates/` 的路径问题。`cargo clippy --workspace --all-targets -D warnings`（1.99）零告警。

### 11.81 CI 变绿；key 进出轮转一处写；选路只读两份快照（2026-12-09）

按 KISS / SOLID 复查后的头两步。CI 自 11 月起红在前端那一步（两个错误码缺文案），后面的 check（fmt / clippy / 集成测试）整段被跳过，
里面攒下的问题没人看见：fmt 漂移 263 处、`api-surface.py` 把 `req.route.clone()` 当成路由调用而崩、集成测试 25 条红——多是 Phase 4 快照与
Wave 2–3 的缓存进来之后，测试还按「直接改库马上可见」写。

- **key 进出轮转一处写**（`okapi_engine::key_health::{mark_failed, restore_after_probe, recover_cooled}`）：网关打冷却 / 限流 / 配额 / 失效、
  worker 探测恢复、冷却到期恢复以前只写 PG 不通知快照，快照只收正常 key，于是最多一个 TTL 内每个请求都先在已知坏的 key 上再失败一次。
  现在轮转变了就失效 `Channels`（本进程 + 广播）。`channels::mark_key_failure` 返回「这次是否把正常 key 摘出了轮转」（`WITH old … RETURNING
  old.status = 1`），迟到的失败不让全集群重载；三种摘出合成一条语句。
- **选路只读两份快照**：模型解析以前是 60 秒 moka 缓存叠在 60 秒模型目录上（没通知的改动最坏两分钟），候选是 1 秒缓存叠在 5 秒拓扑上（空结果
  也缓存）。两层缓存删掉，`candidates::{resolve_model, model_candidates}` 直接查快照，候选每次拷一份（微秒级）。两份快照同一个 5 秒 TTL，
  只兜没通知到的改动（手工改库、时间条件）；`generation()` 暴露各自的失效计数，跨副本失效的用例看它涨没涨。运行时指标里「模型 / 候选」两项
  改报快照规模。快照不再在启动时后台预热，第一个请求单飞加载：后台预热和启动后的写入谁先谁后说不准，同一份「刚改的库」时而立即可见、
  时而要等 TTL（负载一高就有用例翻红）；按需加载时快照就是第一个请求那一刻的库。
- **CI**：`cargo fmt`（顺带暴露 8 个靠紧凑写法压在 100 行内的函数，加了写明原因的 allow，其中 3 个随本节改短后撤掉）；两个错误码补文案；
  api-surface 跳过名为 `route` 的字段；serde_json 1.0.157、url 2.5.9（deny 公告）。
- **测试**：直接写 PG 的用例照控制台写路径补失效（选路快照、本地用量缓存）；「发布后断言热更为真」改成断言 epoch（发布接口已热更本进程）；
  分组删除自动发布后的回执；RBAC 探针补新路由的请求体；usage_modalities 的环境在 Drop 里关连接池（循环建几十个环境把 PG 连接用尽）；
  Retry-After 与组 rpm 的时钟 / 整分钟偶发。

**验收**：store `key_failure_reports_only_the_write_that_takes_an_active_key_out_of_rotation`；gateway
`a_key_the_gateway_takes_out_of_rotation_is_skipped_by_the_next_request`（5xx + 阈值 1 + 每次不同提示词——429 另有 Redis 额度观测筛 key，
相同提示词会粘到上次成功的 key，都分辨不出快照有没有被通知；去掉通知它就红）与 `an_unnotified_model_change_is_seen_within_the_snapshot_ttl`
（直接改库停掉模型，6 秒后 404；改动前 200）。全量隔离套件（干净副本、无 `.env`）：改动前 2518 过 / 25 败（24 条在改动前的提交上同样红），
第一遍修完后 2540 过 / 3 败，拿掉启动预热后 2544 过 / 0 败（9 条手动用例按原因忽略，含文档测试）。mimic-client 与 main 上 `cargo clippy --workspace --all-targets -D warnings`（1.99）零告警、fmt / 守卫全过。
仍红：`deny` 的 RUSTSEC-2026-0620（curve25519-dalek 4.x 经 async-nats → nkeys 进来，只影响 nightly 才编进的 AVX-512 后端），是否放行待定。

### 11.82 对照 new-api 吸收的三处：错路径、工具 schema 顶层组合、没配渠道的模型（2026-12-11）

对照 new-api rc.52 与 12-10 的主分支逐项核过代码后挑的三处，都影响「调不调得通、客户端知不知道错在哪」。

- **网关未知路径回带协议外壳的 404**（`okapi_gateway::unknown_route`，挂在路由表 `fallback`）：以前是 axum 缺省的空响应体，
  Claude Code 只能报一句笼统的 404。当天线上就有新用户把 `ANTHROPIC_BASE_URL` 设成 `…/v1`，请求成了 `/v1/v1/messages`。
  现在 `/v1/v1/…`、`/v1/v1beta/…` 回 `not_found`，param `duplicate_v1_in_base_url`，按去掉多余 `/v1` 后的接口给 Anthropic /
  Gemini / OpenAI 错误壳（Anthropic 壳的 message 是 `not_found duplicate_v1_in_base_url`）；其余未知路径 param 回显请求路径
  （不含查询串，最多 200 字符）。兜底不经 `route_layer`，指标不按任意路径打标签。
- **转 Claude 时展平工具参数顶层的 `oneOf` / `anyOf` / `allOf`**（`convert::claude_schema`）：Claude 对这种 `input_schema` 整条 400，
  Codex / MCP 的「几种参数形状选一」正是这么写的，Codex 走 Claude 渠道时带这种工具的请求一条都过不去。合并规则：顶层与各分支的
  `properties` 合在一起，同名不同 schema 的写成该属性上的 `anyOf`；`required` = 顶层的 + 分支要求的（`oneOf` / `anyOf` 取交集、`allOf`
  取并集）；分支是指向本 schema `$defs` / `definitions` 的 `$ref` 时按定义算；其余顶层字段保留，`type` 置 `object`。顶层缺 `type`
  的补 `object`，`parameters: null` 当无参。丢掉的只有分支间「恰好一个 / 至少一个」的约束，诊断 `dropped_fields` 记 `tool_schema_union`。
- **模型在池链里没有任何渠道 → 404 `model_not_found`（param `no_channel`）**：以前与「有渠道但此刻都用不了」一样回 503
  `no_available_channel`，SDK 把 503 当临时故障反复重试，可这个分组从来没有渠道接它。只在 chat 的失败路径（四个入口共用的
  `forward` 收尾）查一次库：`channels::model_configured_in_pools` 看池链里有没有未删除的渠道登记过该模型或它的降级模型——不论渠道启停、
  池成员开关、key 状态。登记过的（停用、冷却、被护栏挡下）仍是 503；查库失败保持 503。count_tokens、Responses WebSocket、媒体端点不变。

**验收**：gateway 单测 `unknown_route::tests` 两条、集成 `gateway_unknown_route`（Claude Code 形状的 `/v1/v1/messages`、普通未知路径、
已有路由不受影响）；providers `claude_schema::tests` 七条、`field_loss` 一条、`convert_anthropic::request_flattens_top_level_unions_in_tool_parameters`；
gateway `a_model_no_channel_serves_is_not_found_but_a_disabled_one_is_unavailable`（无渠道 404 且不带 `Retry-After`、渠道停用 503、
降级模型有停用渠道 503、Messages 入口同规则）。两条旧用例按新语义改断言：`fallback_is_single_hop`（A、B 都没渠道，503 → 404）、
`deleted_channel_stops_serving_immediately`（唯一渠道删掉后 → 404 `no_channel`）、`key_allowlist_gates_fallback_targets`（A 无渠道、
B 不在 key 白名单 → 404）、`console_visibility::group_visibility_matrix_and_group_pricing`（别的池里的渠道、孤儿渠道对这个分组都等于没配 → 404）、
`route_error_envelope`（HTTP/1 CONNECT 是 authority-form、没有路径，现在落到兜底拿 `not_found` 外壳，不带 param，不再是空体 404）。

### 11.83 参数表补新型号；表外型号按系列借写法（2026-12-11）

`okapi_providers::model_parameters` 只认精确型号，漏了已经发布的 `claude-haiku-5-5`。OpenAI 方言客户端带 `reasoning_effort`
打到它，会落进老的预算翻译，上游收到 `thinking.budget_tokens`；Anthropic 型号总览写明这个字段「not accepted on later models」，
所以这类请求会被上游 400。表外的新型号都有同样的问题。

- **按各家型号页补表**（每页原话记在 `docs/model-parameters.md`）：
  - `claude-haiku-5-5`：五档，缺省 medium。
  - `gpt-6.1-terra`：none…max，缺省 medium，只在显式 none 时收采样。
  - `gpt-6.2-astra` / `gpt-6.2-sol` / `gpt-6.3-astra`：low…max，不收采样。页面没写缺省，`default_effort` 留空。6.2 的页面只写了拒 none，
    其余几档按 GPT-6 Astra / Sol 一线登记；多放进去的档位由上游裁决。
  - Gemini 4：carbon / argon 是 low、medium、high，缺省 medium；neon / hydrogen 多一个 xhigh，缺省 high。
- **OpenAI 的日期快照**（`<别名>-YYYY-MM-DD`，日历日期合法才算）沿用别名的契约。Claude 的日期快照仍逐个登记。
- **表外型号按系列兜底**（`family`），只借系列在官方文档里统一写明的请求形状，`known` 仍是 false：
  - `plan_effort` 只对 `known` 的契约在本地拒档位，兜底的照写、由上游裁决。
  - 演练场仍提示「没有预置规则」；`efforts` 只是该系列都认的几档，用来列选项。
  - 三个系列：
    - GPT 5 代起各代与 o 系列：Chat 的 `max_tokens` 改名 `max_completion_tokens`，采样不在本地判。
    - Claude 5 代起各产品线：自适应思考 + `output_config.effort`，不再退回 `budget_tokens`；4.x 各型号写法不一，不兜。
    - Gemini 4：`thinkingLevel`。已知型号带发布后缀的用该型号的档位，新型号用三档、缺省不猜；Live / TTS / image / audio / embedding 不兜。
  - 其余自定义别名照旧透传。
- 顺带改对的地方：渠道验真的签名探测（`resolve_anthropic_thinking_mode`）以前对表外的 Claude 5.x 按名字猜成 `enabled`，现在取到 `adaptive`。

**验收**：providers 单测 `models_added_from_the_2026_12_11_pages`、`openai_dated_snapshots_share_their_alias_contract`、
`unlisted_family_members_borrow_the_shape_but_not_the_verdict`（Claude，含精确表型号照旧在本地拒表外档位的对照）、`unlisted_reasoning_gpts_get_the_completion_cap_name`、`unlisted_gemini_4_models_use_thinking_level`（各带不该兜的反例）；
gateway 集成 `gateway_reasoning_param` 两条：
- `openai_effort_reaches_a_claude_5_upstream_as_a_level`：Haiku 5.5 与表外的 `claude-sonnet-5-9`，上游收到 `output_config.effort` + 自适应思考；
- `an_unlisted_gpt_gets_the_reasoning_cap_name`：`gpt-6.4-astra` 的 `max_tokens` 改名、`none` 照写。

### 11.84 GPT 订阅：跟上 Codex 0.177 与新型号，换号与限流更稳（2026-12-12）

对照 sub2api v0.2.29（b0d97176）的 OpenAI / Codex 实现，并用本机 Codex 0.177.1 打本地录制端抓包（custom provider、假 key、
隔离 `CODEX_HOME`）。抓到的事实：Persistent 模式发 `reasoning.effort: "disabled"` 外加 clock 工具，Ultra 模式发 `medium`；
`reasoning.summary` 恒为 `auto`；新增请求头 `X-Codex-Exclude` 与 `X-Codex-Exclude-Stream-Fields`。线上额度观测里
`primary_window` 是 5 小时窗口（18000s），`secondary_window` 是周窗口。

**新型号**
- `gpt-6.3-astra` 的 `disabled` 不再在本地 400（`ParameterProfile::wire_efforts`：网关照转，演练场不当可选档位）。
- 拉取上游模型时的 `client_version` 由 0.160.0 升到 0.177.1：上游目录条目带 `minimal_client_version`
  （GPT-6.2 为 0.166.0、GPT-6.3 为 0.177.0），版本报旧了拉不到新型号。
- 透传白名单补 `x-codex-exclude` / `x-codex-exclude-stream-fields`。网关只用流里 `sequence_number` 的最大值给自己的错误事件编号，
  delta 不带它不影响。
- 计费档位：OpenAI 2026-07-30 把 Priority 改名 Fast，GPT-6 起响应报 `fast`。`PriceBook::tier_ratio` 把两个名字当同一档，
  精确名优先。

**换号后的加密推理项 / 压缩项**（`chat/foreign_content.rs`、`responses::without_encrypted_items`）
- 上游 400 `invalid_encrypted_content` 时，按（用户, 会话, 账号）记下这个账号拒掉的密文摘要（xxh64）。之后同一会话落到同一账号，
  转发前先去掉这些项，不再每轮先吃一次 400。新账号自己签发的密文照常带上。只记在本进程（moka，闲置 24 小时忘掉，每会话每账号
  最多 4096 段），没出过这种 400 的请求不解析请求体。
- 只有推理项时：照旧去掉推理项，在同一候选上重发一次。
- 带压缩项时：压缩项替代了压缩前的全部历史，去掉就丢上下文。所以先原样改投下一个候选（签发它的账号可能就在候选里），
  `KeyFailure::Request` 不动 key 健康。已是最后一个候选时，才连压缩项一起去掉重发，日志 warn、诊断记 `dropped_compaction`。
  此前这种会话会在新账号上一直 400，直到原账号恢复（5 小时窗口，周窗口用完要等好几天）。
- WebSocket 入口不走这条重试（与此前相同）。

**额度与账号状态**
- 每个成功响应带回的 `x-codex-{primary,secondary}-*`（`used-percent` / `window-minutes` / `reset-at`，`reset-after-seconds` 兜底）
  经 `response_relay` 捕获，`QuotaObserver::quota_from_headers` 解析，后台写进与轮询同一份观测（`quota:ck:{key}`）。
  两次用量接口轮询之间不再是盲的。预判基线仍只由轮询记。
- HTTP 429 正文里的 `error.resets_in_seconds` / `error.resets_at`（ChatGPT 订阅窗口用尽）读作冷却时长。此前只认头和流内 error 事件，
  头没给时 OAuth 缺省冷却 5 秒，用尽的号几秒后又被选中。
- 订阅号已是最后一个可试的候选时，短暂 429（恢复时间 ≤20 秒）在同一个号上等一等再试，一次请求累计最多等 60 秒，不冷却。
  更长的照旧冷却。
- `account_fault` 认 `detail.code`（ChatGPT 后端的 FastAPI 形状），新增账号级失效码 `deactivated_workspace` /
  `workspace_deactivated` / `account_deactivated` / `account_suspended` / `organization_deactivated`。402 正文是这类时判
  `Invalid`，不再当额度用尽、第二天又被选中。

**没做**
- 403 计次判死（sub2api 三振）：没有真实样本，403 在本网关按资源级处理，一刀切容易把好号打死。
- 401 `token_invalidated`：强刷后上游仍 401 的话，刷新本身多半已 `invalid_grant` 并把 key 置为失效，现有路径已覆盖。
- 给 Chat / Messages 客户端用订阅号（`capabilities.chat_via_responses`）的完善，等用户定。（已做，见 §11.86）

**验收**：
- providers 单测：`gpt_6_3_persistent_mode_reaches_the_upstream`、`foreign_encrypted_items_are_recognised_and_dropped_selectively`、
  `response_headers_refresh_the_quota_windows`、`relayed_headers_are_captured_only_inside_the_attempt_scope`（含额度头）、
  `chatgpt_usage_limit_reset_lives_in_the_body`、`deactivated_chatgpt_workspace_needs_a_human`、`codex_cli_identity_headers_are_forwarded`。
- engine 单测：`a_deactivated_workspace_402_is_not_a_spent_quota`。pricing 单测：`fast_and_priority_are_the_same_tier`。
  gateway 单测：`foreign_content::remembers_per_account_and_session`。
- gateway 集成：`gateway_reasoning_param::gpt_6_3_persistent_mode_is_not_refused_locally`。
- `gateway_oauth_channels`：
  - `codex_foreign_encrypted_reasoning_is_dropped_and_remembered`（第二轮只发一次、本账号的推理项留着、最后一个候选时去压缩项）；
  - `codex_foreign_compaction_tries_another_account_before_dropping_it`；
  - `codex_response_headers_refresh_the_quota_observation`；
  - `codex_short_rate_limit_on_the_last_account_waits_and_retries`；
  - `codex_forwards_cli_0160_identity_headers_without_inventing_beta`（加 0.177 两个头）。

**【2026-12-12 上线后实测】** 第七十四次上线后，用临时 key（只许 `gpt-*`、2 小时过期，测完软删并清鉴权缓存）经线上网关打 Codex 订阅号：
流式能出字，但三条请求都记成失败（`upstream_error`），非流式直接 502。日志是 `invalid_token_usage: inconsistent_or_ambiguous_modal_usage`。
原因：GPT-6 的 usage 在 `input_tokens_details.cache_write_tokens_details` 里报按寿命拆开的缓存写入（`ttl_30m_tokens` /
`ttl_12h_tokens`，相加等于 `cache_write_tokens`，见 OpenAI prompt caching 指南），旧代码把这个对象当成模态子集
（text / audio / image），一个模态都没有就把整份 usage 判无效。线上 Codex 渠道自 11-08 起零流量，这个问题一直没被看到。
修法（`okapi_api::chat::usage::RawCacheWriteDetails`）：只有 text / audio / image 字段才算模态子集；`ttl_*` 只用来核对总数，
对不上判无效，不进 Anthropic 的 5m / 1h 两档（档名与时长对不上），写入按模型的缓存写入倍率整体计。验收：`api_it` 的
`openai_lifetime_breakdown_of_cache_writes_is_not_a_modal_split`；`gateway_oauth_channels` 的 Codex mock 改回 GPT-6 的 usage 形状，
`codex_response_headers_refresh_the_quota_observation` 断言结算成功。
同时，后台新建模型的预设补上 GPT-6.3 Astra / 6.2 Astra / 6.2 Sol / 6.1 Terra（按各型号页：缓存读 5%、写 1.25×，1.05M / 128K，
只有 6.3 收音频；Terra 工具调用要走 Responses；12 小时缓存写是 2.5×，网关不分留存时长）。

### 11.85 分组挂有序池列表，取代分组单池 + 池上降级（2026-12-12）

用户问：渠道池和分组一对一，是不是有点鸡肋，分组不该一对多吗。旧结构是分组只指一个主池，降级挂在池上
（列上的单跳 `fallback_pool_code`，策略里还有多跳 `policy.fallback_pools`）。典型场景走不通：
Claude 订阅号和 GPT 订阅号要不同的调度策略（额度判断、重试次数、粘性），想分两个池，再让 A 组用两种、
B 组只用 Claude。只能三选一：两类号放同一个池、共用一套策略；每种组合建一个池，新渠道到处勾；
或者用池上的降级串起来，可降级是池的属性、不能按分组区分，还只跳一层。用户定：分组一对多，不兼容，删旧表。

**数据（迁移 0021）**：新表 `price_group_pools(group_code, pool_code, position)`，带外键，被任一分组列着的池删不掉，
同一分组同一位置只能有一个池。现有配置按「分组原来的主池 → 策略里的多跳链（有则优先）→ 列上的单跳」展开成列表，
去重、只留存在的池。之后删掉 `price_groups.pool_code`、`channel_pools.fallback_pool_code` 和策略里的 `fallback_pools`，
策略版本号加 1。分组没有任何行时按只有 default 处理。迁移在带降级数据的库上核过：单跳 a→b 展开成 [a, b]；
多跳 [c, b, c, default] 展开成 [b, c, default]。线上五个分组都没配降级，各自展开成一个池。

**选路**：
- key 的池：`pool_override`（只此一池）> 生效分组的池列表 > `["default"]`。`AuthedKey.pools` 取代
  `pool_code` / `pool_strategy` / `pool_fallback`，鉴权缓存里是必填字段，旧缓存条目反序列化失败、回库重载。
- 请求某型号时，列表里第一个「登记」了它的池作主池，用它的调度策略与条件规则。登记的意思是池里有启用渠道、
  启用 key 能服务这个型号，与路由快照同一判据。列表里它之后的池依次兜底，排在它前面、没登记这个型号的池跳过。
  一时冷却不改变谁是主池。
  - 数据面查内存快照：`okapi_engine::candidates::serving_chain` / `effective_policy`。
  - 路由诊断这类管理面直接查库：`channels::first_pool_serving`。
- 池策略里的 `override_pools` 规则照旧可以整条改道。
- 模型级降级换了型号时，按整个配置的池列表给新型号重新挑主池（它可能只登记在排在前面的池里）。
  「池链里有没有登记过这个型号」（404 判定）与预扣估算也按整个列表算。
- 计费仍按请求者的分组倍率。

**管理面**：
- `POST /admin/groups` 收 `pools: string[]`：有序；空表示 `["default"]`；最多 8 个；重复的 400（param `pools`）；
  不存在的池 404。
- 池接口不再有降级字段，也不再做降级成环检查。改池不再触发全站鉴权缓存失效，因为鉴权缓存里只有分组的池列表，没有池的策略。
- 列表与详情：分组给 `pools`；池的 `group_count` 和详情里的 `groups` 按列表统计。
- 路由诊断的 scope 给 `pools`（配置的列表）、`pool_code`（这个型号的主池）和 `pool_chain`（实际走的链）。
  不给分组时按缺省分组的列表看；原先只看 default 池，与真实用户不一致。
- 池策略模拟可传 `following_pools`，模拟「这个池作主池、其后这些池兜底」；不传就单独模拟这一个池。
- 门户价格页：分组可见 = 列表里任一池能服务；入口取这些池的并集。`/api/me` 的 `pool` 换成 `pools`。
- new-api 导入：新建的同名分组只挂同名池；已有分组的列表不动。

前端：分组抽屉改成可排序的多池编辑，池的降级设置去掉。

**验收**：
- domain：`empty_policy_keeps_the_column_strategy_and_the_given_chain`。
- store：`auth_find_key::group_and_pool_follow_documented_precedence`（按 position 排、钉池只此一池、没配过的是 default）；
  `channel_pools::group_pool_list_orders_the_chain`、`pool_delete_blocked_while_referenced`；
  `schema_shape`：新表的外键与唯一约束，旧列不得回来。
- console：
  - `console_diagnose`：分组 [default, 专属池]，型号只在专属池时专属池作主池；default 也登记了时 default 作主池、专属池的渠道 `via_fallback`；
  - `console_visibility`：列表加上 default 后可打到公共渠道，仍按分组倍率计费；列表重复 400；
  - `pool_policy_center`：旧 `fallback_pools` 被拒，`override_pools` / 分组列表引用的池删不掉，`following_pools` 模拟出兜底池候选的 pool_rank=1；
  - 门户价格页按列表判可见。

### 11.86 Chat / Claude 客户端用 GPT 订阅：照 Sub2API 缺省转成 Responses（2026-12-12）

起因：用户把分组配成 [default, gptplus] 后，试用台选 GPT 型号报「无可用渠道」。试用台走 Chat 接口，
codex 渠道缺省只接 Responses（`chat_via_responses` 缺省关、后台没开关），Chat 请求一个候选都没有。
对照 Sub2API：OAuth 号只说 Responses，Chat Completions / Anthropic Messages / Responses 三种入站一律当场转换，
没有开关；风控是每个号可选的「只接官方 Codex 客户端」（`codex_cli_only`，缺省关）。用户定：照它做。

**路由**（`ExecutionPlan::compile_target`）：上游只说 Responses 的适配器（`NativeResponses::Required`，即 codex）
缺省把 Chat / Messages / Gemini 入口转成 Responses；渠道 `capabilities.chat_via_responses = false` 关掉。
其余渠道仍要显式 `true`。门户价格页的端点过滤 SQL（`portal/pricing/filter.sql`）同步这条规则。
「只接官方客户端」沿用 §11.38 后来加的 `extensions.codex_client`（对应 `codex_cli_only`），后台已有开关；
开着时 Chat / Claude 客户端照旧被它挡掉。

**出站身份**（`registry::ClientIdentity`，取代 `forward_client_identity: bool`）：
- codex 只转 Codex 自己的头（`oauth::codex::client_identity`）：会话头（`session_id` / `conversation_id` /
  `session-id` / `thread-id`）、`accept-language`、`x-codex-*` / `x-openai-subagent` / `x-client-request-id` 照转；
  UA / originator / version / openai-beta 只在 UA 是官方 Codex 客户端前缀时成对转，真机看到的仍是它自己。
  此前 Claude Code 打 codex 会把 `x-app` / `anthropic-beta` / `x-claude-code-*` / `x-stainless-*` 和它的 UA 原样送到 ChatGPT。
- 没有官方 UA 时补配套的一对：`user-agent: codex_cli_rs/{CLIENT_VERSION} (Ubuntu 24.4.0; x86_64) xterm-256color`
  与 `originator: codex_cli_rs`（Sub2API 记录过 UA 首段与 originator 不配套时上游 404）。输入计数（`token_count`）同样补。
- Claude 订阅（anthropic_max）仍是白名单全转（`ClientIdentity::Forward`）。

**请求体**：
- `codex::prepare_body` 照 Codex CLI 的写法补推理：`reasoning.summary` 没写就补 `auto`（`effort: none` 除外），
  `include` 补 `reasoning.encrypted_content`。真机自己写了的不动。转换来的请求靠这两项才看得到思考过程、多轮接得上推理。
- 缓存键（`upstream::codex_conversation`）：经转换打到 codex 的请求，客户端没给 `prompt_cache_key` 时，
  用 `codex::conversation_id(下游用户, 网关会话指纹)` 补一个 UUID 形状的键。会话指纹就是粘性用的那个：
  Claude Code 的会话头、请求体自报的会话、通用会话头，都没有才是前缀加首两条消息的哈希。
  同一值写进 `session-id` / `thread-id` 头（客户端自己带了会话头就不加），和真机一致。不给的话每轮落到不同缓存桶，订阅额度烧得快。
- 工具的 `strict`（2027-01-01 补）：Chat 没写就是不严格，Responses 没写则上游会尽量改成严格模式（可选参数变必填）。
  转换时没写的明写 `false`，客户端写了的照旧；Claude / Gemini 转来的一律 `false`（Claude 的严格模式允许可选字段，
  照搬 `true` 会被拒）。同 Codex CLI 与 Sub2API。所有走 Chat → Responses 转换的渠道都适用；原生 Responses 请求不改。
- Claude 的 `output_config.effort`：通用档位表里没有 xhigh / max，跨方言时会折成 high。
  现在目标型号的档位表里有这一档就原样用（`plan_effort`），比如 Claude Code 选 max 打 GPT-6 就是 max；
  客户端关了思考仍不打开。

**推理密文往返**：store=false 的上游不存会话，上一轮推理只能靠客户端带回密文。
- Chat 侧沿用 OpenRouter 的 `reasoning_details`（`{"type":"reasoning.encrypted","data":…,"format":"openai-responses-v1"}`）：
  - 回程 Responses → Chat：推理项的 `encrypted_content` 进 `reasoning_details`；流式在推理项收尾时单发一条，这条不算产出。
  - 去程 Chat → Responses：assistant 消息里的 `reasoning_details` 变回推理项
    `{"type":"reasoning","summary":[],"encrypted_content":…}`，排在这一轮的回答和工具调用之前。
- Anthropic 侧放进 thinking 块的 `signature`：非流式补在 thinking 块上，流式在这块关闭前发 `signature_delta`。
  去程只认 `gAAAA` 开头的 OpenAI 密文（Fernet），Claude 自己的签名不送。两跳中间的 Chat 若直接落 Chat 上游，
  `reasoning_details` 会被剥掉（`ConverterSpec::convert_request`）。
- 会话换号后密文验不过的处理（§11.84 的记忆 + 剥推理项重发）从「只限 Responses 入口」放宽到
  「上游请求体是 Responses 形状」，转换来的请求同样适用。

**没做**：Messages 两跳仍会丢 web_search 服务端工具（这是 Claude Code 的 WebSearch 子请求），以后有需要再改成直连转换。
claude-* 型号打 GPT 要在渠道上配型号映射（Sub2API 用分组级缺省映射）。订阅出图也没做（后来见 §11.87）。

**验收**：
- providers：`reasoning_ciphertext_round_trips_through_anthropic_thinking_signatures`（去程、直落 Chat 剥掉、非流式与流式回程，
  只有密文的增量不算产出）；`prepare_body_matches_codex_backend_requirements`（补摘要与 include、真机写了不动、`none` 不补）；
  `third_party_clients_reach_chatgpt_as_codex_without_their_own_identity`；`conversation_ids_are_stable_per_user_and_session`；
  `claude_effort_crosses_to_openai_when_the_target_has_that_level`；`tools_without_strict_are_sent_as_explicitly_non_strict`。
- engine：`execution_plan` 计划表（codex 缺省转、显式 false 才拒）与端点标签表。
- 集成：`gateway_oauth_channels::codex_serves_chat_and_claude_clients_as_codex`（OpenAI SDK 的 Chat 与 Claude Code 的流式
  Messages：出站 Codex 身份、别家头不转、摘要与密文、缓存键同会话不变且与会话头同值、密文经签名往返）；
  `codex_login_routes_only_responses_ingress` 改为关掉转换后才 400；`gateway_token_count` 输入计数补 Codex 身份；
  console 的 `console_diagnose` / `console_model_catalog`、`gateway_fallback` 拿 Codex 当「只接 Responses」样例的
  改为显式关掉转换；`gateway_responses` 的 compact 与 `codex_forwards_cli_0160_*` 补上真机都带的官方 UA
  （UA 不是官方的，originator 不再照转）。

### 11.87 GPT 订阅号画图：照 Codex CLI 的画图工具直打 Codex 后端的 Images 接口（2026-12-13）

起因：用户问「绘图工具是不是调用不了」。线上确实画不了：`/v1/images/*` 只路由 openai / openai_compat / azure
渠道，订阅号在注册表里不接任何媒体面，线上又没有 OpenAI API key 渠道，也没有渠道登记图片型号。

**Codex 官方的做法**（openai/codex main，`codex-rs/ext/image-generation`、`codex-api/src/endpoint/images.rs`，
特性 `image_generation` 已是 Stable、缺省开）：给模型挂一个客户端工具 `image_gen.imagegen`，模型调用后由 Codex
自己 `POST {provider base}/images/generations`（改图 `/images/edits`，最多 5 张输入图，`{"image_url": "data:…"}`），
`model` 写死 `gpt-image-2`、`quality` / `size` 为 `auto`；ChatGPT 登录时 base 就是 `chatgpt.com/backend-api/codex`，
凭证、`chatgpt-account-id`、originator 与对话同一套，另带 `x-codex-image-turn-id`。返回 Images API 形状
（`data[].b64_json`），不带 token 用量。画图额度单独算：用量接口 `additional_rate_limits[]` 里
`metered_feature` 为 `image_gen` / `imagegen_premium` 的几项，用尽回 429 `usage_limit_reached`。
Sub2API 走的是另一条路（组一个 Responses 请求、`tool_choice` 强制托管的 `image_generation` 工具再抠图），
多跑一个对话模型，没照它。

**做法**：
- 注册表：codex 声明 `MediaSurface::Images`（只此一面）。渠道照旧靠型号列表决定接不接：订阅号渠道勾上 `gpt-image-2`
  就接画图；`capabilities.images = false` 仍可单独关。
- 出站（`oauth::codex::images`）：请求体只留官方客户端会发的字段（`prompt` / `model` / `size`，取值在上游档位内的
  `quality` / `background`，`n > 1` 时的 `n`，改图的内联 `images`）；`response_format` / `user` / `moderation` /
  `output_format` / `style` 等不转。头同对话（Bearer、账号 id、配套的 UA 与 originator），网关请求号充当
  `x-codex-image-turn-id`。出图慢，超时 5 分钟。multipart 改图在网关转成 JSON（上传的图变内联 data URL）。
- 派给订阅号前的筛选（`images::subscription_fit`）：带遮罩或要流式取图的请求不派给订阅号；价目不是按张计价的也不派——
  订阅号不回 token 用量，按 token 计会在出图之后才发现结不了账。拿掉后没候选了回点名原因的错：400 `mask` / `stream`、
  503 `image_per_call_pricing`。
- 画图额度用尽（订阅号画图回 429）：不动 key 状态，只给这个号的这个型号上 `(channel_key, model)` 冷却，时长取正文里的
  恢复时间（没给按 60 秒）；对话照常用这个号。媒体选路（`candidates::media`）此前不看模型级冷却，现在与对话选路同一张表。
- 额度展示：`additional_rate_limits[]` 逐窗口进 `quota::Snapshot::scoped`（只展示，不进账号窗口——画图用尽不该把整号当用尽），
  名字取 `metered_feature`；控制台额度条把 `image_gen` / `imagegen_premium` 显示为「画图」/「画图（高级）」，
  一项两个窗口时 key 带上窗口长度。
- 模型预设加 `gpt-image-2`（图片生成、不给参考价），提示订阅号能接、要按张计价。

**怎么用**：订阅号渠道的模型列表勾上 `gpt-image-2`，价目里把它设成按张（按次）计价；客户端用标准画图接口、模型选
`gpt-image-2`。Codex CLI 要让模型看到它自己的画图工具，得用覆盖内置 OpenAI 地址的方式接网关（自定义服务商时 Codex
不挂这个工具，见 `ImageGenerationExtension::tools` 的 `is_openai` / `requires_openai_auth` 判断）。

**验收**：providers `oauth::codex::images` 三条（字段白名单、改图只带内联图、遮罩 / 流式不派）、
`additional_limits_are_shown_but_do_not_gate_the_account`、注册表媒体面表；engine `media_candidates_follow_the_registry`；
集成 `gateway_oauth_channels::codex_images`：`codex_draws_through_the_subscription_images_endpoint`（身份头、轮次头 = 请求号、
整形后的请求体、按张结算、multipart 改图转 JSON）、`codex_image_usage_limit_pauses_drawing_but_not_chat`（429 后 key 仍在轮转、
下一次画图不再打这个号、对话照常）、`codex_images_refuse_masks_and_token_pricing`；前端 `model-config.spec.ts` 预设表。
真号画图额度的实际数额要上线后看用量接口（本机不连 ChatGPT、不解密渠道凭证）。

### 11.88 多窗口清仓（expiry_urgency）不再把没开始计时的订阅窗口当成快过期（2026-12-13）

起因：线上复查调度（用户「看下线上调度…有什么可以优化的比如调度算法」）。两个 GPT 池用 `soonest_reset`，只按最近一次重置排，
周额度不参与排序；当天各号周用量已拉开（34% / 31% / 16% / 0–8%），一个满 5h 窗口约耗周额度 16%，重度使用下周额度会先成瓶颈。
已有的 `expiry_urgency`（§ 多窗口紧迫度）同时看 5h 与 7d，但对订阅号有个盲区：没用过的号窗口还没开始计时，
每次观测都报「0%、重置 = 观测时刻 + 窗口长」，按 `remaining × duration / time_left` 它是「整窗 100% 即将过期」，
压力和快到期、还剩一半的窗口相当——会宁可开新号也不先用完旧号的尾量（例：新号 373 分 > 只剩 10%、4 小时后到期的旧号 329 分）。

**做法**（`account_control::urgency::not_started`）：用量 0% 且重置时刻离观测时刻至少「窗口长 − 300 秒」的窗口算没开始计时，
清仓压力记 0（仍计入余量，大请求照样认它安全）；缺 `window_secs` 判断不了的照旧按已开始算。Claude 订阅没开始的 5h 窗口
本来就报 `resets_at: null`，原先已跳过，不受影响。之后线上两个 GPT 池切到 `expiry_urgency`（配置，不是代码）。

**验收**：`untouched_subscription_windows_are_not_urgent`（新号 0 分、余量 100、大请求安全，排在尾量旧号之后）、
`started_windows_keep_their_urgency_even_at_zero_use`（周窗口临期照样主导；0% 但已开始计时、缺窗口长的照旧算紧迫）；
`pool_policy_center` 的 expiry_urgency 增删改与 Dry-Run 打分照过。

### 11.89 订阅号缺省信任上游用量；渠道抽屉露出开关（2026-12-13）

起因：用量分析页筛 gpt-6.3-astra 时「缓存命中」显示「—」（用户：「为什么算不出严格」「订阅默认相信」）。订阅号渠道全是
`trust_upstream_usage = false`：结算时输入 / 输出各取本地估算与上游值的较大者（`estimate::recount_untrusted`），
当天 2163 条里 1442 条本地估算偏高（合计 1.80 亿 vs 上游 1.71 亿，多出的按未命中全价收），
这些行 `prompt_source = local_override`，严格命中率要求每条都是上游原值，于是整体算不出来。
这个开关防的是转售型中转少报；订阅号只能连厂商自己的后端，用量以厂商为准，复核只会加上本地估算的误差。
开关此前只有接口能改，前端没有。

**做法**：`ProviderDescriptor::trusts_reported_usage()`（= OAuth 凭证）给出新建渠道的缺省值，REST 新建（不传时）、
扫码登录、MCP `channel.create` 三条路径都用它；REST 显式传值照旧以传入为准。渠道抽屉「请求与计费行为」加「信任上游用量」开关，
订阅号与 API key 渠道各一句说明；保存只在开关改过时才带这个字段（列表行缺字段时不会按 false 覆盖）。
已有渠道不做迁移：线上 23 个订阅号渠道当天用 `PATCH /admin/channels/{id}` 打开，第三方中转（provider `anthropic`）保持复核。

**验收**：`only_subscription_accounts_trust_reported_usage_by_default`（只有 anthropic_max / codex）；
`api_and_oauth_creation_share_all_options_and_one_initial_credential` 断言 REST 建的 openai 渠道为 false、
扫码登录建的 anthropic_max / codex 为 true；e2e `subscription channels trust upstream usage by default…`
（订阅号开关缺省开、关掉后摘要变「已自定义」且提交 false；没动开关的渠道提交体不含该字段）。

### 11.90 缓存命中率只算上游如实报了输入和缓存的请求（2026-12-13）

起因：同上。开了信任后，严格口径仍要求「窗口内每条可计缓存的请求都上游实报输入 + 缓存」，线上近 7 天的破坏者除了
已消失的本地重算 1452 条，还有 25 条估算（13 条 120 s 空闲超时、12 条已出字但没等到上游用量事件就结束）
和 3 条画图（Images 接口没有缓存字段）——看几个小时以上的范围几乎总碰到一条，卡片就成了「—」。
用户定：说不清的不管，只算正常的；图片不算缓存。

**做法**（`usage_sources::metrics`）：`cache_hit_bp` 直接取已有的配对子集——`prompt_source = upstream` 且结算输入 = 上游输入、
且上游报了缓存读取字段的请求，分子是它们的缓存读取、分母是它们的输入；估算、本地重算、画图（不报缓存字段）都不进分子分母。
不用改 CH 聚合表（计数器就是原来的 `source_cache_*`）。`measured_* / observed / settled` 几个细分口径照旧返回。
已知取舍：Gemini 未命中时上游省略缓存字段，这些请求会被排除，Gemini 渠道的命中率会偏高（线上没有 Gemini 渠道）；
`observed_cache_hit_bp`（缺字段按 0 计的下界）仍在。首页说明文案补上「哪些请求不计入」。

**验收**：`coverage_uses_eligible_requests_and_observed_rate_avoids_survivor_bias` 与 `usage_sources` / `console_analytics` /
`console_stats` 里原先断言「部分覆盖 → null」的几处改为断言子集值（估算行不进分母、未上报行不算零命中）。

### 11.91 Claude 订阅「直接导入 Token」认 Claude Code 的登录文件，贴错格式就地说明（2026-12-14）

起因：线上管理员新建 Claude 订阅渠道、选「直接导入 Token」，连续三次 `POST /admin/channels` 400（`bad_request`、
`param=credential`，后端不记 400，靠 nginx 回包 98 字节对上）。`channel_credentials::normalize` 只收
`sk-ant-oat…` access token 与 Okapi 自己的 `{"kind":"oauth",…}`；管理员手里最常见的是 Claude Code 的登录文件
（`~/.claude/.credentials.json`，macOS 在钥匙串「Claude Code-credentials」，同一份 JSON），或者误贴 refresh token /
API Key，页面只回一句「请求参数有误」，看不出错在哪。

**做法**：
- 后端（`okapi-console/src/channel_credentials.rs`，建渠道 / 加 key / 轮换 / MCP 共用）：Anthropic 订阅额外认
  `{"claudeAiOauth":{accessToken, refreshToken, expiresAt(毫秒), scopes[]}}`（整份或里面的对象）——refresh token 保留
  （渠道能自己续期），`expiresAt` ≥ 1e11 视为毫秒换成秒，`scopes` 以空格拼进 `scope`（刷新被拒 `invalid_scope` 时据此决定能否降级）；
  从请求头复制来的 `Bearer sk-ant-oat…` 去掉前缀。其余校验不变（带 refresh 必须有到期、token 只能是可见 ASCII），Codex 不认这种文件。
- 前端（`drawer/oauth-import.ts`）：同一套认法在提交前判断，贴的是 refresh token / API Key / 残缺 JSON / 没有 access token 的 JSON /
  中间带空格 / 认不出，就在输入框下说明并禁用「下一步」「新建」「轮换」；导入说明补上 `.credentials.json` 的位置。

**验收**：`channel_credentials` 单测（登录文件整份 / 内层对象 / 只有 access / `Bearer` 前缀；缺到期、缺 access、残缺 JSON、Codex 不认）；
`gateway_oauth_channels` 的 `claude_code_login_file_imports_refreshable_and_renews_on_first_use`（过期的登录文件导入后首个请求先刷新再转发、结算一次）
与拒收用例补两条；e2e `oauth-maintenance.spec.ts`「导入 Token 贴错格式就地说明并拦下…」。

## 12. 容量阶梯与故障模式（架构 Review 结论）

### 12.1 容量三档位（前两档只改部署不改代码）

| 档位 | 量级 | 动作 |
| --- | --- | --- |
| 一 | ≤3 亿/日（覆盖「千万/日」目标约 30 倍裕量） | 单 Redis + 2 个 Lua（约 40k QPS 峰值上限）、PG 单机（峰值约 1k TPS 记账事务）、gateway 水平扩 |
| 二 | 3–10 亿/日 | Redis Cluster 按 `{user}` hash-tag 分片——**预扣/结算均为单用户单槽操作，无跨槽事务，容量线性扩展**（本设计最关键的可扩展性保证）；PG 按月分区已内置 + gateway 微批组提交（压测确认 PG 写瓶颈后引入，M1 先单事务）；CH 调批参 |
| 三 | 10 亿+/日 | 唯一架构级动作 = PG 按 user_id 分片（Citus 或手动，分片键已预留）；CH 分片 + 分布式表 |

### 12.2 故障模式表（无单点）

| 故障 | 行为 |
| --- | --- |
| Redis 挂 | 付费链路 fail-closed 拒绝（宁停不错账） |
| Redis 活着但数据没了（重启无持久化 / 切空副本 / maxmemory 淘汰 `bal:{}`） | 余额读作 0 → 全站付费请求 429 拒绝，**不自愈**；对账扫出差异后走 `/admin/reconciliation/repair` 按账本重建（§11.22） |
| PG 挂 | 同上；依赖 PG HA 恢复 |
| NATS 挂 | 同事务 outbox 兜底，worker 恢复后重投 |
| CH 挂 | chsink spill 落盘重放；统计查询 fail-closed 501 |
| console 挂 | 数据面不受影响（PriceBook L1 副本 + 30s epoch 自校验） |
| worker 挂 | 多副本 leader gate / consumer 分区防重，恢复后追赶 |
| PG 记账吞吐跟不上数据面进量（持续过载 / PG 变慢） | "响应先行、结算后台"的积压**有上界**（`OKAPI_SETTLE_BACKLOG_MAX`，缺省 20000 笔 / 进程，`0` = 不设限）：等待或正在写 PG 的结算数超过上界时，数据面在鉴权之前直接 503 `overloaded`——不预扣、不碰上游、不产生新结算；回落到上界的 3/4 以下自动恢复（滞回，免得在阈值附近每秒翻转十几次），进入 / 退出泄压各记一条 WARN，且 gateway 的 TraceLayer 不再给 503 按请求刷 ERROR（泄压与"无可用渠道"各有自己的信号）。上界 ≈ 记账速率 × 30s 下线窗口（档位一 PG 约 1k TPS），保证 SIGTERM 时积压能在 `SETTLE_DRAIN_CAP` 内落完而不是被放弃 |

### 12.3 已知边界（诚实声明）

1. 超大单用户打满单 Redis 分片——缓解：用户级限流 + 大客户拆 Team 子 key。
2. 流式 token 增量计数的 CPU 成本——tiktoken-rs 增量计数，M1 压测确认。
3. 跨区多活不在范围（单区 HA 足够）。
4. **PG 记账速率是单进程可持续吞吐的硬上限**（2026-09-06 压测取证：零延迟 mock 上游下 gateway 进 4.7k–11.7k RPS，本机 Docker PG 落账约 1k 笔 / 秒，8 分钟后内存里堆了 26 万笔"Redis 已扣、PG 未记"的结算，SIGTERM 等满 30s 后被放弃，PG 只落了 166k / 426k 笔）。"响应先行、结算后台"只吸收突发，不放大持续吞吐；上界之内的积压仍会让 Redis 余额在最长「上界 ÷ 记账速率」（缺省约 20s）内低于账本，对账在这段窗口里会把"空闲但有未落账结算"的用户报成漂移，`/admin/reconciliation/repair` 的双采样稳定性判定不能覆盖这么长的窗口，积压期间不要手动修复。根治仍是 §11.23 挂着的微批组提交 / 持久结算队列。压测因此分两种口径：`OKAPI_SETTLE_BACKLOG_MAX=0` 量网关自身开销（`docs/perf-report.md` 现有数字），缺省上界量可持续吞吐（≈ PG 记账速率）。

## 13. 里程碑与验收（M0–M4）

> 验收基线：老仓库 pytest parity 套件（语言无关黑盒资产）+ 公式与 new-api 对拍。

### M0 纯逻辑（含仓库初始化）

范围：cargo workspace 脚手架 + CI（clippy/fmt/deny + 禁 float 金额 guard 脚本移植）；`okapi-domain`（money newtype、tokens、计费状态机）；`okapi-pricing`（PriceBook 编译器、ArcSwap L1、epoch 订阅、修饰器栈求值）。
验收：property test（proptest）全绿；与 new-api 公式**同输入同输出对拍**（fixture 表覆盖三层倍率/缓存/按次/阶梯/免费）；guard 拦截裸 float 进计费路径。

### M1 最小闭环

范围：`okapi-store`（sqlx migrations、fred、连接管理）；`okapi-ledger`（reserve/commit/refund Lua + PG 同事务记账 + outbox 写入）；`okapi-providers/openai` + mock 上游；`okapi-api` DTO；gateway 角色（/v1/chat/completions 流式+非流式、鉴权中间件、限流、**SSE 转发器：首字前缓冲 + 单渠道 failover**）；单用户模式；trust_upstream_usage；cache 透传 parity 用例。
验收：pytest p0 全绿；空回复不计费、断流 failover、负余额拒绝三个专项用例；30min 混合流量 soak 无泄漏。

### M2 异步面 + 控制面

范围：worker（outbox relay SKIP LOCKED、chsink 批写 CH + spill、DLQ、三方对账 reconciler、分区维护）；console（渠道/用户/定价 CRUD、PriceBook epoch 发布广播、RBAC 权限点框架 + 三内置角色 + 自定义 admin 角色、user_groups + 渠道可见性矩阵、代客操作、缓存清理、按日志退款/调整打标）；渠道状态机 + 三层粘性 + 双层并发 + 重试矩阵；model_aliases；client_type 列；CH TTL/保留内置。
验收：24h soak 三方对账零差异；双副本并发凭证刷新压测（锁正确性）；状态机转移穷举单测；p1 套件全绿。

### M3 生态

【状态注记 2026-08-30】主线已落地：anthropic 双向 / gemini / Responses 降级 / embeddings / images（per_call×n）/ custom_pass / thinking-to-content / reasoning 后缀 / 能力+成本感知调度 / 前端（门户+管理+价格页+账单解释器+模拟器+导入+Setup）/ 邮箱密码+TOTP+通用 OAuth / MCP 只读 / i18n 双语。deepseek 方向 = openai_compat 通道复用（无独立模块必要）。顺延项：rerank、audio/videos 端点、倍率对比合并工作台、Telegram 登录（非标 OAuth）、Playwright e2e 冒烟【已达成：`frontend/e2e/smoke.spec.ts` 打真实 console，2026-09-01 扩至 9 例含管理端（演示超管凭据，缺则跳过），见 §11.12 末段】；MCP Inspector 走查【以自动化协议套件等价覆盖（console_mcp/console_mcp_write 共 5 套件：initialize/tools list+call/RBAC/三道闸/审计）；交互式 Inspector 连接方式：`npx @modelcontextprotocol/inspector` → Streamable HTTP `http://<console>/mcp` + Bearer key】。

范围：anthropic/gemini/deepseek 方向模块 + Responses 降级 + embeddings/rerank + custom_pass + 媒体计费（含视频端点）+ thinking-to-content + reasoning 模型名后缀；能力感知路由 + 成本感知权重；前端 SPA 全量（用户门户 + 管理后台 + 公开价格页 + 账单解释器 + 定价模拟器 + 倍率对比合并工作台 + new-api JSON 导入向导 + Setup 初始化向导）；OAuth/OIDC（含 Discord）+ TOTP 2FA + Turnstile 注册风控；MCP 只读工具面；i18n 全量。
验收：全量 pytest parity；前端 e2e 冒烟（Playwright）；MCP Inspector 走查全部只读工具；i18n lint 零裸文案；new-api 官方 ratio JSON 一键导入成功。

### M4 收尾

【状态注记 2026-08-30】已落地：`deploy/`（发布 Dockerfile：前端产物 embed-web 单二进制；compose 单机/多角色双 profile；K8s manifests 含 gateway HPA；Nginx SSE 模板）；`scripts/smoke-all.sh`——`okapi all` 单机形态冒烟（验收项）四断言全绿；rust-embed 嵌入实测；**MCP 写工具面 + diagnose**（§7.2 M4 行，三道闸 + confirm 两段式 + `mcp:{key_id}` 审计，redemption_create 随兑换码体系顺延）；**缩尺压测报告** `docs/perf-report.md`（三处压测驱动的热路径修正：非流式结算后台化 674→4016 RPS、SSE 关流不等结算 360→3098 RPS、结算写入背压闸——Linux 复测实锤记账雪崩后收口 12 处落点，ERROR 数百条→0；Linux 容器 8vCPU 限额复测 json 10874 / stream 10402 RPS 皆 0 错误，≥3k 达标超 3 倍；裸金属正式复测与 10 万 SSE 持有专项待办）；**迁移工具** `okapi migrate newapi`（JSONL 三表 + quota×2 换算 + 幂等 + dry-run，样本库演练全量校验通过——M4 验收"迁移演练"达成）+ `okapi migrate okapi-old`（老 Go 版五表：bcrypt 密码双轨免重置登录、AES-GCM 密文解 key 重哈希、providers×keys→channels、单价→倍率换算；样本库演练 1 用例含 dry-run/幂等二跑/改密不回退/无口令降级四场景全绿）；**兑换码体系**（表/console 批量生成/门户原子核销/MCP redemption_create 两段式，并发核销恰一成功用例；已按 docs §1.6 定案改 code_hash 明文不落库）；**支付闭环**（§11.2：recharge_orders 状态机单向 0→1 行级原子；epay MD5 签名下单/回调（应答纯文本 success、金额 CNY 千分比整数汇率分粒度向上取整）+ Stripe Checkout 外呼与 webhook HMAC-SHA256 验签；重放幂等与错签名拒绝均有用例；credit 事件 event_type=recharge actor=system:payment）；**audio 端点**（speech 字符计费 / transcriptions per_call + multipart 重组 + duration 入快照）；**Team 层**（§6.1 定案实现：migration 0008、成员限额软实时计数 spend:tm:*、五个计费端点统一 check/record、console 建团/成员/发 key/分账、全生命周期用例）。

范围：压测报告（对标 §12.1，含双副本并发场景）；K8s manifests + compose 模板；迁移工具（老 ok-api converter + 数据迁移）【已交付：new-api 三表 + 老 ok-api 五表双源】；MCP 写工具 + diagnose；Team 层；套餐×兑换码增强；自助充值支付闭环（epay 聚合 + Stripe，回调幂等，§11.2）；余额有效期；通知多路；保留策略/排行榜界面；Realtime WebSocket + Responses WS 入口桥接【复核 2026-09-26：Realtime 桥接已交付；OpenAI 已有独立 Responses WebSocket 协议，不能用 Realtime 代替。此前“不再单独实现”的判断已失效；Responses 原生 WS 入口已接入多轮、并行流归属、异常断开和逐请求结算，14 项原生网关测试通过；HTTP/SSE 桥接及协议选择已接入并通过 15 项新测试，中途干预及真实供应商联调仍待补齐，详见 docs/core-api-verification.md。Responses 与 Realtime 使用独立租约键】；邀请返利 aff；敏感词/内容安全中间件（可选）【复评 2026-08-30：维持不实现——内容审计三态开关已在 settings 预留，敏感词匹配属站点合规策略差异大且有专业外置方案（前置 WAF/审核 API），网关内置词表收益低，保持热路径干净；按需求单独立项】。
验收：压测达标（单 gateway 8vCPU：混合流式 ≥3k RPS、网关自身开销 P99 <5ms、10 万并发 SSE 稳定持有）；迁移演练：老 ok-api 样本库 → Okapi 全量校验通过；`okapi all` 单机形态冒烟。

## 14. 部署与边缘安全附录

### 14.1 SSE 反直觉项清单（模板随仓库发布）

Nginx：

```nginx
underscores_in_headers on;    # http 块；带下划线的会话头（如 session_id）默认被丢弃，会破坏粘性路由
map $http_upgrade $okapi_connection { default upgrade; '' ''; }   # http 块；WS 带 Upgrade，其余保持空 Connection

location /v1/ {
    proxy_pass http://okapi_gateway;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;               # Responses WS / Realtime 握手；缺了这两行 WS 握手过不去
    proxy_set_header Connection $okapi_connection;
    proxy_buffering off;          # SSE 必须；配合响应头 X-Accel-Buffering: no
    gzip off;                     # event-stream 禁压缩缓冲
    proxy_read_timeout 1h;        # 长流；禁止默认 60s
    proxy_send_timeout 1h;
}
```

Caddy：

```
reverse_proxy okapi-gateway:8080 {
    flush_interval -1
    transport http { read_timeout 1h }
}
```

- gateway 自身**不设全局响应写超时**（等价于 Go 场景禁 WriteTimeout 的教训）；空闲检测靠 15s 心跳帧 + idle timeout。
- 压缩：仅对非 event-stream 响应启用。

### 14.2 CDN / 信任代理两模式

1. 回源 IP 段 CIDR 白名单（传统模式，需维护 CDN IP 列表）。
2. **trusted-header-secret**（#6502）：边缘注入 `X-Okapi-Edge-Key: <secret>`，验证通过才信任 `X-Forwarded-For`；免维护 IP 段。
   真实 IP 提取顺序：edge secret 验证 → XFF 最右非信任跳；不可信来源一律取 socket 对端。

   **【已实现，见 §11.19】** `OKAPI_TRUSTED_PROXIES`（模式一）+ `OKAPI_EDGE_KEY`（模式二），
   两者任一命中即信任来源；缺省仅环回。此前只落了"按序取首个有效值"而无信任闸，
   §11.17 的 key 级 IP 白名单因此可被一个 `X-Forwarded-For` 绕过。
   多级 CDN 场景（M2，Sub2API 吸收）：信任验证通过后可配第三方客户端 IP 头名列表（如 `True-Client-IP`，按声明序取首个有效值；头名规范化去重，上限 16）；未配置默认 XFF 规则。头名列表仅在信任验证通过后生效，不构成独立信任来源。

### 14.3 优雅下线

SIGTERM → 摘流量（readiness 置 false）→ 停接新请求 → 在途 SSE 排水（上限 5min）→ flush PG/CH 批写与 outbox → 退出。

**【实现状态 2026-09-06】** 三角色共用 `shutdown::signal()`，SIGINT / SIGTERM 均触发（此前只听 Ctrl-C，容器 stop 发的 SIGTERM 会把进程直接掐死，`gateway_shutdown` 用例取证后修正）。gateway / console 走 `axum::serve(..).with_graceful_shutdown`：收到信号即关监听（新连接被拒，等价于 readiness 翻假）、在途连接排到自然结束；SSE 排水**未设 5min 上限**，交给编排层兜底：`deploy/k8s/okapi.yaml` gateway `terminationGracePeriodSeconds: 330`、`deploy/docker-compose.yml` 应用服务 `stop_grace_period: 5m30s`（5min 排水 + 30s 结算），`scripts/guard-deploy-manifests.py` 守着这两个值不被改小。gateway 在连接排完后再等后台结算归零（`shutdown::Pending`，chat 流式 / 非流式两条"响应先行、结算后台"路径经它计数；上限 30s，超时告警交对账）——不等这一步，最后一批请求只剩 Redis 预扣、要靠 sweep 才能收口。30s 上限与结算积压上界（§12.2 最后一行，缺省 20000 笔）配套：按档位一记账速率约 20s 落完；调大上界须同步评估 `SETTLE_DRAIN_CAP` 与编排层 grace period，否则又回到"等满即放弃"。worker 的定时循环在同一信号上退出；`okapi all` 三角色一起返回。验收：`bins/okapi/tests/gateway_shutdown.rs`（真实二进制 + SIGTERM：首块后发信号，流完整到 `[DONE]`、新连接被拒、退出码 0、账已 committed 且无悬置预扣）。

### 14.4 入口硬化

- **上游 URL SSRF 校验**（Sub2API url_allowlist 吸收）：管理员配置 channels.api_base 时校验 scheme（默认仅 https）与目标（默认禁私网/环回/链路本地段），内网上游场景可按部署放开；配合出口侧 egress 白名单。**【2026-09-07】管理面外呼不跟随重定向**：闸只校验得到管理员填的那个 URL，跟着 30x 走就能被公网地址引到私网 / 云元数据地址；`HttpPool` 分两族 client，测活 / 拉模型 / 余额 / Turnstile / OAuth userinfo / 支付 / 倍率同步走 `probe`（`Policy::none()`），数据面同样禁用重定向（第三轮审查：避免非 Authorization 自定义鉴权头泄漏，下载类端点也不得携凭证跟随 CDN 跳转）。同日续：订阅 OAuth 的换码 / 刷新、Vertex 服务账号换 token、Bedrock 列模型也换成 `probe`——凡是"拿一个 JSON 回来解析"的外呼都不跟随重定向；仍走数据面 client 的只剩 bedrock / vertex 的按模型测活（和真实请求同一条路）。**闸覆盖的地址不止 `api_base`**：`settings.oauth_token_url`（订阅 OAuth 刷新地址覆写）与 Vertex 服务账号 JSON 里的 `token_uri` 都是网关会 POST 的地址，凭证密封存储、写入口是唯一能校验的地方，建渠道 / 轮换凭证 / MCP 建渠道三处按凭证形状（能解析成服务账号 JSON 即查）过同一道闸，违规回 `credential_token_uri`。DNS rebinding 仍在 backlog。
- **登录耗时不泄露邮箱是否注册**：无此账户、OAuth-only（无密码）账户也空跑一次与真实散列同参数的
  argon2 校验（`identity::find_login_user`），不提前返回。
- WS 治理（Realtime / Responses WS 入口，M4）：per-key 客户端连接数上限（Redis 60s 租约 / 20s 续期）、首消息总超时、turn 间空闲超时。
- 请求体/行缓冲上限见 §3.7；管理后台与门户接口独立限流。

## 15. 风险与开放项

| 项 | 状态 |
| --- | --- |
| 开源协议 | **已定 AGPL-3.0-only**（2026-10-06）：`LICENSE` 为 GNU 原文（GitHub 可识别），附加条款写在 README「许可证」。参照 new-api（AGPLv3 + Section 7 署名附加条款）与 Sub2API（LGPL-3.0）：只有 AGPL 的网络条款管得住「魔改后闭源开中转站」，LGPL 管不到；同样依第 7 条要求修改版保留界面上的「Powered by Okapi」署名（后台 / 门户每页底部留白、登录页与价格页页脚）及其原项目链接（e2e `attribution.spec.ts` 守着）。留商业双许可口：自有代码版权单一，第三方依赖只放行宽松许可证（deny.toml）；接受外部贡献前先定 CLA，否则贡献者的版权会卡住双许可 |
| new-api 全量 DB 迁移工具（用户/令牌/渠道/日志） | 【提前至 M4 已实现】`okapi migrate newapi --dir <dump>`：吃 JSONL 三表导出（users/tokens/channels，字段名=源库列名）；quota→micro 换算（×2，500000 quota=$1）；channels.type 映射（1→openai/3→azure（`other` 列→settings.api_version）/14→anthropic/24,25→gemini/其余→openai_compat 并告警）；model_mapping 列随行导入（azure 的部署名靠它）；幂等（users 按 username、keys 按 key_hash、channels 按 name upsert）；余额入 PG 事件（actor system:migrate）+ Redis credit；`--dry-run` 只统计。日志表不迁（历史统计留源库，CH 从新开始）。定价由 ratio JSON 导入覆盖 |
| 老 ok-api（Go/UUID schema）迁移工具 | 【M4 已实现】`okapi migrate okapi-old --dir <dump> [--enc-passphrase X]`：吃 JSONL 五表（users/api_keys/providers/provider_api_keys/models，PG `\copy (SELECT row_to_json(t))` 导出，DECIMAL 建议 `::text` 保精度）。语义定案：① balance DECIMAL(20,8) USD → micro 定点截断（禁浮点），负余额不入账仅告警；② 密码 bcrypt 哈希原样迁移，`identity::verify_password` 按 `$2` 前缀双轨验证（老用户免重置登录，改密后写 argon2id）；③ API key 老库 key_hash 为 **bcrypt 不可逆**，改依赖 `key_encrypted`（AES-256-GCM + PBKDF2-HMAC-SHA256(100k) 派生，与老 Go `pkg/crypto` 逐字节对齐，RFC 7914 向量对拍）解出 `sk-` 明文重算 SHA-256；不可解密者**一律不落库**（宁缺毋滥：错哈希=永久鉴权失败）并计入 `keys_undecryptable` 提示用户重建；④ providers×provider_api_keys → 每 key 一 channel（`old/{code}/{key_name}`，保留独立 base_url/models/weight/priority——吸收老库"key 级路由属性"而非退化为 provider 级）；⑤ models `token` 型 USD/1K → 倍率（基准 $0.002/1K，completion/cache 由单价比推导）、`request` 型 → per_call micro，hourly/monthly 不迁告警；⑥ 幂等锚 = email/key_hash/channel name，二跑不覆盖已改密码（`COALESCE(users.password_hash, ...)`）。**不搬**老库 pricing_rules 五表（规则本体 + 4 张 binding）——Okapi 以 price_groups + user_pricing + tier_ratios 表达同等语义（吸收设计不照搬结构，见 §11.4）；plugins/proxy_ips/audit 等运维域同理不迁 |
| provider 首发范围 | 定案：openai / anthropic / gemini / deepseek + OpenAI 兼容通道兜底；长尾专属渠道不做 |
| PG-only 取舍 | 已定案（§1.3）；若未来必须兼容 SQLite 需重估 sqlx 方案，成本高，尽量不回头 |
| rmcp 协议跟进 | MCP 规范迭代快，锁定 2026-07-28 稳定版，升级走独立 PR |
| tiktoken CPU / 微批组提交 | M1/M2 压测数据驱动，不提前优化 |

### 审计加固补充

管理面普通 guard 仅接受 All 范围，Own 必须经 guard_scoped 加属主过滤；MCP channel_toggle/channel_test 与 HTTP 同样校验 owner。`/v1/models` 与 `/v1beta/models` 需要数据面鉴权并按 key 模型白名单过滤。透传拒绝点段、反斜线、剩余百分号与 URL 分隔符，白名单按路径边界匹配；零用量端点拒绝非 per_call 报价。密码散列与校验走有并发上限的 spawn_blocking；邮箱验证码使用 GETDEL，每次尝试消费一次。Stripe、登录 OAuth 和通知 webhook 出站 URL 走渠道相同 SSRF 策略，webhook 禁止重定向。档位倍率直接解析十进制定点，任何非法档位禁用整条模型并告警；用户倍率用 RatioFp 校验。

### 第三轮审查加固（2026-09）

- 管理员升降级仅超级管理员可操作，角色变更同时清除旧自定义角色绑定；所有出站客户端均拒绝重定向，避免渠道自定义鉴权头泄露。
- 主流 SSE 在解析前限制每事件 16 MiB、整流 64 MiB；缓冲响应也有上限，错误体最多 1 MiB。畸形 Bedrock chunk 显式报错。Gemini 流持续读取到 EOF，独立 usage 帧参与结算。
- 预扣与兜底估算包含工具定义的字符串及属性名；reasoning_content/reasoning 纳入产出与字符估算。HTTP 请求（含 failover 与流）总寿命 8 分钟，短于 10 分钟预扣 TTL；首字后错误以 SSE error 通知客户端。
- 维护任务各自运行并采用 Skip 时钟，互不阻塞；视频创建 24 小时仍无终态即标记超时，并通过现有幂等退款记录全额退款。
- TOTP 绑定/解绑要求密码重验证，绑定凭据绑定用户及会话且 5 分钟过期；成功时间片单次消费，禁止覆盖已绑定设备。
- 密码重置只使用配置的 site_url，控制台禁止嵌入框架。远程首次 setup 必须提供配置的初始化令牌；本机初始化仍可直接执行，并按关键接口限流。
- 图片批次准入仅统计未清理批次的运行预算；已清理的幂等元数据保留，但不永久消耗运行容量。

第三轮交付细节：通知以短租约互斥投递，失败释放租约，成功才开始静默窗。Webhook 可配置 `secret`，签名为 HMAC-SHA256(`at + "." + 原始 JSON body`)，随 `x-okapi-timestamp` / `x-okapi-signature: sha256=…` 发送；接收方应验证签名和时间窗。逐用户余额须通道显式 `include_balances:true`。NATS relay 先认领 10 分钟租约并提交，再以最多 32 并发、每笔 5 秒发布；5 次失败或畸形事件进 DLQ，重投沿用原 outbox event_id。DEFAULT 分区保留策略按每事务 1000 行、每轮每分区最多 10 批清理，财务回执/汇总与删除同事务，保留 DEFAULT 分区本身。

部署与接口兼容说明：生产 compose 必须显式提供 `POSTGRES_PASSWORD`、`CLICKHOUSE_PASSWORD`、`OKAPI_MASTER_KEY` 和 `OKAPI_SETUP_TOKEN`，控制台端口默认仅发布到主机环回；远程初始化请求须带 `setup_token`。TOTP enroll body 新增必填 `password`，新增 `/auth/totp/disable {password,code}`；密码找回须先配置 `site_url`。上游 30x 不再自动跟随；视频超时固定为创建后 24 小时、自动全额退款。金额公式与已发布报价快照格式未变化。

Gemini 外部图片以 fileData.fileUri 转交上游获取，结构化输出以 responseJsonSchema 传递（[官方文件输入说明](https://ai.google.dev/gemini-api/docs/generate-content/file-input-methods)、[结构化输出说明](https://ai.google.dev/gemini-api/docs/structured-output)）；模型对外部 URL 的支持取决于供应商。

复核后保留的既有语义：支付公开入口仅支持 epay/CNY 与 Stripe/USD，因此 JPY/KWD 两位小数问题在当前接口不可触发；reconciliation 的 limit 表示分页大小，all=true 按页扫描全部用户。点击劫持防护已补齐，报告中“跨源 iframe 可读 localStorage”不是浏览器的实际同源策略。

### 第四轮复核补充（2026-10）

OAuth 与密码重置共用配置的 `site_url`，不从 Host 推导地址；无令牌 setup 只接受直接环回连接，带转发头必须使用初始化令牌。网关与控制台共享防框架嵌入响应头。视频下载允许服务端最多五跳受 SSRF 校验的 CDN 跳转，跨 origin 清除渠道凭证和自定义头；其余出站仍拒绝重定向。后台 worker 提前退出或 panic 显式告警并退避重启，下线时停止重启。Chat→Responses 保留 reasoning summary 增量和终态，合成 SSE 错误按入口协议组装。完整数据库回归使用独立实例，journal 单测用独立 hash-tag。对账页大小不改为全域扫描上限，保持全量覆盖契约。

非 UTC 机器上的统计恢复也遵守这一边界：原始流量与保留视图的时间桶均以机器时区的同一种文本键展示和匹配；后台历史语音扫描的游标始终按 UTC 解析，不使用查询会话时区推导存储时间。

日视图转换须在扩展前保留可验证的用户、维度及日期范围，并下推到分钟、小时和 UTC 日粒度的保留源。日期按桶覆盖的本地日期端点取保守超集，避免其他用户或窗口外的未分类旧记录阻断本次查询；无法验证的复杂谓词继续使用完整覆盖检查。

各粒度使用相同的完整 UTC 日包络裁剪范围，再在最终结果按本地日期过滤。恢复过程需要将 UTC 日总量与该日完整小时证据对比，不能先按本地日期剪掉半天证据后误报历史缺失。

工具费用的 `included` 配置只接受 `billing` 字段；额外单价必须显式拒绝，不能由空结构反序列化静默忽略。此项仅收紧配置校验，保留已发布费用公式和现有回执格式。

缺少上游 usage 时，非流式 Chat 可见 reasoning 文本与 Responses reasoning summary 也进入既有字符密度估算，和流式增量一致；summary 不重复计算，密文不按字符估算，真实上游 usage 仍优先。

门户缓存展示区分完整命中率、已配对上游样本命中率与已记录缓存 Token。完整采集不足时优先展示接口的 `measured_cache_hit_bp` 并标明样本数量，不能将其冒充整个窗口的命中率；已记录的缓存 Token 不因命中率缺失被隐藏。日/模型折叠按样本输入 Token 加权，不平均百分比，未知和已观测零仍分开。
