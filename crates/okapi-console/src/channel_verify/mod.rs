//! 渠道模型验真（POST /admin/channels/{id}/verify，SSE 实时推送）：
//!
//! 通过进程内 `DataPlaneBridge` + `ChannelPin` 钉住目标渠道（及可选账号），依次编排三阶段：
//! - `protocol`：L1 协议与能力探针（返回模型家族一致性、Nonce Tool Calling、`thinking.signature`）
//! - `tokenizer`：贝叶斯开集 Tokenizer 指纹（自适应早停 + 基线漂移检查）
//! - `fingerprint`：L2 深度行为指纹归因（ModelTrace 3 轮随机整数挑战）
//! - `wire`：底层 SSE/非流式调用与响应解析

mod fingerprint;
mod protocol;
mod tokenizer;
mod wire;

use crate::admin::{audit, ensure_channel_owner, guard_scoped};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures::stream;
use okapi_api::{codes, permissions};
use okapi_engine::channel_test::ChannelPin;
use okapi_engine::model_verify::{
    BankStatus, DEFAULT_MAX_PROBES, FingerprintReport, ProtocolCheckResult, TokenizerReport,
    VerdictInput, VerifyCheckSelection, VerifyEvent, VerifyReport, bank_status, load_detector,
    synthesize_verdict,
};
use okapi_engine::state::DataPlane;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use okapi_kernel::state::CoreState;
use okapi_store::AuthedKey;
use serde::Deserialize;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::mpsc;
use wire::{CallContext, Surface};

const MIN_TOKENIZER_PROBES: usize = 4;
const MAX_TOKENIZER_PROBES_CAP: usize = 24;

#[derive(Debug, Deserialize)]
pub struct VerifyReq {
    pub model: String,
    #[serde(default)]
    pub key_id: Option<i64>,
    #[serde(default)]
    pub checks: VerifyCheckSelection,
    #[serde(default)]
    pub max_tokenizer_probes: Option<usize>,
}

struct PreparedVerify {
    pub(super) actor: Arc<AuthedKey>,
    pub(super) audit_meta: okapi_store::admin::AuditMeta,
    pub(super) channel_id: i64,
    pub(super) provider: String,
    pub(super) model: String,
    pub(super) upstream_model: String,
    pub(super) key_id: Option<i64>,
    pub(super) mimic_profile_active: bool,
    pub(super) primary_surface: Surface,
    pub(super) upstream_dialect: okapi_providers::registry::Dialect,
    pub(super) checks: VerifyCheckSelection,
    pub(super) max_tokenizer_probes: usize,
    pub(super) ctx: CallContext,
}

