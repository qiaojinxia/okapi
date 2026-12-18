//! 全站日志检索（IMPLEMENTATION §11.12）。
//!
//! 与 `stats.rs` 的分工：那边是**聚合看板**（读 MV，回答"整体怎么样"），
//! 这边是**逐笔明细**（读 `request_log_raw`，回答"这一笔到底怎么了"）。
//! 中转站日常最高频的工单是"我这次请求为什么失败/为什么这么贵"，
//! 只有明细能答——此前该能力仅存在于 MCP `search_logs`（且查的是 PG 而非 CH，
//! 没有渠道/TTFT/重试等排障必需列）与门户的"我自己的日志"。
//!
//! 与看板端点的另一处不同：这里的过滤条件含**用户输入的字符串**，
//! 故一律走 `query_with_params` 绑定参数，SQL 里只出现 clamp 过的整数。

use super::query::Query;
use crate::ch_access::{ch_i64, ch_or_disabled, ch_str};
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_api::permissions;
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

// A reported zero is valid; a legacy zero cannot prove measurement took place.
fn observed_ms(row: &Value, value: &str, reported: &str) -> Option<i64> {
    let ms = ch_i64(row, value);
    let measured = if row[reported].is_null() {
        ms > 0
    } else {
        ch_i64(row, reported) == 1
    };
    (measured && ms >= 0).then_some(ms)
}

/// 检索条件。全部可选，叠加为 AND。
#[derive(Deserialize, Default)]
pub struct LogQuery {
    pub user_id: Option<i64>,
    pub api_key_id: Option<i64>,
    pub channel_id: Option<i64>,
    pub model: Option<String>,
    pub group: Option<String>,
    pub client_type: Option<String>,
    pub error_code: Option<String>,
    /// 按请求 ID 精确定位（工单里用户贴过来的就是它）。
    pub request_id: Option<String>,
    /// 上游请求 ID：给上游开工单时的反查锚点。
    pub upstream_request_id: Option<String>,
    /// 1充值 2消费 3管理 4系统 5错误 6退款 7登录（对齐 new-api 枚举）。
    pub log_type: Option<u8>,
    /// 只看失败：等价 `is_error = 1`，比让用户记住 log_type=5 友好。
    pub errors_only: Option<bool>,
    /// 回看小时数（1–2160，缺省 24）。给了 `from` 时忽略。
    pub hours: Option<u32>,
    /// 绝对区间（RFC3339；对账"某一天的账"用，new-api 日志页同有）。
    /// `from` 单独给 = 从该时刻到现在；`to` 为开区间上界。
    pub from: Option<String>,
    pub to: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
    /// Keyset 游标分页（可选）：传入上一页末尾的 `next_cursor.ts` 与 `next_cursor.request_id`
    /// 实现 O(1) 深度翻页；提供游标时忽略 `offset`。
    pub cursor_ts: Option<String>,
    pub cursor_id: Option<String>,
    /// 统计条（`/admin/logs/stat`）接受服务端短缓存（30 s 新鲜 + 过期后秒回旧值并后台刷新）；
    /// 带 `Cache-Control: no-cache`（页头「刷新」）时照旧回源。明细列表不看这个参数。
    #[serde(default)]
    pub cached: bool,
}

/// 解析游标时间戳（支持 RFC3339 与 ClickHouse 输出的 `YYYY-MM-DD HH:MM:SS.mmm`）。
fn ch_cursor_datetime(input: &str) -> Option<String> {
    parse_ch_ts_utc(input).map(|t| t.format("%Y-%m-%d %H:%M:%S%.3f").to_string())
}

fn ch_datetime(input: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(input.trim())
        .ok()
        .map(|t| {
            t.with_timezone(&chrono::Utc)
                .format("%Y-%m-%d %H:%M:%S%.3f")
                .to_string()
        })
}

/// 编译后的检索条件：整数已 clamp 进 SQL，字符串留在绑定参数里。
struct Filters {
    clause: String,
    /// 外层两阶段延迟物化用的分区裁剪时间边界（相对窗口多留 1h 余量防内外层 `now()` 毫秒漂移）。
    outer_time_clause: String,
    params: Vec<(String, String)>,
}

impl LogQuery {
    fn hours(&self) -> u32 {
        self.hours.unwrap_or(24).clamp(1, 2160)
    }
    fn limit(&self) -> u32 {
        self.limit.unwrap_or(50).clamp(1, 200)
    }
    /// 翻页上限刻意压在 1 万：再往后翻不是人的用法，是把明细当导出用；
    /// 需要全量导出应走 CH 直连而不是让 console 扛深翻页。
    fn offset(&self) -> u32 {
        self.offset.unwrap_or(0).min(10_000)
    }

