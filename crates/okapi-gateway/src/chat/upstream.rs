//! 上游请求体：按入口 × 渠道方言构造与改写，并经由协议转换注册表与声明式路由分派到上游。
use super::super::execution_plan::{ExecutionPlan, Operation, Requirements};
use super::super::ingress::Ingress;
use super::{
    ProbeInfo, RequestBilling, UnifiedReasoning, bound_default_output_value, lost_tools,
    needs_default_output_bound,
};
use bytes::Bytes;
use okapi_kernel::sched_redis::response_affinity::{ResponseBinding, ResponseWriter};
use okapi_providers::convert::registry::ConvertContext;
use okapi_providers::reasoning;
use okapi_providers::{
    ChatResponse, UpstreamError, ensure_stream_usage_value, rewrite_model_value,
};
use okapi_store::ChannelCandidate;
use std::borrow::Cow;

/// 写时复制请求体：未发生任何改写时直接透传原始 `Bytes`；若调用方移交了已解析的所有权
/// `Cow::Owned(Value)`（如首跳请求），首次改写前仅提取约 80 字节的推理/上限原始提示字段，
/// 然后直接原地修改 `Value`（避免深拷贝 500KB–1MB `messages`/`tools`/`input`），
/// 并在管线末端最多序列化一次，消除中间环节的多次 JSON 编解码与键重排。
struct WorkingBody<'a> {
    raw: Bytes,
    value: Cow<'a, serde_json::Value>,
    effort_hints: Option<serde_json::Value>,
    dirty: bool,
}

/// 抽取 `model_parameters::{plan_effort, apply_effort_plan}` 从原始请求体读取的少量标量/头部键，
/// 避免为保留原值而在原地改写前克隆整棵 `messages` / `tools` / `input` JSON 树。
fn extract_effort_source_hints(source: &serde_json::Value) -> serde_json::Value {
    let Some(obj) = source.as_object() else {
        return serde_json::Value::Null;
    };
    let mut hints = serde_json::Map::new();
    for key in ["max_completion_tokens", "max_tokens"] {
        if let Some(val) = obj.get(key) {
            let scalar = val
                .as_u64()
                .map_or(serde_json::Value::Null, serde_json::Value::from);
            hints.insert(key.into(), scalar);
        }
    }
    if let Some(val) = obj.get("reasoning_effort") {
        let scalar = val.as_str().map_or(serde_json::Value::Null, |s| {
            serde_json::Value::String(s.to_owned())
        });
        hints.insert("reasoning_effort".into(), scalar);
    }
    if let Some(effort) = source.pointer("/reasoning/effort") {
        let scalar = effort.as_str().map_or(serde_json::Value::Null, |s| {
            serde_json::Value::String(s.to_owned())
        });
        hints.insert("reasoning".into(), serde_json::json!({ "effort": scalar }));
    }
    if let Some(effort) = source
        .pointer("/output_config/effort")
        .and_then(serde_json::Value::as_str)
    {
        hints.insert(
            "output_config".into(),
            serde_json::json!({ "effort": effort }),
        );
    }
    if okapi_providers::model_parameters::has_explicit_thinking(source) {
        hints.insert("thinking".into(), serde_json::Value::Bool(true));
    }
    if source
        .get("generationConfig")
        .or_else(|| source.get("generation_config"))
        .and_then(|c| c.get("thinkingConfig").or_else(|| c.get("thinking_config")))
        .is_some_and(serde_json::Value::is_object)
    {
        hints.insert(
            "generationConfig".into(),
            serde_json::json!({ "thinkingConfig": {} }),
        );
    }
    serde_json::Value::Object(hints)
}

impl<'a> WorkingBody<'a> {
    fn new(raw: Bytes, value: Cow<'a, serde_json::Value>) -> Self {
        Self {
            raw,
            value,
            effort_hints: None,
            dirty: false,
        }
    }

    fn as_value(&self) -> &serde_json::Value {
        self.value.as_ref()
    }

    fn effort_source(&self) -> &serde_json::Value {
        self.effort_hints
            .as_ref()
            .unwrap_or_else(|| self.value.as_ref())
    }

    fn as_mut(&mut self) -> &mut serde_json::Value {
        if self.effort_hints.is_none() {
            self.effort_hints = Some(extract_effort_source_hints(self.value.as_ref()));
        }
        self.dirty = true;
        self.value.to_mut()
    }

    fn as_mut_with_effort_source(&mut self) -> (&mut serde_json::Value, &serde_json::Value) {
        if self.effort_hints.is_none() {
            self.effort_hints = Some(extract_effort_source_hints(self.value.as_ref()));
        }
        self.dirty = true;
        let hints = self
            .effort_hints
            .as_ref()
            .expect("effort_hints initialized just above");
        (self.value.to_mut(), hints)
    }