/// 查询当前模型验真参考库（Tokenizer 银行 + ModelTrace 行为指纹库）的本地状态。
pub async fn verify_bank_status(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<BankStatus>, AppError> {
    let _ = guard_scoped(&state, &headers, permissions::CHANNEL_READ).await?;
    Ok(Json(bank_status().await))
}

/// 管理员手动强制刷新 ModelTrace / `lmfpd` 行为指纹参考库缓存。
pub async fn refresh_verify_bank(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<BankStatus>, AppError> {
    let (actor, _) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    load_detector(true).await.map_err(|err| {
        tracing::warn!(error = %err, "刷新模型验真参考库失败");
        AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR)
    })?;
    let status = bank_status().await;
    audit(
        &state,
        &actor,
        "channel.verify_bank_refresh",
        "model_verify_bank",
        json!({"built_at": status.built_at, "loaded": status.loaded}),
    )
    .await;
    Ok(Json(status))
}

/// 发起一次实时 SSE 流式渠道模型验真。
pub async fn verify_channel(
    State(state): State<CoreState>,
    State(data_plane): State<DataPlane>,
    headers: HeaderMap,
    Path(channel_id): Path<i64>,
    ExtractJson(req): ExtractJson<VerifyReq>,
) -> Response {
    let prepared = match prepare(&state, data_plane, &headers, channel_id, req).await {
        Ok(p) => p,
        Err(error) => return error.into_response_with(None),
    };
    // 审计由异步流结束时写入完整验真结论，避免 audit_fallback 重复补一条通用记录
    crate::audit_fallback::note_audited();

    let (tx, rx) = mpsc::channel::<Result<Event, Infallible>>(64);
    tokio::spawn(async move {
        run_verification(prepared, tx).await;
    });

    let stream = stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn prepare(
    state: &CoreState,
    data_plane: DataPlane,
    headers: &HeaderMap,
    channel_id: i64,
    req: VerifyReq,
) -> Result<PreparedVerify, AppError> {
    let (actor, scope) = guard_scoped(state, headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(state, channel_id, &actor, scope).await?;

    let model = req.model.trim().to_owned();
    if model.is_empty() {
        return Err(AppError::bad_request().with_param("model"));
    }
    if !req.checks.protocol && !req.checks.tokenizer && !req.checks.fingerprint {
        return Err(AppError::bad_request().with_param("checks"));
    }

    let row: Option<(String, Value, Value, Value, Vec<String>, bool)> = sqlx::query_as(
        r"SELECT c.provider, c.models, c.model_mapping, c.settings,
                 COALESCE(array_agg(pc.pool_code::text) FILTER (WHERE pc.pool_code IS NOT NULL), '{}'),
                 $2::bigint IS NULL OR EXISTS (
                     SELECT 1 FROM channel_keys ck WHERE ck.channel_id = c.id AND ck.id = $2)
          FROM channels c
          LEFT JOIN pool_channels pc ON pc.channel_id = c.id
          WHERE c.id = $1 AND c.deleted_at IS NULL
          GROUP BY c.id",
    )
    .bind(channel_id)
    .bind(req.key_id)
    .fetch_optional(&state.pg)
    .await
    .map_err(okapi_store::StoreError::from)?;

    let Some((provider, models, model_mapping, settings, pools, key_ok)) = row else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    if !key_ok {
        return Err(AppError::bad_request().with_param("key_id"));
    }
    if !models
        .as_array()
        .is_some_and(|list| list.iter().any(|m| m.as_str() == Some(model.as_str())))
    {
        return Err(AppError::bad_request().with_param("model"));
    }
    if pools.is_empty() {
        return Err(AppError::bad_request().with_param("channel_orphan"));
    }

    let _ = data_plane.get()?;
    let upstream_model = okapi_store::model_mapping::resolve(&model_mapping, &model).into_owned();

    let extensions = settings.get("extensions").cloned().unwrap_or(Value::Null);
    let mimic_profile_active = matches!(
        okapi_providers::profiles::client_profile(&extensions),
        Ok(Some(
            okapi_providers::profiles::ClientProfile::ClaudeCode { mode, .. }
        )) if mode != okapi_providers::profiles::ProfileMode::Passthrough
    );

    let upstream_dialect = okapi_engine::dialect::upstream_dialect(&provider, &upstream_model);
    let requires_responses = okapi_providers::registry::lookup(&provider).is_some_and(|d| {
        d.native_responses == okapi_providers::registry::NativeResponses::Required
    });
    let primary_surface = if requires_responses {
        Surface::Responses
    } else if upstream_dialect == okapi_providers::registry::Dialect::Anthropic {
        Surface::Messages
    } else {
        Surface::Chat
    };

    let max_tokenizer_probes = req
        .max_tokenizer_probes
        .unwrap_or(DEFAULT_MAX_PROBES)
        .clamp(MIN_TOKENIZER_PROBES, MAX_TOKENIZER_PROBES_CAP);

    let pin = ChannelPin {
        channel_id,
        key_id: req.key_id,
        pools,
    };
    let ctx = CallContext::new(state.clone(), data_plane, headers.clone(), pin);
    let audit_meta = crate::audit_fallback::current_meta(Some(actor.key_id));

    Ok(PreparedVerify {
        actor,
        audit_meta,
        channel_id,
        provider,
        model,
        upstream_model,
        key_id: req.key_id,
        mimic_profile_active,
        primary_surface,
        upstream_dialect,
        checks: req.checks,
        max_tokenizer_probes,
        ctx,
    })
}

async fn emit(tx: &mpsc::Sender<Result<Event, Infallible>>, event: &VerifyEvent) -> bool {
    let event_name = match event {
        VerifyEvent::Init { .. } => "init",
        VerifyEvent::Stage { .. } => "stage",
        VerifyEvent::ProtocolResult { .. } => "protocol_result",
        VerifyEvent::TokenizerProgress { .. } => "tokenizer_progress",
        VerifyEvent::TokenizerResult { .. } => "tokenizer_result",
        VerifyEvent::FingerprintSample { .. } => "fingerprint_sample",
        VerifyEvent::FingerprintResult { .. } => "fingerprint_result",
        VerifyEvent::Done { .. } => "done",
        VerifyEvent::Error { .. } => "error",
    };
    let Ok(payload) = serde_json::to_string(event) else {
        return false;
    };
    tx.send(Ok(Event::default().event(event_name).data(payload)))
        .await
        .is_ok()
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn build_text_probe_body(
    surface: Surface,
    model: &str,
    prompt: &str,
    max_tokens: Option<u32>,
) -> Value {
    match surface {
        Surface::Chat => {
            let mut v = json!({
                "model": model,
                "stream": true,
                "stream_options": { "include_usage": true },
                "messages": [{ "role": "user", "content": prompt }]
            });
            if let Some(max) = max_tokens {
                v["max_tokens"] = json!(max);
            }
            v
        }
        Surface::Responses => {
            let mut v = json!({
                "model": model,
                "stream": true,
                "store": false,
                "input": [{ "role": "user", "content": prompt }]
            });
            if let Some(max) = max_tokens {
                v["max_output_tokens"] = json!(max.max(16));
            }
            v
        }
        Surface::Messages => json!({
            "model": model,
            "stream": true,
            "max_tokens": max_tokens.unwrap_or(8192),
            "messages": [{ "role": "user", "content": prompt }]
        }),
    }
}

async fn run_verification(p: PreparedVerify, tx: mpsc::Sender<Result<Event, Infallible>>) {
    let total_started = Instant::now();
    let bank = bank_status().await;
    if !emit(
        &tx,
        &VerifyEvent::Init {
            channel_id: p.channel_id,
            provider: p.provider.clone(),
            model: p.model.clone(),
            upstream_model: p.upstream_model.clone(),
            key_id: p.key_id,
            mimic_profile_active: p.mimic_profile_active,
            checks: p.checks,
            bank,
        },
    )
    .await
    {
        return;
    }

    let mut errors: Vec<String> = Vec::new();
    let protocol = maybe_run_protocol(&p, &tx).await;
    let tokenizer = maybe_run_tokenizer(&p, &tx, &mut errors).await;
    let fingerprint = maybe_run_fingerprint(&p, &tx, &mut errors).await;

    let (verdict, warnings) = synthesize_verdict(&VerdictInput {
        protocol: protocol.as_ref(),
        tokenizer: tokenizer.as_ref(),
        fingerprint: fingerprint.as_ref(),
        mimic_profile_active: p.mimic_profile_active,
        errors: &errors,
    });

    let report = VerifyReport {
        channel_id: p.channel_id,
        provider: p.provider.clone(),
        model: p.model.clone(),
        upstream_model: p.upstream_model.clone(),
        key_id: p.key_id,
        mimic_profile_active: p.mimic_profile_active,
        verdict,
        warnings,
        protocol,
        tokenizer,
        fingerprint,
        elapsed_ms: elapsed_ms(total_started),
    };

    let _ = emit(
        &tx,
        &VerifyEvent::Done {
            report: Box::new(report.clone()),
        },
    )
    .await;
    record_verify_audit(&p, &report, tx.is_closed()).await;
}

async fn maybe_run_protocol(
    p: &PreparedVerify,
    tx: &mpsc::Sender<Result<Event, Infallible>>,
) -> Option<ProtocolCheckResult> {
    if !p.checks.protocol || tx.is_closed() {
        return None;
    }
    let _ = emit(
        tx,
        &VerifyEvent::Stage {
            stage: "protocol".into(),
            status: "running".into(),
            detail: None,
            completed: None,
            total: None,
        },
    )
    .await;
    let res = protocol::run_protocol_checks(p).await;
    let _ = emit(
        tx,
        &VerifyEvent::ProtocolResult {
            result: res.clone(),
        },
    )
    .await;
    Some(res)
}

async fn maybe_run_tokenizer(
    p: &PreparedVerify,
    tx: &mpsc::Sender<Result<Event, Infallible>>,
    errors: &mut Vec<String>,
) -> Option<TokenizerReport> {
    if !p.checks.tokenizer || tx.is_closed() {
        return None;
    }
    match tokenizer::run_tokenizer_check(p, tx).await {
        Ok(res) => {
            let _ = emit(
                tx,
                &VerifyEvent::TokenizerResult {
                    result: res.clone(),
                },
            )
            .await;
            Some(res)
        }
        Err(err) => {
            let _ = emit(
                tx,
                &VerifyEvent::Error {
                    stage: "tokenizer".into(),
                    message: err.clone(),
                },
            )
            .await;
            errors.push(format!("tokenizer: {err}"));
            None
        }
    }
}

async fn maybe_run_fingerprint(
    p: &PreparedVerify,
    tx: &mpsc::Sender<Result<Event, Infallible>>,
    errors: &mut Vec<String>,
) -> Option<FingerprintReport> {
    if !p.checks.fingerprint || tx.is_closed() {
        return None;
    }
    match fingerprint::run_fingerprint_check(p, tx).await {
        Ok(res) => {
            let _ = emit(
                tx,
                &VerifyEvent::FingerprintResult {
                    result: res.clone(),
                },
            )
            .await;
            Some(res)
        }
        Err(err) => {
            let _ = emit(
                tx,
                &VerifyEvent::Error {
                    stage: "fingerprint".into(),
                    message: err.clone(),
                },
            )
            .await;
            errors.push(format!("fingerprint: {err}"));
            None
        }
    }
}

async fn record_verify_audit(p: &PreparedVerify, report: &VerifyReport, cancelled: bool) {
    let detail = json!({
        "model": report.model,
        "upstream_model": report.upstream_model,
        "key_id": report.key_id,
        "verdict": report.verdict,
        "cancelled": cancelled,
        "elapsed_ms": report.elapsed_ms,
        "tokenizer_top": report.tokenizer.as_ref().map(|t| &t.verdict.top.id),
        "fingerprint_prediction": report.fingerprint.as_ref().map(|f| &f.prediction),
        "fingerprint_family": report.fingerprint.as_ref().map(|f| &f.family_prediction),
    });
    crate::audit::record_event_with_meta(
        &p.ctx.state,
        &format!("admin:{}", p.actor.actor_user_id()),
        "channel.verify",
        &p.channel_id.to_string(),
        detail,
        &p.audit_meta,
    )
    .await;
}