    /// 时间窗是绝对区间还是相对小时数：给了 `from` 就是绝对区间。
    /// 给了却解析不了 → 400 而非静默回落相对窗口——管理员要"8 月 30 日的账"
    /// 却拿到"最近 24 小时"，比报错糟得多。
    fn absolute_range(&self) -> Result<Option<(String, Option<String>)>, AppError> {
        let Some(from_raw) = self
            .from
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        let from =
            ch_datetime(from_raw).ok_or_else(|| AppError::bad_request().with_param("from"))?;
        let to = match self.to.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => {
                Some(ch_datetime(raw).ok_or_else(|| AppError::bad_request().with_param("to"))?)
            }
            None => None,
        };
        Ok(Some((from, to)))
    }

    fn filters(&self) -> Result<Filters, AppError> {
        use std::fmt::Write as _;

        let mut params: Vec<(String, String)> = Vec::new();
        // 时间边界同样走绑定参数，不拼进 SQL
        let (mut clause, outer_time_clause) = if let Some((from, to)) = self.absolute_range()? {
            params.push(("p_from".to_owned(), from));
            let mut c = "ts >= {p_from:DateTime64(3, 'UTC')}".to_owned();
            if let Some(to) = to {
                params.push(("p_to".to_owned(), to));
                c.push_str(" AND ts < {p_to:DateTime64(3, 'UTC')}");
            }
            (c.clone(), c)
        } else {
            let hours = self.hours();
            (
                format!("ts >= now() - INTERVAL {hours} HOUR"),
                format!("ts >= now() - INTERVAL {} HOUR", hours + 1),
            )
        };

        let mut num = |col: &str, value: Option<i64>| {
            if let Some(v) = value {
                let _ = write!(clause, " AND {col} = {v}");
            }
        };
        num("user_id", self.user_id);
        num("api_key_id", self.api_key_id);
        num("channel_id", self.channel_id);
        if let Some(t) = self.log_type {
            let _ = write!(clause, " AND log_type = {t}");
        }
        if self.errors_only == Some(true) {
            clause.push_str(" AND is_error = 1");
        }

        let mut text = |col: &str, name: &str, value: Option<&String>| {
            if let Some(v) = value.map(|s| s.trim()).filter(|s| !s.is_empty()) {
                let _ = write!(clause, " AND {col} = {{{name}:String}}");
                params.push((name.to_owned(), v.to_owned()));
            }
        };
        text("model", "p_model", self.model.as_ref());
        text("group_code", "p_group", self.group.as_ref());
        text("client_type", "p_client", self.client_type.as_ref());
        text("error_code", "p_error", self.error_code.as_ref());
        text(
            "upstream_request_id",
            "p_ureq",
            self.upstream_request_id.as_ref(),
        );
        // request_id 是 UUID 列：非法值必须拒绝而不是静默全表扫。由 CH 解析绑定参数也会拒，但那是
        // CH 的 400，经 StoreError 映射成了 500 + error 日志；在这里按 UUID 解析，非法就是调用方的 400。
        // 绑定规范写法（小写带连字符），大小写、花括号、无连字符这些等价写法都认。
        if let Some(v) = self
            .request_id
            .as_ref()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            let id = uuid::Uuid::parse_str(v)
                .map_err(|_| AppError::bad_request().with_param("request_id"))?;
            clause.push_str(" AND request_id = {p_reqid:UUID}");
            params.push(("p_reqid".to_owned(), id.to_string()));
        }

        // Keyset 游标：(ts, request_id) < (cursor_ts, cursor_id)，与 ORDER BY ts DESC, request_id DESC 严格对齐。
        let cursor_ts = self
            .cursor_ts
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let cursor_id = self
            .cursor_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match (cursor_ts, cursor_id) {
            (Some(raw_ts), Some(raw_id)) => {
                let ts = ch_cursor_datetime(raw_ts)
                    .ok_or_else(|| AppError::bad_request().with_param("cursor_ts"))?;
                let id = uuid::Uuid::parse_str(raw_id)
                    .map_err(|_| AppError::bad_request().with_param("cursor_id"))?;
                clause.push_str(
                    " AND (ts < {p_cursor_ts:DateTime64(3, 'UTC')} OR \
                     (ts = {p_cursor_ts:DateTime64(3, 'UTC')} AND request_id < {p_cursor_id:UUID}))",
                );
                params.push(("p_cursor_ts".to_owned(), ts));
                params.push(("p_cursor_id".to_owned(), id.to_string()));
            }
            (Some(_), None) | (None, Some(_)) => {
                return Err(AppError::bad_request().with_param("cursor"));
            }
            (None, None) => {}
        }

        Ok(Filters {
            clause,
            outer_time_clause,
            params,
        })
    }

    fn has_cursor(&self) -> bool {
        self.cursor_ts
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
    }
}

fn borrow(params: &[(String, String)]) -> Vec<(&str, &str)> {
    params
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect()
}

/// 从 ClickHouse 日志行解析 UTC 时间戳，用于给 PostgreSQL 分区表 `billing_financial_records` 补 `created_at` 裁剪边界。
fn parse_ch_ts_utc(raw: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&chrono::Utc));
    }
    chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S%.f")
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S"))
        .ok()
        .map(|naive| naive.and_utc())
}

/// 当本页不含退款行（`log_type == 6`，其原扣费单可能落在更早月份）且全部有效 `request_id` 行都能解析出时间戳时，
/// 给出 `[min_ts - 1h, max_ts + 1h]` 的分区裁剪窗口，避免 PG 扫描全部历史月分区。
fn billing_time_window(
    rows: &[Value],
) -> Option<(chrono::DateTime<chrono::Utc>, chrono::DateTime<chrono::Utc>)> {
    let mut min_ts: Option<chrono::DateTime<chrono::Utc>> = None;
    let mut max_ts: Option<chrono::DateTime<chrono::Utc>> = None;
    for row in rows {
        if ch_str(row, "request_id").parse::<uuid::Uuid>().is_err() {
            continue;
        }
        if ch_i64(row, "log_type") == 6 {
            return None;
        }
        let ts = parse_ch_ts_utc(ch_str(row, "ts"))?;
        min_ts = Some(min_ts.map_or(ts, |cur| cur.min(ts)));
        max_ts = Some(max_ts.map_or(ts, |cur| cur.max(ts)));
    }
    let margin = chrono::TimeDelta::hours(1);
    Some((min_ts? - margin, max_ts? + margin))
}