    fn replace(&mut self, value: serde_json::Value) {
        if self.effort_hints.is_none() {
            self.effort_hints = Some(extract_effort_source_hints(self.value.as_ref()));
        }
        self.value = Cow::Owned(value);
        self.dirty = true;
    }

    fn into_bytes(self) -> Result<Bytes, UpstreamError> {
        if self.dirty {
            serde_json::to_vec(self.value.as_ref())
                .map(Bytes::from)
                .map_err(|e| UpstreamError::Build(e.to_string()))
        } else {
            Ok(self.raw)
        }
    }

    fn into_prepared(self, keep_value: bool) -> Result<PreparedBody, UpstreamError> {
        if keep_value {
            Ok(PreparedBody::Value {
                raw: self.raw,
                value: self.value.into_owned(),
                dirty: self.dirty,
            })
        } else {
            self.into_bytes().map(PreparedBody::Bytes)
        }
    }
}

/// 上游请求体中间形态：候选需要出站塑形时暂存已解析的 `Value`，交由 `shape_and_verify_prepared`
/// 原地塑形并只序列化一次；无需塑形时直接持有 `Bytes` 零拷贝透传。
pub(super) enum PreparedBody {
    Bytes(Bytes),
    Value {
        raw: Bytes,
        value: serde_json::Value,
        dirty: bool,
    },
}

impl PreparedBody {
    pub(super) fn into_bytes(self) -> Result<Bytes, UpstreamError> {
        match self {
            Self::Bytes(bytes) => Ok(bytes),
            Self::Value { raw, value, dirty } => {
                if dirty {
                    serde_json::to_vec(&value)
                        .map(Bytes::from)
                        .map_err(|e| UpstreamError::Build(e.to_string()))
                } else {
                    Ok(raw)
                }
            }
        }
    }
}

/// 判断该候选是否需要在发往上游前做 JSON 出站塑形（覆写规则、字段增删、推理清理、续聊校验）。
pub(super) fn needs_outbound_shape(bill: &RequestBilling, cand: &ChannelCandidate) -> bool {
    bill.prefs.directive_present
        || bill.unified_reasoning != UnifiedReasoning::Absent
        || !cand.strip_request_fields.is_empty()
        || !cand.inject_request_fields.is_empty()
        || cand
            .request_overrides
            .as_array()
            .is_some_and(|rules| !rules.is_empty())
        || bill.response_parent.is_some()
}

#[cfg(test)]
pub(super) fn build_upstream_body(
    bill: &RequestBilling,
    info: &ProbeInfo,
    cand: &ChannelCandidate,
    source: &Bytes,
    upstream_model: &str,
    source_value: Option<&serde_json::Value>,
) -> Result<Bytes, UpstreamError> {
    let parsed_source = match source_value {
        Some(v) => Cow::Borrowed(v),
        None => Cow::Owned(
            serde_json::from_slice::<serde_json::Value>(source)
                .map_err(|e| UpstreamError::Build(e.to_string()))?,
        ),
    };
    let (working, _) = build_working_body(bill, info, cand, source, upstream_model, parsed_source)?;
    working.into_bytes()
}

/// 与 [`build_upstream_body`] 语义一致，但接管已解析的 `Value` 所有权，首跳改写免深拷贝。
#[cfg(test)]
pub(super) fn build_upstream_body_owned(
    bill: &RequestBilling,
    info: &ProbeInfo,
    cand: &ChannelCandidate,
    source: &Bytes,
    upstream_model: &str,
    source_value: Option<serde_json::Value>,
) -> Result<Bytes, UpstreamError> {
    let parsed_source = match source_value {
        Some(v) => Cow::Owned(v),
        None => Cow::Owned(
            serde_json::from_slice::<serde_json::Value>(source)
                .map_err(|e| UpstreamError::Build(e.to_string()))?,
        ),
    };
    let (working, _) = build_working_body(bill, info, cand, source, upstream_model, parsed_source)?;
    working.into_bytes()
}

/// 构造上游请求体并返回单次编译好的 [`ExecutionPlan`]；`keep_value = true` 时保留 `Value` 供后续原地塑形。
pub(super) fn build_upstream_body_prepared(
    bill: &RequestBilling,
    info: &ProbeInfo,
    cand: &ChannelCandidate,
    source: &Bytes,
    upstream_model: &str,
    source_value: Option<serde_json::Value>,
    keep_value: bool,
) -> Result<(PreparedBody, ExecutionPlan), UpstreamError> {
    let parsed_source = match source_value {
        Some(v) => Cow::Owned(v),
        None => Cow::Owned(
            serde_json::from_slice::<serde_json::Value>(source)
                .map_err(|e| UpstreamError::Build(e.to_string()))?,
        ),
    };
    let (working, plan) =
        build_working_body(bill, info, cand, source, upstream_model, parsed_source)?;
    let prepared = working.into_prepared(keep_value)?;
    Ok((prepared, plan))
}

