<div align="center">

# Okapi

**自托管的 AI API 网关：统一入口接入多家大模型，调度可编排，上游可验真，每一笔账都能展开成算式。**

Rust 单二进制 · 管理后台 / 用户门户 / 模型广场一体 SPA · OpenAI / Anthropic / Gemini 协议互转 · 内置 MCP

<sub>A self-hosted AI API gateway written in Rust: one OpenAI / Anthropic / Gemini compatible endpoint in front of many LLM providers, with policy-driven routing, three-layer upstream model verification, exact micro-USD explainable billing, and a modern admin console &amp; user portal.</sub>

[![ci](https://github.com/qiaojinxia/okapi/actions/workflows/ci.yml/badge.svg)](https://github.com/qiaojinxia/okapi/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/qiaojinxia/okapi)](LICENSE)
![Rust](https://img.shields.io/badge/Rust-single%20binary-DEA584?logo=rust&logoColor=white)
![React 19](https://img.shields.io/badge/Frontend-React%2019%20%2B%20Tailwind%204-38BDF8?logo=react&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-2025--06--18%20(22%20tools)-2563EB)

[核心亮点](#核心亮点) · [界面导览](#界面导览) · [快速开始](#快速开始) · [系统架构](#系统架构) · [功能清单](#功能清单) · [部署](#部署) · [MCP 接入](#mcp-接入)

</div>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/admin-dashboard-dark.png">
  <img alt="Okapi 运营概览：待办告警、实时 QPS、调用质量、请求量与收入趋势、模型用量分布" src="docs/screenshots/admin-dashboard.png">
</picture>

<p align="center">
  <sub>运营概览（随系统主题自动切换浅色 / 深色）——实时 QPS、待办异常、调用质量、趋势双轴与模型排行一屏掌控。</sub>
</p>

## 核心亮点

| 维度 | 为什么选 Okapi |
| --- | --- |
| **高性能数据面** | Rust 单二进制多角色，热路径只碰 Redis 与上游、零跨服务调用。8 vCPU 容器压测 **10,874 RPS（JSON）/ 10,402 RPS（SSE）零错误**，2 万并发流持续 120s 零泄漏。 |
| **每一分钱可验算** | 计费路径全程 `i64` micro-USD 定点运算（CI 禁浮点守卫）。每笔请求落一份可回放 `pricing_snapshot`，在界面直接展开成逐项算式；配三方对账与负毛利自动熔断。 |
| **上游模型防套壳** | 独创**协议与能力探针 + 贝叶斯分词器指纹 + ModelTrace 行为指纹**三层验真，行内一键发包校验真实模型与能力完整性，识别套壳与偷换。 |
| **策略调度可编排** | 分组支持有序调度池链按序降级；池内支持 6 种选路策略、多窗口订阅额度清仓（5h/7d）、条件规则、灰度分桶、质量降权与 **Dry-Run 模拟选路**。 |
| **全栈现代化界面** | 管理后台、用户门户与公开模型广场合一；全新 OKLCH 纸白 / 冷灰暗板双主题与物理弹簧动效，支持中英双语、分组导航与移动端响应式操作。 |
| **轻部署 &amp; AI 可管** | **NATS 与 ClickHouse 均为可选**，单机默认 PG + Redis 即可跑通；内置 **22 个系统 MCP 工具**（RBAC 裁剪 + 三道写操作闸），既可在**试用台 Agent 工作台**免配置直接控管网关，也可接入外部 MCP 客户端。 |

## 适用场景

| 场景 | 典型用法 | 开箱能力 |
| --- | --- | --- |
| **运营 AI 中转站** | 对外提供统一大模型 API、多档分组定价与商业化售卖 | 倍率 / 阶梯 / 按次计价、周 / 小时 / 月订阅套餐、钱包结算、支付宝 / 微信支付 v3 官方直连、epay &amp; Stripe、兑换码、邀请返利、每日签到、内容合规过滤、公开模型广场 |
| **团队统一出口** | 聚合多家官方 Key 与云厂商账号，控制成本并留痕审计 | Team 团队限额与分账、RBAC 细粒度权限、多信号客户端识别与渠道门禁（`allowed_clients`）、全链路审计日志（前后对比）、可选对话存档 |
| **个人自用聚合** | 将个人 API Key 与 Claude Pro/Max、ChatGPT Codex 订阅汇聚一处 | 5h / 7d 滚动额度紧迫度调度、客户端协议兼容（Claude Code / Codex CLI）、出口代理一号一 IP、一键导出到 cc-switch / Cherry Studio / NextChat |

## 界面导览

> 以下截图均由真实前端构建与接口桩生成（虚构演示数据），可在 `frontend/` 下运行 `pnpm build && pnpm exec playwright test -c playwright.readme.config.ts` 一键复现。

### 管理与运维视角

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/admin-channels.png" alt="多协议渠道列表与 24 小时健康状态">
      <p><b>多协议渠道与 24h 健康遥测</b><br />卡片 / 列表双视图；每张卡聚合 48 槽 24 小时成功率条、TTFT、5h / 7d 订阅额度窗口、Key 冷却倒计时、上游余额与 30 天花费，支持置顶与仅看异常。</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/admin-pool-simulate.png" alt="调度池策略中心与 Dry-Run 选路模拟">
      <p><b>调度策略中心与 Dry-Run 模拟</b><br />版本化策略文档支持多窗口清仓、条件规则、灰度与质量降权；保存前直接 Dry-Run 走完整生产选路管线，列出生效池链、候选排序、紧迫度评分与排除原因。</p>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <img src="docs/screenshots/admin-model-verify.png" alt="三层模型验真报告">
      <p><b>三层上游模型验真</b><br />钉住单条渠道真实发包，流式输出 L1 协议/Tool Calling/Thinking 签名、贝叶斯开集 Tokenizer 指纹概率与 L2 ModelTrace 行为指纹归因，一眼识别套壳。</p>
    </td>
    <td valign="top">
      <img src="docs/screenshots/admin-analytics.png" alt="用量分析立方体">
      <p><b>多维用量分析工作区</b><br />趋势 / 拆分 / 流向三视图共用 6 项可点击 KPI 仪表带（含毛利与成本覆盖率），支持按模型、渠道、用户、密钥、分组任意下钻与自定义日期对比。</p>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <img src="docs/screenshots/admin-conversation-archive.png" alt="对话存档气泡视图">
      <p><b>对话存档（气泡 &amp; 原始 JSON）</b><br />按需开启请求与响应留痕（优先存 ClickHouse，无 CH 存 PG），以对话气泡呈现 System、提问、可折叠思考过程与工具调用参数，可按保留天数自动清理。</p>
    </td>
    <td valign="top">
      <img src="docs/screenshots/admin-audit.png" alt="全链路审计日志">
      <p><b>全链路审计与变更对比</b><br />管理写操作、MCP 调用、身份安全、后台自动熔断与越权拒绝全部留痕；支持按动作、对象、操作者、IP/CIDR、Trace ID 检索，点开看变更前后 Diff 并导出 CSV / JSON。</p>
    </td>
  </tr>
</table>

### 用户门户、账单解释与模型广场

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/portal-overview.png" alt="用户门户总览">
      <p><b>用户门户总览</b><br />按单把密钥或全账户切换视角，实时展示 RPM / TPM、缓存命中率、输出吞吐量、余额可用天数预估、模型消费堆叠图与占比排行（开启后含每日签到横幅）。</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/portal-log-bill.png" alt="账单解释与计价快照">
      <p><b>可解释账单算式</b><br />任意一笔请求点开即见输入/输出/缓存读写/推理/多模态 Token 拆分，以及按当时价格版本、分组倍率与时段折扣展开的逐项计价依据。</p>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <img src="docs/screenshots/public-pricing.png" alt="公开模型广场">
      <p><b>公开模型广场</b><br />无需登录即可按厂商、计费方式、模型能力与上下文规格浏览比价，支持按分组预览折后单价、切换 1M / 1K 计价单位、多模型对比与一键复制调用示例。</p>
    </td>
    <td valign="top">
      <img src="docs/screenshots/admin-dashboard-dark.png" alt="深色主题看板">
      <p><b>深色主题（OKLCH 暗板阶梯）</b><br />全站亮 / 暗 / 跟随系统三态切换，深色模式独立校准背景、卡片、浮层与低饱和语义色对比度，夜里排障与长时间值守同样清晰克制。</p>
    </td>
  </tr>
</table>

## 快速开始

只需要 Docker，默认拉取官方多架构预构建镜像（`linux/amd64` / `linux/arm64`，已内嵌 Web 前端），无需编译、无需安装 Rust：

```bash
git clone https://github.com/qiaojinxia/okapi.git && cd okapi
cat > deploy/.env <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 16)
CLICKHOUSE_PASSWORD=$(openssl rand -hex 16)
OKAPI_MASTER_KEY=$(openssl rand -hex 32)
OKAPI_SETUP_TOKEN=$(openssl rand -hex 16)
EOF
docker compose --env-file deploy/.env -f deploy/docker-compose.yml --profile single up -d
```

> [!NOTE]
> - 镜像标签：`ghcr.io/qiaojinxia/okapi:latest` 指向最新正式版（`v*` tag），`ghcr.io/qiaojinxia/okapi:main` 跟踪 `main` 分支，轻量纯 Rust 版（`MIMIC_TLS=0`）对应 `:lite` / `:vX.Y.Z-lite` / `:main-lite`，可通过 `OKAPI_IMAGE` 环境变量切换或固定版本。
> - 如需直接部署裸机二进制，可前往 [GitHub Releases](https://github.com/qiaojinxia/okapi/releases) 下载 Linux `amd64` / `arm64` 预编译包（附 `SHA256SUMS.txt`）；如需本机从源码构建镜像，在上方命令末尾追加 `--build` 即可。

启动完成后三步即可发起第一次调用：

1. 打开控制台 <http://127.0.0.1:8081>，按初始化向导创建超管（填入 `deploy/.env` 中的 `OKAPI_SETUP_TOKEN`）。
2. 在「渠道」接入上游（API Key 或 OAuth 订阅账号）；在「模型定价」配置价格并点击「发布定价」。
3. 在门户「密钥」新建 API Key，将客户端的 Base URL 指向网关（`http://127.0.0.1:8080`）：

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer <你的 key>" \
  -H "content-type: application/json" \
  -d '{"model":"gpt-5.1","messages":[{"role":"user","content":"hello"}]}'
```

网关（`8080`）对外提供服务，控制台（`8081`）默认仅绑定本机。公网部署前请先阅读[部署注意事项](#部署)。

## 系统架构

```mermaid
flowchart LR
    subgraph bin["okapi 单二进制（单进程 all 或拆分多角色）"]
        GW["gateway<br/>鉴权 · 合规过滤 · 选路 · 预扣结算 · SSE 转发"]
        CS["console<br/>管理后台 · 用户门户 · 模型广场 · MCP"]
        WK["worker<br/>outbox 投递 · chsink · 对账 · 熔断 · 清扫"]
    end
    SDK["客户端<br/>OpenAI / Anthropic / Gemini SDK<br/>Claude Code · Codex CLI · Cursor"] -->|"/v1/* · /v1beta/* · WS"| GW
    UI["浏览器 · MCP 客户端"] --> CS
    GW -->|"六家协议互转"| UP["上游供应商<br/>OpenAI · Anthropic · Gemini<br/>Azure · Bedrock · Vertex"]
    GW <-->|"Lua 原子预扣 / 结算"| RD[("Redis")]
    GW -->|"事件账本 + outbox"| PG[("PostgreSQL")]
    CS --> PG
    CS -.->|"可选 NATS / 默认 Redis rev"| GW
    WK --> PG
    WK -.->|"可选分析明细 + MV"| CH[("ClickHouse（可选）")]
```

## 功能清单

以下按模块列出已落地能力与明确待办。设计定案见 [DESIGN.md](DESIGN.md)，里程碑与逐项验收见 [IMPLEMENTATION.md](IMPLEMENTATION.md)，自动化覆盖矩阵见 [docs/verification-checklist.md](docs/verification-checklist.md)。

<details>
<summary><b>数据面：入口协议与格式互转</b>（10 项已落地，1 项待办）</summary>

- [x] `/v1/chat/completions` 流式 + 非流式，SSE 首字前缓冲与跨渠道 failover
- [x] Anthropic `/v1/messages` 原生入口（含 `count_tokens`、`x-api-key` 鉴权、错误壳对齐与顶层组合工具 Schema 展平）
- [x] Gemini `/v1beta/models/{model}:generateContent | streamGenerateContent` 原生入口（Bearer / `x-goog-api-key` / `?key=`）
- [x] `/v1/responses` 原生直转（保住 `previous_response_id` / 内置工具 / reasoning）+ 自动降级 ChatCompletions
- [x] `/v1/embeddings`、`/v1/rerank`（Jina / Cohere 形状）
- [x] `/v1/images/generations | edits`（`per_call × n`）、`/v1/audio/speech | transcriptions | translations`
- [x] `/v1/videos` 提交 / 轮询 / 下载（`per_call × seconds`，任务按用户隔离，上游失败自动退款）
- [x] OpenAI Realtime WebSocket 桥接（per-key 连接租约，断开按累计 usage 结算）
- [x] `/pass/{channel_id}/*` 自定义透传（路径前缀白名单 + 按次计费，禁零费裸透传）
- [x] `/v1/models`、new-api 兼容余额端点 `/v1/dashboard/billing/*`，以及未知路径友好 404 诊断（自动提示重复 `/v1`）
- [ ] 图片 variations；任务型异步中转（Midjourney / Suno 形态）

</details>

<details>
<summary><b>上游供应商与客户端适配</b>（11 项已落地，1 项待办）</summary>

- [x] OpenAI / OpenAI 兼容、Anthropic、Gemini、Azure OpenAI（部署名映射）、AWS Bedrock（SigV4 或 API Key，EventStream 流解码）、Google Vertex AI（SA JWT 换 Token；Claude rawPredict、Gemini generateContent）
- [x] Claude Pro / Max、ChatGPT Codex 订阅凭证 OAuth 登录成渠道（实验性）
- [x] 多信号客户端识别层（覆盖 40+ AI 编码 Agent、对话客户端与 SDK）+ 渠道级 `allowed_clients` 白名单门禁
- [x] 出口代理一等资源（代理 / 代理组、继承 / 直连 / 单代理 / 代理组出站；一号一 IP 固定分配、后台探测、被动熔断与全局默认出口）
- [x] 渠道自定义请求头、声明式请求改写（`request_overrides`）、声明式 HTTP 路由映射（`advanced_routes`）、通配/正则模型映射、上游状态码映射与响应头白名单；配套 12 套主流厂商声明式预设模板与生产同源 Dry-Run 行为模拟器（实时路由轨迹与请求体 Diff）
- [x] 上游模型发现（fetch-models）、上游余额定时查询与低余额自动停/启用、上游倍率在线同步（fetch / apply，不自动改价）
- [x] 单渠道多 Key 管理（逐把增删、独立限流与清冷却）、批量渠道操作与模板创建
- [x] 渠道凭证 AES-GCM 信封加密、上游 URL SSRF 校验
- [x] 渠道模型验真：协议与能力探针、贝叶斯分词器指纹、ModelTrace 行为指纹三层核验（支持离线参考库 `OKAPI_MODEL_VERIFY_DIR`）
- [x] 跨协议 `reasoning_effort` / `thinking` / `reasoning` 归一与展开、模型修饰符（`@effort:high` / `-thinking-128`）、thinking-to-content、`cache_control` 断点保留、Gemini 工具 Schema 清洗与 `dropped_fields` 诊断
- [x] 主流新模型预设与参数形状自动补齐（未列明 ID 按家族形状兜底）
- [ ] Bedrock 非 Anthropic 模型（Converse 转换）

</details>

<details>
<summary><b>路由、调度策略与容错</b>（14 项已落地）</summary>

- [x] 分组有序调度池链（`pool_codes`）：主池无可用渠道时按序降级到后续池，池本身聚焦成员与策略，无可用渠道时准确返回 404
- [x] 六种选路策略：优先级加权、最低时延、最少用量、最少并发、最早重置、订阅额度过期紧迫度（`expiry_urgency`）；能力感知过滤与成本感知权重
- [x] 调度策略中心：按池版本化策略文档（条件规则、硬护栏、主/备/灰度角色、会话一致性灰度分桶、单独摘流），保存前可与已保存策略并排 Dry-Run 对比
- [x] 订阅额度窗口调度：综合 5 小时 / 7 天两窗口剩余额度与重置倒计时，优先消耗即将过期作废的额度，长上下文自动避开快见底账号
- [x] 低质量自动降级与摘流（按池开关，保底不摘空）
- [x] 三层会话粘性（按模型隔离，辅助小模型不抢主对话缓存账号）、双层并发控制与重试矩阵
- [x] 上游错误跨协议归一、模型级短冷却、529 过载指数退避与 Key 状态机自动恢复
- [x] 渠道 Key 后台探测恢复（直连静态 Key，不误启人工停用）
- [x] 渠道级请求策略可配（最大尝试次数、追加重试状态码与凭证失效/耗尽判定）
- [x] 首字前跨渠道 failover；首字后同渠道换 Key 重试不串流
- [x] 请求级路由偏好（OpenRouter 形状）与路由诊断器
- [x] 结算积压背压闸、SIGTERM 优雅排水与后台任务统一监管
- [x] 多副本一致：在途计数汇总、可选 NATS 广播或无 NATS 的 Redis 单调 revision 2s 轻量同步、Redis 周期任务租约、故障状态跨副本同步
- [x] 渠道探活与路由模拟复用生产数据面路径（含 `advanced_routes` 与出口代理）

</details>

<details>
<summary><b>计费、增长与账本</b>（15 项已落地）</summary>

- [x] 倍率 / 阶梯 / 按次三种计价模式 × 分组倍率 × 用户系数，分组价格变更自动发布且不泄漏未发布模型草稿
- [x] 四类修饰器规则（量级 / 时段 / 折扣 / 负载加价），每步写入 `pricing_snapshot` 可展开核验
- [x] 缓存读 / 写双轴（兼容分时长缓存写入）、音频 / 图像 / 视频多模态独立倍率与 `service_tier` 档位倍率
- [x] Redis Lua 原子预扣 → 上游调用 → usage 微批组提交结算 → PG 事件溯源 + outbox；缺键自动回源 PG 重建自愈
- [x] 失败原额退款、按日志退款/调整打标与 `request_id` 幂等
- [x] 三方对账（事件重放 ↔ Redis 热余额 ↔ PG 快照）与按账本修复；DLQ 处置
- [x] 上游成本采集与毛利分析、负毛利自动熔断（可手动解除）
- [x] 周期滚动订阅套餐：支持按 N 小时 / 周 / 月切窗与订阅池优先扣减，支持钱包余额直接购买套餐
- [x] 每日签到激励：可配随机奖励区间、连续签到加成与门户一键领取横幅
- [x] 余额有效期、邀请返利、兑换码（限用户 / 限 IP / 兑套餐，并发核销恰一成功）
- [x] 支付闭环：官方支付宝直连（RSA2 电脑网站 / 当面付扫码）+ 微信支付 v3 直连（Native 扫码 + AES-256-GCM 回调解密）+ epay + Stripe Checkout，回调验签、商户绑定与幂等核销
- [x] 限流四件套：分组 `[rpm, rph]`、Key 级 RPD / 日 Token 上限、用户 × 模型 RPM、无效 Key 每 IP 限流
- [x] 密钥周期预算：单把 Key 独立设置日 / 月消费上限（UTC 自然日 / 月）
- [x] 用户专属价（按用户 × 模型覆盖倍率或绝对单价，支持有效期）与模型别名
- [x] 后台可配置金额展示小数位数

</details>

<details>
<summary><b>用户、身份、合规与安全</b>（13 项已落地，1 项待办）</summary>

- [x] 邮箱密码（argon2id）+ 邮件验证码 / 找回密码（SMTP），支持 Turnstile 注册风控与注册/邀请策略
- [x] GitHub / Discord / LinuxDO 预设 + 任意标准 OAuth2 / OIDC 自定义接入
- [x] TOTP 两步验证、Web 会话列举 / 单条吊销 / 一键全吊 / 在线数上限；网页登录 Key 绑定浏览器会话，控制台走 HttpOnly Cookie + 同源 CSRF 校验
- [x] RBAC 权限点 + 三内置角色 + 自定义角色；渠道属主 own / all；分组可见性矩阵；代客操作
- [x] Team 团队协作（成员限额、分账、团队 Key）
- [x] 内容合规过滤：内置敏感词库与正则规则（支持阻断 / 脱敏、Unicode 归一化、扫描上限、管理员与指定分组豁免及后台在线试测台）
- [x] Key 级 IP 白名单、通配模型白名单（别名自动归一）+ 转发头信任闸（CIDR / Edge Key 双模式）
- [x] 门户自助安全：密钥原子轮换、自主收紧单 Key 限流、低余额 / 密钥到期邮件与 Webhook 提醒
- [x] 对话存档（缺省关）：保存请求与响应原文（优先 ClickHouse，无 CH 存 PG），可配截断上限与保留期、自动清理、气泡查看与单条删除
- [x] 关键接口每 IP 限流（登录 / 注册 / TOTP / 兑换）
- [x] 全链路审计日志：管理写操作、MCP、身份安全、后台自动动作与越权拒绝全留痕；带 IP / UA / Trace ID / 前后 Diff 与删除快照，支持多维检索与 CSV / JSON 导出
- [x] 登录成功与失败全记录，用户可自助查看近期登录历史
- [x] 单用户模式（release 构建需二次确认）
- [ ] Telegram 登录、LDAP；内容记录三态

</details>

<details>
<summary><b>运营、控制面与可观测</b>（9 项已落地）</summary>

- [x] 渠道 / 池 / 代理 / 模型 / 定价 / 规则 / 分组 / 用户 / 套餐 / 兑换码 / 团队 / 角色 / 模型别名 / 用户专属价全量 CRUD
- [x] 定价 epoch 发布、历史版本任意两版对比、一键回滚、发布前模拟；new-api 倍率 JSON 一键导入
- [x] 站点公告（支持分级徽章与弹窗）、多路通知（Webhook / Email × 事件订阅 × 频率限制）
- [x] 用量分析立方体（ClickHouse）：趋势 / 拆分 / 流向三视图，服务质量看板，经营报表（含核心物化视图漂移检测与兼容自愈）
- [x] 后台热切统计时区（整小时偏移 IANA 时区，即时生效无需重启）
- [x] Prometheus `/metrics` 指标暴露、W3C `traceparent` 贯穿请求诊断与日志、运维监控页汇总集群节点与 24 小时网关趋势
- [x] 全站日志检索、三方对账页、缓存清理与 Setup 初始化向导
- [x] 22 个精选 MCP 工具（Streamable HTTP `2025-06-18`，带标准 `annotations` 读写标注）：普通用户 5 个只读、超管全量；写工具受「全局开关 + `mcp.write` + dry-run/confirm」三道闸保护，并已原生集成至试用台 Agent 工作台
- [x] 单二进制多角色，前端产物编译期嵌入（`embed-web`）；console 独立部署可通过 `OKAPI_GATEWAY_INTERNAL_URL` 桥接远端 gateway

</details>

<details>
<summary><b>前端体验与工程质量</b>（6 项已落地）</summary>

- [x] 管理后台 + 用户门户 + 公开模型广场合一 SPA，按角色分区与懒加载（分析流向图与设置高级区按需加载）
- [x] OKLCH 纸白 / 冷灰暗板双主题设计系统与物理弹簧动效体系，严格遵守 `prefers-reduced-motion` 与 WCAG 对比度
- [x] 按权限分组的导航、可收起桌面图标栏、引导式多步骤渠道创建与未保存拦截
- [x] 账单解释器、定价模拟器、**Playground Chat / Agent 双模式工作台**（ReAct 多步自主循环、11 个 CSP 安全本地工具、虚拟工作区与 Markdown/SVG/HTML/CSV/JSON 实时产物预览、多会话线程、`/` 斜杠命令，以及按 RBAC 权限直连系统 MCP 控制面且写操作强制人工批准）、新手引导与一键导入 Claude Code / Codex（cc-switch）/ Cherry Studio / NextChat
- [x] 简体中文 / 英文双语（静态守卫零裸文案、中英键集对齐、Rust-TS 契约字段校验）
- [x] Playwright 冒烟（真实 console）+ 交互回归（50+ 独立用例集，覆盖多视口、暗色与键盘无障碍）

</details>

<details>
<summary><b>部署与迁移</b>（6 项已落地，1 项待办）</summary>

- [x] 官方多架构容器镜像（`ghcr.io/qiaojinxia/okapi`，`linux/amd64` + `linux/arm64`，含标准版与 `MIMIC_TLS=0` 纯 Rust `-lite` 版）与 GitHub Releases 预编译二进制（内嵌前端 + `SHA256SUMS.txt`）
- [x] Docker Compose 单机 / 多角色双 profile（NATS 改为 `--profile nats` 按需启用，默认直连 PG Outbox 投递）
- [x] Kubernetes manifests（gateway 带 HPA）与 `deploy/nginx-sse.conf` 反代模板
- [x] `okapi migrate newapi` / `okapi migrate okapi-old` 双源幂等迁移（支持 dry-run）
- [x] 容器 8 vCPU 压测 json 10,874 / stream 10,402 RPS 全 0 错误
- [x] 启动输出构建号与 `/healthz` 版本信息，气隙环境可通过 `OKAPI_WORKER_DISABLE` 关闭外联任务
- [ ] 裸金属正式压测

</details>

> **边界说明（明确不做）**：长尾供应商专属渠道（由 OpenAI 兼容 + `advanced_routes` 覆盖）、订阅账号池转售、后台一键自升级、沙盒插件运行时。

## 本地开发

本地源码编译需要 Rust 工具链以及 `cmake`、`clang` 与 `git`（macOS：`brew install cmake`；Debian/Ubuntu：`apt install cmake make clang libclang-dev git`）；日常迭代可加 `--no-default-features` 跳过 C++ 依赖以加速编译：

```bash
bash scripts/dev-deps.sh up     # 启动 PG + Redis + CH + NATS 开发容器（不在本机装服务）
cp .env.example .env            # sqlx 编译期校验与运行时共用
bash scripts/dev-reset.sh       # 重建库并灌入演示数据（打印演示超管账号与管理 key）
cargo run --bin okapi -- all    # 单进程跑齐 gateway / console / worker
```

- 控制台：<http://127.0.0.1:8081>（直接托管 `frontend/dist`）
- 网关：<http://127.0.0.1:8080>
- 前端热更新：`cd frontend && pnpm dev`（Vite 代理 API 到 `8081`）

常用验证：

```bash
cargo test --workspace                                             # 全量测试（依赖开发容器）
cargo clippy --workspace --all-targets -- -D warnings
bash scripts/guard-no-float.sh                                     # 计费红线：禁浮点 / 禁 panic
bash scripts/guard-i18n.sh && python3 scripts/guard-i18n-keys.py   # 前端文案守卫
python3 scripts/guard-query-keys.py                                # query key 工厂守卫
cd frontend && pnpm lint && pnpm build && pnpm test:interactions   # 前端 lint、构建与交互回归
```

分层验证矩阵见 [docs/verification-checklist.md](docs/verification-checklist.md)。

## 部署

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml --profile single up -d   # 单机（okapi all，默认拉取官方预构建镜像）
docker compose --env-file deploy/.env -f deploy/docker-compose.yml --profile multi  up -d   # 多角色
# 需要 NATS 广播热更时追加：--profile nats；本机源码构建时追加：--build
# 升级镜像（生产建议通过 OKAPI_IMAGE=ghcr.io/qiaojinxia/okapi:vX.Y.Z 固定版本）：
docker compose --env-file deploy/.env -f deploy/docker-compose.yml --profile single pull && \
  docker compose --env-file deploy/.env -f deploy/docker-compose.yml --profile single up -d
kubectl apply -f deploy/k8s/okapi.yaml                                                      # K8s（gateway 带 HPA）
```

`deploy/nginx-sse.conf` 是前置反代模板（SSE 不缓冲、长超时、来源 IP 头归一化）。主要环境变量见 [.env.example](.env.example)。

> [!WARNING]
> **`/metrics` 切勿经反代直接暴露公网。** 未配置 `OKAPI_METRICS_TOKEN` 时仅按 socket 对端是否回环/内网放行；反代与 Okapi 同机或同私网时，经反代转发的公网请求对端同样是内网地址。上公网前务必在反代屏蔽 `/metrics` 或配置 `OKAPI_METRICS_TOKEN`（启用后强制校验 `Authorization: Bearer <token>`）。

**横向扩展前必核三件事：**

1. **数据库连接数**：多角色部署时每个 Pod 独立建 PG 池，总连接 = `Σ(副本数 × OKAPI_PG_POOL)`；单进程 `all` 模式拆为 gateway 池与 console/worker 后台池（`OKAPI_PG_BACKGROUND_POOL`，默认 `min(ceil(OKAPI_PG_POOL / 2), 8)`，托管 PG 配额紧时可设为 `0` 共用单池），后台池自带 `statement_timeout`（默认 30s）。调整 K8s HPA 上限时需同步核对 PG `max_connections`。
2. **信任来源 IP**：未配置 `OKAPI_TRUSTED_PROXIES` 时不信任任何转发头（`client_ip` 会变成反代 IP，导致 Key 级 IP 白名单误拒）。容器/K8s 部署应显式配网段或使用 `OKAPI_EDGE_KEY`（Ingress 回源注入同值 `X-Okapi-Edge-Key`）；自建反代需像 `deploy/nginx-sse.conf` 一样清洗或覆写 `True-Client-IP` / `CF-Connecting-IP` / `X-Real-IP`。
3. **时区口径一致**：时段折扣按进程 `TZ` 判定，多副本必须保持相同 `TZ`；统计页「今日 / 本月」与渠道日/周/月额度按后台「系统设置 → 时区」切分；Key 级 RPD 与日/月预算固定按 UTC 自然日/月重置。

`worker` 单副本即可（周期任务走 Redis 租约互斥，多开仅做热备）；`chsink` 吞吐不足可水平加副本。气隙或只读部署可用 `OKAPI_WORKER_DISABLE` 关闭外联任务（`egress_probe`、`ops_sampler`、`unit_calibration`）。

## MCP 接入

`console` 内置 Streamable HTTP MCP 服务（协议 `2025-06-18`，自动下发标准 `annotations.readOnlyHint` / `destructiveHint`），支持 **网页试用台直连** 与 **外部 MCP 客户端接入** 两种方式：

**1. 试用台 Agent 工作台免配置直连（推荐）**

打开门户「试用台」切到 **Agent** 模式即可自动发现同源 `/mcp` 下当前账号有权调用的系统工具，无需手动配置密钥或 JSON：

- 支持与本地虚拟工作区、任务计划清单、精确算费工具组合执行（例如管理员一键运行 `diagnose` + `channel_health` 生成全链路巡检报告 `health-report.md`）。
- **强制人工审批护栏**：只读工具可在 `Auto` 模式下自动执行；所有 `readOnlyHint: false` 的系统写工具在任何模式下都会暂停，必须经操作者审查参数并点击「批准并执行」后才会触发调用。

**2. 外部 MCP 客户端接入**

可直接接入 Claude Code 或任意支持 Streamable HTTP 的 MCP 客户端：

```bash
claude mcp add --transport http okapi http://127.0.0.1:8081/mcp \
  --header "Authorization: Bearer <你的 API key>"
```

请使用门户「密钥」页新建的普通 API Key（网页登录生成的会话 Key 绑定浏览器 Cookie，外部客户端不可用）。

- **按 RBAC 裁剪**：普通用户看到 5 个只读工具（余额 / 用量 / 密钥 / 价目 / 账单解释），超管看到全部 22 个（平台 KPI、渠道健康、日志检索、对账、DLQ、路由诊断及运维写操作）。
- **写操作三道闸**：站点总开关 `mcp_write_enabled`（**缺省关**）+ `mcp.write` 权限点 + `dry-run` / `confirm` 两段确认。总开关关闭时写工具不出现在 `tools/list` 且直接调用被拒；每次调用均以 `mcp:{key_id}` 写入审计日志。

## 文档与工作区布局

| 文档 | 内容 |
| --- | --- |
| [DESIGN.md](DESIGN.md) | 调研结论、倍率计费模型 v3 与前端设计规范 |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | 选型定案、架构、里程碑与逐项验收记录 |
| [docs/database.md](docs/database.md) | 存储层唯一权威（PG / Redis / ClickHouse / NATS） |
| [docs/verification-checklist.md](docs/verification-checklist.md) | 模块 × 维度覆盖矩阵与分层验证入口 |
| [docs/perf-report.md](docs/perf-report.md) | 压测方法与性能报告 |

```text
crates/
  okapi-domain     # 领域基元：金额（i64 micro-USD）/ tokens / 计费状态机
  okapi-pricing    # PriceBook 编译器 + 修饰器栈 + ArcSwap 热更
  okapi-ledger     # Redis Lua 预扣/结算 + PG 事件溯源 + outbox
  okapi-providers  # Provider trait + 按方向拆的协议转换 + Bedrock / Vertex / OAuth
  okapi-store      # sqlx / fred / clickhouse / async-nats 薄封装
  okapi-api        # OpenAI 兼容 DTO + 错误码 + 权限点清单
  okapi-kernel     # 各角色共用的底层：配置、鉴权、合规过滤、调度 Redis、对账与修复
  okapi-engine     # 共享运行时：AppState、凭证与账号控制、选路缓存、模型验真、异步媒体执行器
  okapi-gateway    # 数据面：鉴权准入、预扣 / 结算、选路、上游转发与流式
  okapi-console    # 控制面：管理后台与用户门户 API、MCP
  okapi-worker     # 异步面：结算补写、统计落库、对账告警、到期与分区维护
bins/okapi         # 单二进制多角色入口：okapi gateway|console|worker|all|migrate|seal-credentials
frontend/          # React 19 + Tailwind v4 SPA（管理后台 + 用户门户 + 公开模型广场）
```

## 许可证

Copyright (C) 2026 The Okapi Developers

以 [GNU Affero General Public License v3.0](LICENSE)（AGPL-3.0-only）开源：可以免费使用、修改和商用；分发本项目（含修改版）须沿用 AGPL-3.0 并提供源码；修改后以网络服务形式对外提供（例如运营中转站），须向该服务的使用者提供修改后的完整源码。

依 AGPL-3.0 第 7 条附加以下条款（以英文为准）：

> Additional terms under AGPLv3 Section 7 apply. Modified versions must preserve the attribution notice
> `Powered by Okapi` in the appropriate legal notices and in any prominent about, legal, footer, or
> attribution location presented by the user interface (as shipped: the bottom of every admin console
> and user portal page, and the footers of the sign-in pages and the public pricing page). Modified
> versions that present a user interface must also keep that notice linked to the original project:
> <https://github.com/qiaojinxia/okapi>.

如果所在组织的政策不允许使用 AGPL-3.0 软件，或希望免除 AGPL-3.0 的开源义务，请发邮件至 [qiaojinxia77@gmail.com](mailto:qiaojinxia77@gmail.com) 商谈商业授权。

`frontend/public/vendor-icons/` 下的供应商图标来自 [LobeHub Icons](https://github.com/lobehub/lobe-icons)，按其 MIT 许可证分发（见该目录下的 LICENSE）。渠道模型验真的分词器指纹算法与 `crates/okapi-engine/src/model_verify/tokenizer_bank.json` 来自 [Ikaleio/lm-detector](https://github.com/Ikaleio/lm-detector)，行为指纹打分器是 crates.io 上的 [lmfpd](https://crates.io/crates/lmfpd)，两者都是 MIT 许可证。