async fn billing_states(
    state: &CoreState,
    rows: &[Value],
) -> Result<HashMap<uuid::Uuid, (i64, i16)>, AppError> {
    let ids: Vec<uuid::Uuid> = rows
        .iter()
        .filter_map(|row| ch_str(row, "request_id").parse().ok())
        .collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let states = if let Some((from_ts, to_ts)) = billing_time_window(rows) {
        sqlx::query_as::<_, (uuid::Uuid, i64, i16)>(
            "SELECT request_id,user_id,status FROM billing_financial_records \
             WHERE request_id=ANY($1) AND created_at >= $2 AND created_at <= $3",
        )
        .bind(&ids)
        .bind(from_ts)
        .bind(to_ts)
        .fetch_all(&state.pg)
        .await
    } else {
        sqlx::query_as::<_, (uuid::Uuid, i64, i16)>(
            "SELECT request_id,user_id,status FROM billing_financial_records WHERE request_id=ANY($1)",
        )
        .bind(&ids)
        .fetch_all(&state.pg)
        .await
    }
    .map_err(okapi_store::StoreError::from)?;
    Ok(states
        .into_iter()
        .map(|(request, user, status)| (request, (user, status)))
        .collect())
}

fn billing_status(row: &Value, states: &HashMap<uuid::Uuid, (i64, i16)>) -> Value {
    ch_str(row, "request_id")
        .parse()
        .ok()
        .and_then(|id| states.get(&id))
        .filter(|(owner, _)| *owner == ch_i64(row, "user_id"))
        .map_or_else(
            || row["billing_status"].clone(),
            |(_, status)| json!(status),
        )
}

/// GET /admin/logs：全站逐笔明细检索。
///
/// 权限沿用 `billing.read`：每一行都带金额与倍率快照，单独立一个 `logs.read`
/// 只会造出"能看日志但不能看钱"的空档位——而这里没有一行是不含钱的
/// （与 §11.6"统计不另立 stats.read"同一判据）。
pub async fn search(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<LogQuery>,
) -> Result<Json<Value>, AppError> {
    super::admin::guard(&state, &headers, permissions::BILLING_READ).await?;
    let ch = ch_or_disabled(&state)?;
    let filters = q.filters()?;

    // 不给 ts/request_id 起 toString 别名：ClickHouse 的 WHERE 会优先解析 SELECT
    // 别名，`toString(ts) AS ts` 会让时间过滤变成 String 与 DateTime 比较而报错；
    // JSONEachRow 本就把 DateTime64/UUID 序列化为字符串，无需手动转。
    // 两阶段延迟物化：内层只扫描 12 列紧凑投影 `proj_ts_keys` 拿到最终 Top-N `(user_id, ts, request_id)`，
    // 外层再按主排序键 `(user_id, ts)` + 日分区裁剪回表取 ~70 个宽列，避免为丢弃行解压 diagnostics / ratio_snapshot。
    let limit = q.limit();
    let offset = if q.has_cursor() { 0 } else { q.offset() };
    let sql = format!(
        "SELECT ts, request_id, upstream_request_id, \
                log_type, user_id, api_key_id, group_code, model, channel_id, channel_key_id, \
                client_type, client_ip, node, \
                prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens, input_unit, input_characters, server_tool_usage, \
                prompt_source, completion_source, upstream_prompt_tokens, upstream_completion_tokens, \
                requested_model, upstream_model, endpoint, upstream_endpoint, \
                cache_write_tokens, cache_read_reported, cache_write_reported, cache_write_5m_tokens, cache_write_1h_tokens, \
                audio_prompt_tokens, image_prompt_tokens, audio_completion_tokens, image_completion_tokens, \
                cache_read_audio_tokens, cache_read_image_tokens, cache_write_audio_tokens, cache_write_image_tokens, \
                audio_prompt_reported, image_prompt_reported, audio_completion_reported, image_completion_reported, \
                cache_read_audio_reported, cache_read_image_reported, cache_write_audio_reported, cache_write_image_reported, reasoning_reported, \
                amount_micro, original_amount_micro, discount_micro, upstream_cost_micro, \
                latency_ms, latency_reported, ttft_ms, ttft_reported, stream, request_type, retry_count, failover_count, sticky_layer, \
                upstream_status, error_code, is_error, ratio_snapshot, diagnostics, upstream_cost_known, billing_status \
         FROM request_log_raw \
         WHERE {} AND (user_id, ts, request_id) IN ( \
             SELECT user_id, ts, request_id \
             FROM request_log_raw \
             WHERE {} \
             ORDER BY ts DESC, request_id DESC LIMIT {} OFFSET {} \
         ) \
         ORDER BY ts DESC, request_id DESC LIMIT {}",
        filters.outer_time_clause, filters.clause, limit, offset, limit,
    );
    let rows = ch.query_with_params(&sql, &borrow(&filters.params)).await?;

    // 名称回填（用户/密钥/渠道）与账务终态（退款状态）互不依赖，并行查 PG 减少一半往返延迟。
    let (names, financial_states) = tokio::join!(
        resolve_names(&state, &rows, &q),
        billing_states(&state, &rows),
    );
    let financial_states = financial_states?;
    let data: Vec<Value> = rows
        .iter()
        .map(|r| format_log_row(r, &names, &financial_states))
        .collect();

    let next_cursor = (data.len() == q.limit() as usize)
        .then(|| data.last())
        .flatten()
        .map(|last| {
            json!({
                "ts": last["ts"],
                "request_id": last["request_id"],
            })
        });

    Ok(Json(json!({
        "scope": names.scope(&q),
        "hours": q.hours(),
        "from": q.from,
        "to": q.to,
        "limit": q.limit(),
        "offset": if q.has_cursor() { 0 } else { q.offset() },
        "next_cursor": next_cursor,
        "data": data,
    })))
}