/// Responses WebSocket 专用：在单棵 `Value` 上原地完成请求体构造与出站塑形，消除中间多次编解码与整树克隆。
pub(super) fn build_and_shape_ws_value(
    bill: &RequestBilling,
    info: &ProbeInfo,
    cand: &ChannelCandidate,
    source: &Bytes,
    upstream_model: &str,
    original: serde_json::Value,
) -> Result<serde_json::Value, UpstreamError> {
    let (working, plan) = build_working_body(
        bill,
        info,
        cand,
        source,
        upstream_model,
        Cow::Owned(original),
    )?;
    let mut value = working.value.into_owned();
    let _ = shape_value_in_place(bill, cand, &mut value, Some(plan.native_responses()), false)?;
    Ok(value)
}

fn build_working_body<'a>(
    bill: &RequestBilling,
    info: &ProbeInfo,
    cand: &ChannelCandidate,
    source: &Bytes,
    upstream_model: &str,
    parsed_source: Cow<'a, serde_json::Value>,
) -> Result<(WorkingBody<'a>, ExecutionPlan), UpstreamError> {
    let plan = ExecutionPlan::compile(
        bill.ingress,
        cand,
        &bill.model,
        Requirements {
            tools: info.needs_tools,
            vision: info.needs_vision,
            server_tools: bill.server_tools.has_tools(),
        },
    )?;
    let native_responses = plan.native_responses();
    let dialect = plan.dialect;
    record_conversion_loss(bill, info, plan, parsed_source.as_ref());
    let mut working = WorkingBody::new(source.clone(), parsed_source);

    // 声明式路由开启 `pass_through_body` 时原样透传请求体：仅按需应用模型名映射，
    // 跳过默认输出上限、stream_options、completion_cap 与推理强度等网关自动改写。
    if plan.pass_through_body {
        if info.requested_model != upstream_model && bill.ingress != Ingress::Gemini {
            rewrite_model_value(working.as_mut(), &info.requested_model, upstream_model)?;
        }
        return Ok((working, plan));
    }

    // 缺省输出上限写进入口方言的原文，由下面的出向转换器翻译成上游自己的字段：写在转换之后，
    // 跨方言时就落成上游不认的键（Gemini 上游的顶层 max_tokens，Anthropic / chat 上游的
    // max_output_tokens 与 generationConfig），推理模型的 chat 上游还会在 completion_cap
    // 改名之后收到被拒的 max_tokens。`working.effort_source()` 保留客户端原文提示：后面判断
    // "客户端自己写没写上限/推理档"要看它，补上的缺省不能被当成客户端的硬上限。
    if needs_default_output_bound(bill.ingress, bill.default_output_cap, working.as_value()) {
        bound_default_output_value(bill.ingress, bill.default_output_cap, working.as_mut());
    }
    convert_request_in_place(&mut working, bill, info, plan, upstream_model)?;
    if let Some(id) = codex_conversation(bill, plan) {
        if let Some(client_session) = client_codex_session_header(bill) {
            if working
                .as_value()
                .get("prompt_cache_key")
                .and_then(serde_json::Value::as_str)
                .is_none_or(str::is_empty)
            {
                working.as_mut()["prompt_cache_key"] =
                    serde_json::Value::String(client_session.to_owned());
            }
        } else {
            // 网关在 `dispatch_chat` 里会用同一个 `codex_conversation` UUID 填充
            // `session-id` / `thread-id` 头；即便客户端传了非 UUID 的 `prompt_cache_key`
            // （如 `YYYYMMDDTHHMMSS-...`），也统一规范成该 UUID，确保请求体与请求头严格同值，
            // 避免 Codex 后端因两者不一致或非 UUID 格式而重置缓存分桶。
            working.as_mut()["prompt_cache_key"] = serde_json::Value::String(id);
        }
    }
    if bill
        .server_tools
        .needs_restore(working.as_value(), dialect)?
    {
        bill.server_tools.restore_value(working.as_mut(), dialect)?;
    }
    let profile = okapi_providers::model_parameters::profile(
        dialect,
        upstream_model,
        cand.api_base.as_deref(),
    );
    if okapi_providers::model_parameters::needs_completion_cap(
        &profile,
        dialect,
        working.as_value(),
        native_responses,
    ) {
        okapi_providers::model_parameters::completion_cap_value(
            &profile,
            dialect,
            working.as_mut(),
            native_responses,
        )?;
    }
    if bill.ingress != Ingress::ResponsesCompact {
        let effort_plan = okapi_providers::model_parameters::plan_effort(
            &profile,
            dialect,
            working.as_value(),
            working.effort_source(),
            bill.directive,
            native_responses,
        )?;
        match effort_plan {
            okapi_providers::model_parameters::EffortPlan::Fallback => {}
            okapi_providers::model_parameters::EffortPlan::Unchanged => {
                return Ok((working, plan));
            }
            plan_to_apply => {
                let (target, effort_source) = working.as_mut_with_effort_source();
                okapi_providers::model_parameters::apply_effort_plan(
                    plan_to_apply,
                    dialect,
                    target,
                    effort_source,
                    native_responses,
                )?;
                return Ok((working, plan));
            }
        }
    }
    if let Some(directive) = bill.directive {
        apply_fallback_reasoning(&mut working, plan.operation, directive)?;
    }
    Ok((working, plan))
}