fn format_log_row(
    r: &Value,
    names: &Names,
    financial_states: &HashMap<uuid::Uuid, (i64, i16)>,
) -> Value {
    let user_id = ch_i64(r, "user_id");
    let api_key_id = ch_i64(r, "api_key_id");
    let key = names.keys.get(&api_key_id);
    let channel_id = ch_i64(r, "channel_id");
    let usage = log_usage(r);
    let mut item = json!({
        "ts": parse_ch_ts_utc(ch_str(r, "ts"))
            .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        "request_id": ch_str(r, "request_id"),
        "upstream_request_id": ch_str(r, "upstream_request_id"),
        "log_type": ch_i64(r, "log_type"),
        "user_id": user_id,
        "username": names.users.get(&user_id).cloned().unwrap_or_default(),
        "api_key_id": api_key_id,
        "key_name": key.map(|(name, _, _)| name.as_str()).unwrap_or_default(),
        "key_prefix": key.map(|(_, prefix, _)| prefix.as_str()).unwrap_or_default(),
        "group": ch_str(r, "group_code"),
        "model": ch_str(r, "model"),
        "requested_model": ch_str(r, "requested_model"),
        "upstream_model": ch_str(r, "upstream_model"),
        "endpoint": ch_str(r, "endpoint"),
        "upstream_endpoint": ch_str(r, "upstream_endpoint"),
        "usage_details_recorded": !r["cache_write_tokens"].is_null(),
        "channel_id": channel_id,
        "channel_name": names.channel_name(channel_id),
        "channel_key_id": ch_i64(r, "channel_key_id"),
        // provider 取 PG 渠道行而非 CH 列：chsink 的 `build_ch_row` 把该列
        // 硬编码为空串，读它只会给排障者一个永远空白的字段。
        "provider": names.provider(channel_id),
        "client_type": ch_str(r, "client_type"),
        "client_ip": ch_str(r, "client_ip"),
        "node": ch_str(r, "node"),
        "usage": usage,
        "amount_micro": ch_i64(r, "amount_micro"),
        "original_amount_micro": ch_i64(r, "original_amount_micro"),
        "discount_micro": ch_i64(r, "discount_micro"),
        // 上游成本（§11.18）：管理面账单解释器展示毛利；门户接口不透出此字段
        "upstream_cost_micro": ch_i64(r, "upstream_cost_micro"),
        "latency_ms": observed_ms(r, "latency_ms", "latency_reported"),
        "ttft_ms": observed_ms(r, "ttft_ms", "ttft_reported"),
        "is_stream": ch_i64(r, "stream") == 1,
        "retry_count": ch_i64(r, "retry_count"),
        "failover_count": ch_i64(r, "failover_count"),
        "sticky_layer": ch_i64(r, "sticky_layer"),
        "upstream_status": ch_i64(r, "upstream_status"),
        "error_code": ch_str(r, "error_code"),
        "is_error": ch_i64(r, "is_error") == 1,
        "ratio_snapshot": ch_str(r, "ratio_snapshot"),
    });
    item["request_type"] = json!(ch_str(r, "request_type"));
    item["status"] = billing_status(r, financial_states);
    item["upstream_cost_known"] = json!(r["upstream_cost_known"].as_u64().map(|v| v == 1));
    item["diagnostics"] =
        serde_json::from_str::<Value>(ch_str(r, "diagnostics")).unwrap_or(Value::Null);
    item
}

fn log_usage(r: &Value) -> Value {
    json!({
        "reported_details": super::usage_observations::from_ch(r),
        "server_tool_usage": serde_json::from_str::<okapi_domain::ServerToolUsage>(ch_str(r, "server_tool_usage")).ok().filter(|tools| tools.validate().is_ok()),
        "prompt_tokens": ch_i64(r, "prompt_tokens"),
        "input_unit": r["input_unit"],
        "input_characters": r["input_characters"],
        "cached_tokens": ch_i64(r, "cached_tokens"),
        "completion_tokens": ch_i64(r, "completion_tokens"),
        "reasoning_tokens": ch_i64(r, "reasoning_tokens"),
        "cache_write_tokens": r["cache_write_tokens"],
        "cache_read_reported": r["cache_read_reported"].as_u64().map(|v| v == 1),
        "cache_write_reported": r["cache_write_reported"].as_u64().map(|v| v == 1),
        "cache_write_5m_tokens": r["cache_write_5m_tokens"],
        "cache_write_1h_tokens": r["cache_write_1h_tokens"],
        "audio_prompt_tokens": r["audio_prompt_tokens"],
        "image_prompt_tokens": r["image_prompt_tokens"],
        "audio_completion_tokens": r["audio_completion_tokens"],
        "image_completion_tokens": r["image_completion_tokens"],
        "cache_read_modalities": if r["cache_read_audio_tokens"].is_null() || r["cache_read_image_tokens"].is_null() { Value::Null } else { json!({"audio_tokens":r["cache_read_audio_tokens"],"image_tokens":r["cache_read_image_tokens"]}) },
        "cache_write_modalities": if r["cache_write_audio_tokens"].is_null() || r["cache_write_image_tokens"].is_null() { Value::Null } else { json!({"audio_tokens":r["cache_write_audio_tokens"],"image_tokens":r["cache_write_image_tokens"]}) },
        "prompt_source": ch_str(r, "prompt_source"),
        "completion_source": ch_str(r, "completion_source"),
        "upstream_usage": if ch_str(r, "prompt_source") == "unknown" && ch_str(r, "completion_source") == "unknown" {
            Value::Null
        } else { json!({"prompt_tokens":r["upstream_prompt_tokens"], "completion_tokens":r["upstream_completion_tokens"]}) },
    })
}