/// 转换成 Responses 打到 Codex 订阅的请求（Chat / Claude 客户端）用的会话 id：客户端没有 Codex 的会话
/// id，不给就每轮落到上游不同的缓存桶，订阅额度烧得快（同 Sub2API 的兼容缓存键）。真机 Codex 请求
/// 不经转换，不碰。
fn codex_conversation(bill: &RequestBilling, plan: ExecutionPlan) -> Option<String> {
    (plan.converts(bill.ingress)
        && plan.native_responses()
        && plan.adapter.kind == okapi_providers::registry::AdapterKind::CodexOAuth)
        .then_some(bill.session.as_deref())
        .flatten()
        .map(|session| {
            okapi_providers::oauth::codex::conversation_id(&bill.user_id.to_string(), session)
        })
}

/// 客户端请求里自带的 Codex 会话头（`session-id` / `thread-id` / `session_id` / `conversation_id`）。
fn client_codex_session_header(bill: &RequestBilling) -> Option<&str> {
    bill.client_headers.iter().find_map(|(name, value)| {
        okapi_providers::oauth::codex::SESSION_HEADERS
            .iter()
            .any(|header| name.eq_ignore_ascii_case(header))
            .then_some(value.trim())
            .filter(|v| !v.is_empty())
    })
}

fn record_conversion_loss(
    bill: &RequestBilling,
    info: &ProbeInfo,
    plan: ExecutionPlan,
    source: &serde_json::Value,
) {
    if !plan.converts(bill.ingress) {
        bill.trace.remove("dropped_tools");
        bill.trace.remove("dropped_fields");
        bill.trace.remove("conversion_converter");
        bill.trace.remove("conversion_quality");
        bill.trace.remove("conversion_diagnostics");
        return;
    }
    bill.trace.set(
        "conversion_converter",
        serde_json::json!(plan.converter.name),
    );
    bill.trace.set(
        "conversion_quality",
        serde_json::json!(plan.converter.quality.as_str()),
    );
    let lost = lost_tools(info, bill);
    if lost.is_empty() {
        bill.trace.remove("dropped_tools");
    } else {
        bill.trace
            .set("dropped_tools", serde_json::json!(lost.all()));
    }
    let dropped = okapi_providers::convert::field_loss::dropped_fields(
        plan.converter.from,
        plan.converter.to,
        source,
    );
    if dropped.is_empty() {
        bill.trace.remove("dropped_fields");
    } else {
        bill.trace.set("dropped_fields", serde_json::json!(dropped));
    }
    let diagnostics = plan.converter.diagnostics(source, &lost);
    if diagnostics.is_empty() {
        bill.trace.remove("conversion_diagnostics");
    } else {
        bill.trace
            .set("conversion_diagnostics", serde_json::json!(diagnostics));
    }
}

fn apply_fallback_reasoning(
    working: &mut WorkingBody<'_>,
    operation: Operation,
    directive: okapi_providers::reasoning::ReasoningDirective,
) -> Result<(), UpstreamError> {
    match operation {
        // Compact 不带推理强度
        Operation::ResponsesCompact => Ok(()),
        Operation::Responses => {
            if reasoning::needs_apply_responses(working.as_value())? {
                reasoning::apply_responses_value(working.as_mut(), directive)?;
            }
            Ok(())
        }
        Operation::Messages => {
            if reasoning::needs_apply_anthropic(working.as_value())? {
                reasoning::apply_anthropic_value(working.as_mut(), directive)?;
            }
            Ok(())
        }
        Operation::GenerateContent => {
            if reasoning::needs_apply_gemini(working.as_value())? {
                reasoning::apply_gemini_value(working.as_mut(), directive)?;
            }
            Ok(())
        }
        Operation::ChatCompletions => {
            if reasoning::needs_apply_openai(working.as_value())? {
                reasoning::apply_openai_value(working.as_mut(), directive)?;
            }
            Ok(())
        }
    }
}

/// 请求体转换：同方言原生直通按需原地改 model / 补丁，跨方言统一走注册表步链。
fn convert_request_in_place(
    working: &mut WorkingBody<'_>,
    bill: &RequestBilling,
    info: &ProbeInfo,
    plan: ExecutionPlan,
    upstream_model: &str,
) -> Result<(), UpstreamError> {
    if plan.converter.is_native() {
        return match bill.ingress {
            Ingress::Responses | Ingress::ResponsesCompact => {
                if info.requested_model != upstream_model {
                    rewrite_model_value(working.as_mut(), &info.requested_model, upstream_model)?;
                }
                Ok(())
            }
            Ingress::OpenAi => {
                if info.requested_model != upstream_model {
                    rewrite_model_value(working.as_mut(), &info.requested_model, upstream_model)?;
                }
                if info.stream
                    && working
                        .as_value()
                        .as_object()
                        .and_then(|o| o.get("stream_options"))
                        .and_then(|s| s.get("include_usage"))
                        .and_then(serde_json::Value::as_bool)
                        != Some(true)
                {
                    ensure_stream_usage_value(working.as_mut())?;
                }
                Ok(())
            }
            Ingress::Anthropic => {
                if info.requested_model != upstream_model {
                    rewrite_model_value(working.as_mut(), &info.requested_model, upstream_model)?;
                }
                if needs_anthropic_default_cap(working.as_value())? {
                    with_anthropic_default_cap_value(working.as_mut(), bill.completion_cap)?;
                }
                Ok(())
            }
            Ingress::Gemini => Ok(()),
        };
    }

    let converted = plan.converter.convert_request(
        working.as_value(),
        &ConvertContext {
            upstream_model,
            completion_cap: bill.completion_cap,
            stream: info.stream,
        },
    )?;
    working.replace(converted);
    Ok(())
}

fn needs_anthropic_default_cap(value: &serde_json::Value) -> Result<bool, UpstreamError> {
    let obj = value
        .as_object()
        .ok_or_else(|| UpstreamError::Build("request_body".into()))?;
    Ok(obj.get("max_tokens").is_none_or(serde_json::Value::is_null))
}

/// Native Messages requires the same admitted default cap as converted requests.
fn with_anthropic_default_cap_value(
    value: &mut serde_json::Value,
    cap: u32,
) -> Result<(), UpstreamError> {
    let object = value
        .as_object_mut()
        .ok_or_else(|| UpstreamError::Build("request_body".into()))?;
    if object
        .get("max_tokens")
        .is_none_or(serde_json::Value::is_null)
    {
        object.insert("max_tokens".into(), serde_json::json!(cap));
    }
    Ok(())
}

/// 渠道字段透传控制（new-api rc.23 #6847 对齐）：先剥除配置的顶层字段，再浅合并强制注入的字段。
/// 方言无关（对入口原文生效，转换路径自然继承）；受保护键两边都不动（防误配打断主链与计费边界）。
/// 两项都没配时不解析（缺省零开销）；配了也只解析一次。
pub(super) fn adjust_request_fields_value(
    value: &mut serde_json::Value,
    strip: &[String],
    inject: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    use okapi_providers::request_overrides::{PROTECTED_INJECT_FIELDS, PROTECTED_STRIP_FIELDS};

    let Some(obj) = value.as_object_mut() else {
        return false;
    };
    let mut changed = false;
    for field in strip {
        if !PROTECTED_STRIP_FIELDS.contains(&field.as_str()) && obj.remove(field).is_some() {
            changed = true;
        }
    }
    for (key, val) in inject {
        if !PROTECTED_INJECT_FIELDS.contains(&key.as_str()) {
            let mut sanitized = val.clone();
            if matches!(key.as_str(), "generationConfig" | "generation_config")
                && let Some(nested) = sanitized.as_object_mut()
            {
                nested.remove("candidateCount");
                nested.remove("candidate_count");
            }
            obj.insert(key.clone(), sanitized);
            changed = true;
        }
    }
    changed
}

#[derive(Debug, Clone, Copy)]
enum OutputCapSlot {
    MaxTokens,
    MaxCompletionTokens,
    MaxOutputTokens,
    GeminiCamel,
    GeminiSnake,
}

#[derive(Debug, Clone, Copy)]
struct OutputCapSnapshot {
    slot: OutputCapSlot,
    value: u64,
}