#[derive(Default)]
struct Names {
    users: HashMap<i64, String>,
    /// 仅返回名称、非敏感前缀与属主 ID；不读取 key_hash 或凭证。
    keys: HashMap<i64, (String, String, i64)>,
    channels: HashMap<i64, (String, String)>,
}

impl Names {
    fn scope(&self, q: &LogQuery) -> Value {
        let mut scope = serde_json::Map::new();
        if let Some(id) = q.user_id {
            scope.insert(
                "user".into(),
                json!({ "id": id, "username": self.users.get(&id) }),
            );
        }
        if let Some(id) = q.api_key_id {
            let key = self.keys.get(&id);
            scope.insert(
                "api_key".into(),
                json!({
                    "id": id,
                    "name": key.map(|(name, _, _)| name),
                    "key_prefix": key.map(|(_, prefix, _)| prefix),
                    "user_id": key.map(|(_, _, owner)| owner),
                    "username": key.and_then(|(_, _, owner)| self.users.get(owner)),
                }),
            );
        }
        if let Some(id) = q.channel_id {
            let channel = self.channels.get(&id);
            scope.insert(
                "channel".into(),
                json!({
                    "id": id,
                    "name": channel.map(|(name, _)| name),
                    "provider": channel.map(|(_, provider)| provider),
                }),
            );
        }
        Value::Object(scope)
    }

    fn channel_name(&self, id: i64) -> String {
        self.channels
            .get(&id)
            .map(|(n, _)| n.clone())
            .unwrap_or_default()
    }
    fn provider(&self, id: i64) -> String {
        self.channels
            .get(&id)
            .map(|(_, p)| p.clone())
            .unwrap_or_default()
    }
}

async fn split_cached<V: Clone + Send + Sync + 'static>(
    cache: &moka::future::Cache<i64, V>,
    ids: Vec<i64>,
    out: &mut HashMap<i64, V>,
) -> Vec<i64> {
    let mut misses = Vec::new();
    for id in ids {
        if let Some(hit) = cache.get(&id).await {
            out.insert(id, hit);
        } else {
            misses.push(id);
        }
    }
    misses
}

fn collect_positive_ids(iter: impl Iterator<Item = i64>) -> Vec<i64> {
    let mut ids: Vec<i64> = iter.filter(|id| *id > 0).collect();
    ids.sort_unstable();
    ids.dedup();
    ids
}

/// 有界 PG 批量点查 + 60s 展示名缓存：命中 `console_caches` 直接零 PG 往返，仅回源缺失 ID。
// rustfmt 展开后过了 100 行（原先靠写得紧凑压在上限内）；拆分留到改这里的时候做
#[allow(clippy::too_many_lines)]
async fn resolve_names(state: &CoreState, rows: &[Value], q: &LogQuery) -> Names {
    let key_ids = collect_positive_ids(
        rows.iter()
            .map(|r| ch_i64(r, "api_key_id"))
            .chain(q.api_key_id),
    );
    let channel_ids = collect_positive_ids(
        rows.iter()
            .map(|r| ch_i64(r, "channel_id"))
            .chain(q.channel_id),
    );

    let mut names = Names::default();
    let miss_keys = split_cached(&state.console_caches.api_keys, key_ids, &mut names.keys).await;
    let miss_channels = split_cached(
        &state.console_caches.channels,
        channel_ids,
        &mut names.channels,
    )
    .await;

    let (keys_res, channels_res) = tokio::join!(
        async {
            if miss_keys.is_empty() {
                return Ok(Vec::new());
            }
            sqlx::query!(
                r#"SELECT id, name, key_prefix, user_id FROM api_keys WHERE id = ANY($1)"#,
                &miss_keys
            )
            .fetch_all(&state.pg)
            .await
        },
        async {
            if miss_channels.is_empty() {
                return Ok(Vec::new());
            }
            sqlx::query!(
                r#"SELECT id, name, provider FROM channels WHERE id = ANY($1)"#,
                &miss_channels
            )
            .fetch_all(&state.pg)
            .await
        }
    );
    match keys_res {
        Ok(rows) => {
            for r in rows {
                let entry = (r.name, r.key_prefix, r.user_id);
                state
                    .console_caches
                    .api_keys
                    .insert(r.id, entry.clone())
                    .await;
                names.keys.insert(r.id, entry);
            }
        }
        Err(error) => names_unavailable("api_keys", &error),
    }
    match channels_res {
        Ok(rows) => {
            for r in rows {
                let entry = (r.name, r.provider);
                state
                    .console_caches
                    .channels
                    .insert(r.id, entry.clone())
                    .await;
                names.channels.insert(r.id, entry);
            }
        }
        Err(error) => names_unavailable("channels", &error),
    }

    let user_ids = collect_positive_ids(
        rows.iter()
            .map(|r| ch_i64(r, "user_id"))
            .chain(q.user_id)
            .chain(names.keys.values().map(|(_, _, owner)| *owner)),
    );
    let miss_users = split_cached(&state.console_caches.users, user_ids, &mut names.users).await;
    if !miss_users.is_empty() {
        match sqlx::query!(
            r#"SELECT id, username FROM users WHERE id = ANY($1)"#,
            &miss_users
        )
        .fetch_all(&state.pg)
        .await
        {
            Ok(rows) => {
                for r in rows {
                    state
                        .console_caches
                        .users
                        .insert(r.id, r.username.clone())
                        .await;
                    names.users.insert(r.id, r.username);
                }
            }
            Err(error) => names_unavailable("users", &error),
        }
    }
    names
}