fn extract_output_cap(value: &serde_json::Value) -> Option<OutputCapSnapshot> {
    let obj = value.as_object()?;
    for (key, slot) in [
        ("max_completion_tokens", OutputCapSlot::MaxCompletionTokens),
        ("max_tokens", OutputCapSlot::MaxTokens),
        ("max_output_tokens", OutputCapSlot::MaxOutputTokens),
    ] {
        if let Some(v) = obj.get(key).and_then(serde_json::Value::as_u64) {
            return Some(OutputCapSnapshot { slot, value: v });
        }
    }
    if let Some(v) = obj
        .get("generationConfig")
        .and_then(|g| g.get("maxOutputTokens"))
        .and_then(serde_json::Value::as_u64)
    {
        return Some(OutputCapSnapshot {
            slot: OutputCapSlot::GeminiCamel,
            value: v,
        });
    }
    if let Some(v) = obj
        .get("generation_config")
        .and_then(|g| g.get("max_output_tokens"))
        .and_then(serde_json::Value::as_u64)
    {
        return Some(OutputCapSnapshot {
            slot: OutputCapSlot::GeminiSnake,
            value: v,
        });
    }
    None
}

fn clamp_cap_slot(slot: &mut serde_json::Value, max_allowed: u64, changed: &mut bool) -> bool {
    if slot.is_null() {
        return false;
    }
    match slot.as_u64() {
        Some(v) if v > 0 && v <= max_allowed => true,
        _ => {
            *slot = serde_json::json!(max_allowed);
            *changed = true;
            true
        }
    }
}

/// 准入后防线：渠道级字段增删或 `request_overrides` 只能单调收紧输出上限与候选数，
/// 绝不允许突破预扣上限、删除既有上限或抬升多候选计费倍数（`n`/`candidateCount`/`candidate_count`）。
fn enforce_admitted_output_cap(
    value: &mut serde_json::Value,
    pre_cap: Option<OutputCapSnapshot>,
    admitted_cap: u32,
    admitted_choices: u32,
) -> bool {
    let Some(obj) = value.as_object_mut() else {
        return false;
    };
    let max_allowed = pre_cap
        .map_or(u64::from(admitted_cap), |prev| {
            prev.value.min(u64::from(admitted_cap))
        })
        .max(1);
    let max_choices = u64::from(admitted_choices.max(1));
    let mut changed = false;
    let mut has_cap = false;

    for key in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
        if let Some(entry) = obj.get_mut(key) {
            has_cap |= clamp_cap_slot(entry, max_allowed, &mut changed);
        }
    }
    for (parent, child) in [
        ("generationConfig", "maxOutputTokens"),
        ("generation_config", "max_output_tokens"),
    ] {
        if let Some(entry) = obj
            .get_mut(parent)
            .and_then(serde_json::Value::as_object_mut)
            .and_then(|nested| nested.get_mut(child))
        {
            has_cap |= clamp_cap_slot(entry, max_allowed, &mut changed);
        }
    }
    for key in ["n", "candidateCount", "candidate_count"] {
        if let Some(entry) = obj.get_mut(key) {
            let _ = clamp_cap_slot(entry, max_choices, &mut changed);
        }
    }
    for parent in ["generationConfig", "generation_config"] {
        if let Some(nested) = obj
            .get_mut(parent)
            .and_then(serde_json::Value::as_object_mut)
        {
            for child in ["candidateCount", "candidate_count"] {
                if let Some(entry) = nested.get_mut(child) {
                    let _ = clamp_cap_slot(entry, max_choices, &mut changed);
                }
            }
        }
    }

    if !has_cap && let Some(prev) = pre_cap {
        let restored = serde_json::json!(max_allowed);
        match prev.slot {
            OutputCapSlot::MaxTokens => {
                obj.insert("max_tokens".to_owned(), restored);
            }
            OutputCapSlot::MaxCompletionTokens => {
                obj.insert("max_completion_tokens".to_owned(), restored);
            }
            OutputCapSlot::MaxOutputTokens => {
                obj.insert("max_output_tokens".to_owned(), restored);
            }
            OutputCapSlot::GeminiCamel => {
                if let Some(nested) = obj
                    .entry("generationConfig")
                    .or_insert_with(|| serde_json::json!({}))
                    .as_object_mut()
                {
                    nested.insert("maxOutputTokens".to_owned(), restored);
                }
            }
            OutputCapSlot::GeminiSnake => {
                if let Some(nested) = obj
                    .entry("generation_config")
                    .or_insert_with(|| serde_json::json!({}))
                    .as_object_mut()
                {
                    nested.insert("max_output_tokens".to_owned(), restored);
                }
            }
        }
        changed = true;
    }

    changed
}

#[cfg(test)]
pub(super) fn shape_upstream_body(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    body: Bytes,
) -> Result<Bytes, UpstreamError> {
    shape_and_maybe_verify(bill, cand, body, None, false).map(|(body, _)| body)
}

#[cfg(test)]
fn shape_and_verify_outbound(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    body: Bytes,
) -> Result<
    (
        Bytes,
        okapi_providers::request_overrides::OverrideHeaderPatch,
    ),
    UpstreamError,