/// 名字只是给日志行配的显示列：PG 一时查不到时日志照样返回，但要留痕——
/// 不然界面上整列空着，分不清是实体已删还是数据库出了问题。
fn names_unavailable(table: &str, error: &sqlx::Error) {
    tracing::warn!(table, %error, "log rows returned without display names: lookup failed");
}

/// GET /admin/logs/stat：日志页统计条（docs/database.md §3.5 末条）。
///
/// 语义定案照设计走：**无过滤条件时 RPM/TPM 取 Redis 秒桶**（秒级新鲜，
/// 且完全不碰 CH）；**带过滤时退化为 CH 最近 60s 窗口**——过滤维度组合无穷，
/// 不可能为每种组合维护 Redis 计数器。窗口累计（消耗/请求/错误）恒走 CH，
/// 因为它要跨小时甚至跨天，本就不是秒桶能表达的。
/// 缓存命中口径 = 命中 token / 输入 token；没有输入的失败请求不计入覆盖。
fn cache_hit(row: &Value, requests: i64, prompt: i64, cached: i64) -> Value {
    super::usage_details::cache_rate(
        cached,
        prompt,
        super::usage_sources::cache_eligible_requests(row, requests, Some(prompt)),
        ch_i64(row, "cache_read_known"),
    )
}

pub async fn stat(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<LogQuery>,
) -> Result<Json<Value>, AppError> {
    super::admin::guard(&state, &headers, permissions::BILLING_READ).await?;
    let ch = ch_or_disabled(&state)?;
    let filters = q.filters()?;
    let params = borrow(&filters.params);

    // 聚合别名一律不与原始列同名（sum(prompt_tokens) AS prompt_tokens 会让
    // 同查询里其它聚合的 prompt_tokens 解析到别名上，报"聚合套聚合"）。
    let provenance_sql = super::usage_sources::raw_sql();
    let observations_sql = super::usage_observations::ch_sql();
    let units_sql = super::input_units::raw_sql();
    let rate_sql = super::output_rate::raw_sql();
    let sql = format!(
        "SELECT {provenance_sql}, {observations_sql}, {units_sql}, {rate_sql}, count() AS requests, sum(is_error) AS errors, \
                sum(prompt_tokens + completion_tokens) AS tokens, \
                sum(cached_tokens) AS cached, sum(prompt_tokens) AS prompt, \
                countIf(ifNull(cache_read_reported, 0) = 1) AS cache_read_known, \
                sumOrNullIf(cache_write_tokens, ifNull(cache_write_reported, 0) = 1 OR cache_write_tokens > 0) AS cache_write_total, \
                countIf(ifNull(cache_write_reported, 0) = 1 OR cache_write_tokens > 0) AS cache_write_samples, \
                sumOrNull(cache_write_5m_tokens) AS cache_write_5m_total, sumOrNull(cache_write_1h_tokens) AS cache_write_1h_total, \
                countIf(isNotNull(cache_write_5m_tokens) AND isNotNull(cache_write_1h_tokens)) AS cache_write_ttl_samples, \
                sum(reasoning_tokens) AS reasoning_total, \
                sumOrNull(audio_prompt_tokens) AS audio_prompt_total, count(audio_prompt_tokens) AS audio_prompt_samples, \
                sumOrNull(image_prompt_tokens) AS image_prompt_total, count(image_prompt_tokens) AS image_prompt_samples, \
                sumOrNull(audio_completion_tokens) AS audio_completion_total, count(audio_completion_tokens) AS audio_completion_samples, \
                sumOrNull(image_completion_tokens) AS image_completion_total, count(image_completion_tokens) AS image_completion_samples, \
                sumOrNull(cache_read_audio_tokens) AS cache_read_audio_total, sumOrNull(cache_read_image_tokens) AS cache_read_image_total, \
                sumOrNull(cache_write_audio_tokens) AS cache_write_audio_total, sumOrNull(cache_write_image_tokens) AS cache_write_image_total, \
                count(cache_read_audio_tokens) AS cache_read_modal_samples, count(cache_write_audio_tokens) AS cache_write_modal_samples, \
                sum(amount_micro) AS amount, sum(discount_micro) AS saved, \
                uniqExact(user_id) AS users \
         FROM request_log_calls WHERE {}",
        filters.clause
    );
    let finance_sql = format!(
        "SELECT count() AS financial_records,countIf(log_type NOT IN (2,5,6)) AS unclassified_records,sum(amount_micro) AS amount,sum(discount_micro) AS saved FROM request_log_raw WHERE {}",
        filters.clause
    );
    // 两条全窗口聚合走统计短缓存：统计条每 15 秒轮询一次，多开几个标签页就是成倍的全窗口扫描。
    // 最近 60 秒的 RPM / TPM 下面单独现查，不进缓存。
    let cached = super::stats_cache::prefer_cached(&headers, q.cached);
    let (rows, financial) = tokio::try_join!(
        super::stats_cache::query(&state, &sql, &params, cached),
        super::stats_cache::query(&state, &finance_sql, &params, cached)
    )?;
    ensure_classified_summary(&financial)?;
    let mut row = rows.first().cloned().unwrap_or(Value::Null);
    if let (Some(object), Some(finance)) = (row.as_object_mut(), financial.first()) {
        for field in ["financial_records", "amount", "saved"] {
            object.insert(field.to_owned(), finance[field].clone());
        }
    }

    let filtered = !filters.params.is_empty()
        || q.user_id.is_some()
        || q.api_key_id.is_some()
        || q.channel_id.is_some()
        || q.log_type.is_some()
        || q.errors_only == Some(true);
    let (rpm, tpm, source) = if filtered {
        let sql = format!(
            "SELECT count() AS rpm, sum(prompt_tokens + completion_tokens) AS tpm \
             FROM request_log_calls WHERE {} AND ts >= now() - INTERVAL 60 SECOND",
            filters.clause
        );
        let recent = ch.query_with_params(&sql, &params).await?;
        let recent = recent.first().cloned().unwrap_or(Value::Null);
        (ch_i64(&recent, "rpm"), ch_i64(&recent, "tpm"), "clickhouse")
    } else {
        let window = state.sched.kpi_window(60).await;
        (
            window.iter().map(|s| s.requests).sum(),
            window.iter().map(|s| s.tokens).sum(),
            "redis",
        )
    };

    let requests = ch_i64(&row, "requests");
    let prompt = ch_i64(&row, "prompt");
    let cached = ch_i64(&row, "cached");
    let mut result = json!({
        "hours": q.hours(),
        "financial_records": ch_i64(&row, "financial_records"),
        "requests": requests,
        "errors": ch_i64(&row, "errors"),
        "error_rate_bp": rate_bp(ch_i64(&row, "errors"), requests),
        "tokens": ch_i64(&row, "tokens"),
        "amount_micro": ch_i64(&row, "amount"),
        "discount_micro": ch_i64(&row, "saved"),
        "users": ch_i64(&row, "users"),
        // 缓存命中口径 = 命中 token / 输入 token。按"请求是否命中"计会高估收益：
        // 一次只命中 5% 前缀的请求和一次全命中的请求，省下的钱差两个数量级。
        "cached_tokens": cached,
        "cache_hit_bp": cache_hit(&row, requests, prompt, cached),
        "cache_read_known_requests": ch_i64(&row, "cache_read_known"),
        "rpm": rpm,
        "tpm": tpm,
        "rate_source": source,
    });
    add_summary_details(&row, &mut result);
    super::usage_observations::enrich(&row, &mut result, requests);
    if let Some(object) = result.as_object_mut() {
        object.extend(super::input_units::metrics(&row, requests));
        object.extend(super::output_rate::metrics(&row, requests));
    }
    Ok(Json(result))
}

fn ensure_classified_summary(financial: &[Value]) -> Result<(), AppError> {
    if financial
        .first()
        .is_some_and(|row| ch_i64(row, "unclassified_records") > 0)
    {
        return Err(
            okapi_store::StoreError::InvalidData("statistics_request_history_incomplete").into(),
        );
    }
    Ok(())
}

fn add_summary_details(row: &Value, result: &mut Value) {
    let requests = ch_i64(row, "requests");
    let prompt = ch_i64(row, "prompt");
    let cached = ch_i64(row, "cached");
    for (name, value) in super::usage_sources::metrics(
        row,
        requests,
        [Some(prompt), Some(ch_i64(row, "source_completion_total"))],
        Some(cached),
        ch_i64(row, "cache_read_known"),
    ) {
        result[name] = value;
    }
    result["records"] = json!(requests);
    for (name, column) in [
        ("cache_write_tokens", "cache_write_total"),
        ("cache_write_5m_tokens", "cache_write_5m_total"),
        ("cache_write_1h_tokens", "cache_write_1h_total"),
        ("reasoning_tokens", "reasoning_total"),
        ("audio_prompt_tokens", "audio_prompt_total"),
        ("image_prompt_tokens", "image_prompt_total"),
        ("audio_completion_tokens", "audio_completion_total"),
        ("image_completion_tokens", "image_completion_total"),
        ("cache_read_audio_tokens", "cache_read_audio_total"),
        ("cache_read_image_tokens", "cache_read_image_total"),
        ("cache_write_audio_tokens", "cache_write_audio_total"),
        ("cache_write_image_tokens", "cache_write_image_total"),
    ] {
        result[name] = if row[column].is_null() {
            Value::Null
        } else {
            json!(ch_i64(row, column))
        };
    }
    for name in [
        "cache_write_samples",
        "cache_write_ttl_samples",
        "audio_prompt_samples",
        "image_prompt_samples",
        "audio_completion_samples",
        "image_completion_samples",
        "cache_read_modal_samples",
        "cache_write_modal_samples",
    ] {
        result[name] = json!(ch_i64(row, name));
    }
}

/// 占比 → 基点（万分之一；整数运算，分母 0 返 0）。
fn rate_bp(part: i64, total: i64) -> i64 {
    super::stats::rate_bp(part, total)
}

#[cfg(test)]
mod request_id_filter_tests {
    use super::*;
    use axum::http::StatusCode;

    fn query(request_id: &str) -> LogQuery {
        LogQuery {
            request_id: Some(request_id.to_owned()),
            ..LogQuery::default()
        }
    }

    /// 非法 request_id 以前被原样交给 ClickHouse，CH 的 400 经 StoreError 映射成 500 + error 日志。
    #[test]
    fn a_malformed_request_id_is_the_callers_400() {
        for bad in [
            "not-a-uuid",
            "12345",
            "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
            &"1".repeat(300),
        ] {
            let error = query(bad)
                .filters()
                .err()
                .expect("a malformed id must be rejected");
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{bad}");
            assert_eq!(error.param.as_deref(), Some("request_id"), "{bad}");
        }
    }