> {
    shape_and_maybe_verify(bill, cand, body, None, true)
}

/// 对已准备的请求体执行出站塑形与 `server_tools` 终检：
/// 若持有 `PreparedBody::Value`，原地塑形并最多序列化一次；无改动时零拷贝透传原始 `Bytes`。
pub(super) fn shape_and_verify_prepared(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    body: PreparedBody,
    native_responses: bool,
) -> Result<
    (
        Bytes,
        okapi_providers::request_overrides::OverrideHeaderPatch,
    ),
    UpstreamError,
> {
    match body {
        PreparedBody::Bytes(bytes) => {
            shape_and_maybe_verify(bill, cand, bytes, Some(native_responses), true)
        }
        PreparedBody::Value {
            raw,
            mut value,
            dirty,
        } => {
            let (changed, header_patch) =
                shape_value_in_place(bill, cand, &mut value, Some(native_responses), true)?;
            if dirty || changed {
                let encoded = serde_json::to_vec(&value)
                    .map(Bytes::from)
                    .map_err(|e| UpstreamError::Build(e.to_string()))?;
                Ok((encoded, header_patch))
            } else {
                Ok((raw, header_patch))
            }
        }
    }
}

/// 单次解析完成出站塑形（路由偏好摘除、统一 reasoning 摘除、渠道字段增删、条件改写规则、
/// `previous_response_id` 校验）与 `server_tools` 终检；没有任何塑形/检查需求时零解析、零拷贝直通。
fn shape_and_maybe_verify(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    body: Bytes,
    native_responses: Option<bool>,
    verify_tools: bool,
) -> Result<
    (
        Bytes,
        okapi_providers::request_overrides::OverrideHeaderPatch,
    ),
    UpstreamError,
> {
    use okapi_providers::request_overrides::OverrideHeaderPatch;

    if !needs_outbound_shape(bill, cand) {
        if verify_tools {
            bill.server_tools.verify_outbound_bytes(&body)?;
        }
        return Ok((body, OverrideHeaderPatch::default()));
    }
    let mut value: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(err) if bill.response_parent.is_some() => {
            return Err(UpstreamError::Build(err.to_string()));
        }
        Err(_) => {
            if verify_tools {
                bill.server_tools.verify_outbound(&body)?;
            }
            return Ok((body, OverrideHeaderPatch::default()));
        }
    };
    let (changed, header_patch) =
        shape_value_in_place(bill, cand, &mut value, native_responses, verify_tools)?;
    if !changed {
        return Ok((body, header_patch));
    }
    let encoded = serde_json::to_vec(&value)
        .map(Bytes::from)
        .map_err(|e| UpstreamError::Build(e.to_string()))?;
    Ok((encoded, header_patch))
}

/// 在已解析的 JSON 树上原地执行出站塑形与校验，返回 `(是否改写过 body, header 覆写补丁)`。
fn shape_value_in_place(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    value: &mut serde_json::Value,
    native_responses: Option<bool>,
    verify_tools: bool,
) -> Result<
    (
        bool,
        okapi_providers::request_overrides::OverrideHeaderPatch,
    ),
    UpstreamError,
> {
    use okapi_providers::request_overrides::{
        OverrideContext, OverrideHeaderPatch, apply_rules, parse_rules_runtime,
    };

    let needs_fields =
        !cand.strip_request_fields.is_empty() || !cand.inject_request_fields.is_empty();
    let override_rules = parse_rules_runtime(&cand.request_overrides);
    let needs_shape = bill.prefs.directive_present
        || bill.unified_reasoning != UnifiedReasoning::Absent
        || needs_fields
        || override_rules.is_some()
        || bill.response_parent.is_some();
    if !needs_shape {
        if verify_tools {
            bill.server_tools.verify_outbound_value(value)?;
        }
        return Ok((false, OverrideHeaderPatch::default()));
    }
    let native_responses = if bill.unified_reasoning == UnifiedReasoning::Absent {
        false
    } else if let Some(native) = native_responses {
        native
    } else {
        ExecutionPlan::compile(bill.ingress, cand, &bill.model, Requirements::default())?
            .native_responses()
    };
    let mut changed = false;
    let pre_cap = extract_output_cap(value);
    if bill.prefs.directive_present {
        changed |= super::super::routing_prefs::strip_value(value);
    }
    if bill.unified_reasoning != UnifiedReasoning::Absent {
        changed |= if native_responses {
            reasoning::strip_unified_for_responses_value(value)
        } else {
            reasoning::strip_unified_value(value)
        };
    }
    if needs_fields {
        changed |= adjust_request_fields_value(
            value,
            &cand.strip_request_fields,
            &cand.inject_request_fields,
        );
    }
    let mut header_patch = OverrideHeaderPatch::default();
    if let Some(rules) = override_rules.as_deref() {
        let upstream_model = cand.upstream_model(&bill.model);
        let ctx = OverrideContext {
            model: &bill.model,
            requested_model: &bill.requested_model,
            upstream_model: upstream_model.as_ref(),
            ingress: bill.ingress.as_str(),
            user_agent: bill.user_agent.as_deref(),
            client_headers: &bill.client_headers,
        };
        let outcome = apply_rules(rules, &ctx, value)
            .map_err(|rej| UpstreamError::Build(rej.encode_build_reason()))?;
        changed |= outcome.body_changed;
        header_patch = outcome.headers;
    }
    if needs_fields || override_rules.is_some() {
        changed |= enforce_admitted_output_cap(value, pre_cap, bill.completion_cap, bill.choices);
    }
    if let Some(parent) = &bill.response_parent
        && value
            .get("previous_response_id")
            .and_then(serde_json::Value::as_str)
            != Some(parent.id.as_str())
    {
        return Err(UpstreamError::Build(
            "previous_response_id_changed".to_owned(),
        ));
    }
    if verify_tools {
        bill.server_tools.verify_outbound_value(value)?;
    }
    Ok((changed, header_patch))
}

/// 入口协议 × 渠道协议统一分派：传输走 [`AppState::infer_plan`]（兼容内置适配器与
/// `settings.advanced_routes`），回向响应按 [`ExecutionPlan::converter`] 的注册步链转换为客户端方言。
pub(super) async fn dispatch_chat(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    plan: ExecutionPlan,
    base: &str,
    body: Bytes,
    override_headers: &okapi_providers::request_overrides::OverrideHeaderPatch,
    stream: bool,
) -> Result<ChatResponse, UpstreamError> {
    let native_responses = plan.native_responses();
    let upstream_model = cand.upstream_model(&bill.model).into_owned();
    // 订阅 provider 额外带上客户端身份头（真实 Claude Code / Codex CLI 经网关出去时上游看到它自己）
    let mut outbound = super::super::oauth_cred::outbound_with_client(
        cand,
        &bill.client_headers,
        Some(bill.user_id),
    );
    override_headers.apply_to(&mut outbound.extra_headers);
    // 与请求体的 prompt_cache_key 同值（见 `codex_conversation`）；客户端自己带了会话头就用它的
    if let Some(id) = codex_conversation(bill, plan)
        && !outbound.extra_headers.iter().any(|(name, _)| {
            okapi_providers::oauth::codex::SESSION_HEADERS
                .iter()
                .any(|header| name.eq_ignore_ascii_case(header))
        })
    {
        outbound
            .extra_headers
            .push(("session-id".to_owned(), id.clone()));
        outbound.extra_headers.push(("thread-id".to_owned(), id));
    }

    let endpoint = plan.endpoint_for(cand, stream);
    let call_model = if matches!(
        plan.operation,
        Operation::Responses | Operation::ResponsesCompact
    ) && plan.advanced_route_index.is_none()
    {
        ""
    } else {
        upstream_model.as_str()
    };
    let call_stream = plan.operation != Operation::ResponsesCompact && stream;

    let raw = bill
        .state
        .infer_plan(
            plan,
            super::super::dialect::InferCall {
                cand,
                endpoint: endpoint.as_ref(),
                base,
                model: call_model,
                body,
                stream: call_stream,
                outbound: &outbound,
            },
        )
        .await?;
    let resp = plan
        .converter
        .convert_response(raw, &upstream_model, cand.thinking_to_content)?;
    if matches!(bill.ingress, Ingress::Responses | Ingress::ResponsesCompact) && native_responses {
        bill.trace.finish(None, None);
    }
    Ok(resp)
}

/// chat 形状 → Responses 方言（委托给协议转换注册表，供单测复用）。
#[cfg(test)]
pub(super) fn wrap_responses_egress(
    resp: ChatResponse,
    upstream_model: &str,
) -> Result<ChatResponse, UpstreamError> {
    okapi_providers::convert::registry::wrap_chat_as_responses(resp, upstream_model)
}

pub(super) fn response_writer_for_plan(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    plan: ExecutionPlan,
) -> Option<ResponseWriter> {
    let native = bill.ingress == Ingress::Responses && plan.native_responses();
    native.then(|| ResponseWriter::new(ResponseBinding::from_candidate(cand)))
}

#[cfg(test)]
pub(super) fn response_writer(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
) -> Option<ResponseWriter> {
    ExecutionPlan::compile(bill.ingress, cand, &bill.model, Requirements::default())
        .ok()
        .and_then(|plan| response_writer_for_plan(bill, cand, plan))
}

#[cfg(test)]
mod tests;