    #[test]
    fn equivalent_uuid_spellings_bind_the_canonical_form() {
        let canonical = "0f8fad5b-d9cb-469f-a165-70867728950e";
        for spelling in [
            canonical,
            " 0F8FAD5B-D9CB-469F-A165-70867728950E ",
            "0f8fad5bd9cb469fa16570867728950e",
            "{0f8fad5b-d9cb-469f-a165-70867728950e}",
        ] {
            let filters = query(spelling).filters().unwrap();
            assert!(
                filters.clause.contains("request_id = {p_reqid:UUID}"),
                "{spelling}"
            );
            let bound = filters
                .params
                .iter()
                .find(|(name, _)| name == "p_reqid")
                .map(|(_, value)| value.as_str());
            assert_eq!(bound, Some(canonical), "{spelling}");
        }
    }

    #[test]
    fn a_blank_request_id_filter_is_ignored() {
        for blank in ["", "   "] {
            let filters = query(blank).filters().unwrap();
            assert!(!filters.clause.contains("p_reqid"));
            assert!(filters.params.iter().all(|(name, _)| name != "p_reqid"));
        }
    }

    #[test]
    fn absolute_range_preserves_subsecond_bounds() {
        let filters = LogQuery {
            from: Some("2026-12-15T10:30:00.100+08:00".to_owned()),
            to: Some("2026-12-15T02:30:00.900Z".to_owned()),
            ..LogQuery::default()
        }
        .filters()
        .unwrap();
        assert!(
            filters
                .params
                .contains(&("p_from".to_owned(), "2026-12-15 02:30:00.100".to_owned()))
        );
        assert!(
            filters
                .params
                .contains(&("p_to".to_owned(), "2026-12-15 02:30:00.900".to_owned()))
        );
    }

    #[test]
    fn log_instants_and_keyset_keep_the_same_utc_millisecond() {
        for raw in [
            "2026-12-15 02:30:00.123",
            "2026-12-15T02:30:00.123Z",
            "2026-12-15T10:30:00.123+08:00",
            "2026-12-14T18:30:00.123-08:00",
        ] {
            let utc = super::parse_ch_ts_utc(raw).unwrap();
            let iso = utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            assert_eq!(iso, "2026-12-15T02:30:00.123Z");
            assert_eq!(
                super::ch_cursor_datetime(&iso).as_deref(),
                Some("2026-12-15 02:30:00.123")
            );
        }
    }

    #[test]
    fn keyset_cursor_builds_strict_tuple_predicate_and_rejects_half_cursor() {
        let valid = LogQuery {
            cursor_ts: Some("2026-08-15 10:00:00.123".to_owned()),
            cursor_id: Some("0f8fad5b-d9cb-469f-a165-70867728950e".to_owned()),
            ..LogQuery::default()
        };
        let filters = valid.filters().unwrap();
        assert!(
            filters
                .clause
                .contains("ts < {p_cursor_ts:DateTime64(3, 'UTC')}")
        );
        assert!(filters.clause.contains("request_id < {p_cursor_id:UUID}"));
        assert_eq!(filters.outer_time_clause, "ts >= now() - INTERVAL 25 HOUR");
        assert!(valid.has_cursor());

        let half = LogQuery {
            cursor_ts: Some("2026-08-15 10:00:00.123".to_owned()),
            ..LogQuery::default()
        };
        assert_eq!(
            half.filters().err().unwrap().param.as_deref(),
            Some("cursor")
        );
    }
}

#[cfg(test)]
mod timing_tests {
    use super::observed_ms;
    use serde_json::json;

    #[test]
    fn missing_legacy_timing_is_not_a_reported_zero() {
        for (row, expected) in [
            (json!({"ms":0,"reported":1}), Some(0)),
            (json!({"ms":"15","reported":"1"}), Some(15)),
            (json!({"ms":100,"reported":0}), None),
            (json!({"ms":-1,"reported":1}), None),
            (json!({"ms":0}), None),
            (json!({"ms":15}), Some(15)),
        ] {
            assert_eq!(observed_ms(&row, "ms", "reported"), expected, "{row}");
        }
    }

    #[test]
    fn billing_time_window_prunes_monthly_partitions_and_falls_back_on_refunds() {
        let id1 = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let id2 = "1f8fad5b-d9cb-469f-a165-70867728950e";
        let rows = vec![
            json!({"request_id": id1, "log_type": 2, "ts": "2026-08-15 10:00:00.123"}),
            json!({"request_id": id2, "log_type": 5, "ts": "2026-08-15 11:30:00"}),
        ];
        let (from, to) = super::billing_time_window(&rows).expect("valid charge rows yield window");
        assert_eq!(
            from.format("%Y-%m-%d %H:%M:%S").to_string(),
            "2026-08-15 09:00:00"
        );
        assert_eq!(
            to.format("%Y-%m-%d %H:%M:%S").to_string(),
            "2026-08-15 12:30:00"
        );

        let refund_rows =
            vec![json!({"request_id": id1, "log_type": 6, "ts": "2026-08-15 10:00:00.123"})];
        assert!(super::billing_time_window(&refund_rows).is_none());

        let bad_ts_rows = vec![json!({"request_id": id1, "log_type": 2, "ts": "invalid"})];
        assert!(super::billing_time_window(&bad_ts_rows).is_none());
    }
}
