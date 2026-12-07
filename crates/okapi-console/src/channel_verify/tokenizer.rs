//! 贝叶斯开集 Tokenizer 指纹探针阶段：基线测量、分批自适应探测、早停与基线漂移复核。

use super::wire::invoke_pinned;
use super::{PreparedVerify, build_text_probe_body, elapsed_ms, emit};
use axum::response::sse::Event;
use okapi_engine::model_verify::{
    TokenizerObservation, TokenizerPosterior, TokenizerReport, TokenizerVerdict, VerifyEvent,
    compute_posterior, compute_verdict, next_probes, probing_done, wrap_probe_text,
};
use std::collections::HashSet;
use std::convert::Infallible;
use std::time::Instant;
use tokio::sync::mpsc;

const TOKENIZER_BATCH_SIZE: usize = 3;

async fn send_tokenizer_probe(
    p: &PreparedVerify,
    probe_id: Option<&str>,
) -> Result<TokenizerObservation, String> {
    let prompt = wrap_probe_text(probe_id)?;
    let body = build_text_probe_body(p.primary_surface, &p.model, &prompt, Some(16));
    let resp = invoke_pinned(&p.ctx, p.primary_surface, &body).await?;
    let tokens = resp.prompt_tokens.ok_or_else(|| {
        "Upstream response did not report prompt_tokens / input_tokens.".to_owned()
    })?;
    Ok(TokenizerObservation {
        probe: probe_id.map(str::to_owned),
        tokens,
        response_model: resp.response_model,
    })
}

fn resolve_tokenizer_verdict(
    p: &PreparedVerify,
    posterior: &TokenizerPosterior,
) -> Result<TokenizerVerdict, String> {
    let mut verdict = compute_verdict(posterior, &p.upstream_model)?;
    if verdict.claim.is_none() && p.upstream_model != p.model {
        verdict = compute_verdict(posterior, &p.model)?;
    }
    Ok(verdict)
}

pub(super) async fn run_tokenizer_check(
    p: &PreparedVerify,
    tx: &mpsc::Sender<Result<Event, Infallible>>,
) -> Result<TokenizerReport, String> {
    let started = Instant::now();
    let max_probes = p.max_tokenizer_probes;
    let _ = emit(
        tx,
        &VerifyEvent::Stage {
            stage: "tokenizer".into(),
            status: "running".into(),
            detail: Some("Measuring baseline prompt tokens".into()),
            completed: Some(0),
            total: Some(max_probes),
        },
    )
    .await;

    let base_start = send_tokenizer_probe(p, None).await?;
    let baseline_tokens = base_start.tokens;
    let mut observations = vec![base_start];
    let mut asked: HashSet<String> = HashSet::new();
    let mut posterior = compute_posterior(&observations)?;
    let mut probes_run = 0usize;

    while probes_run < max_probes && !tx.is_closed() {
        if let Some(ref post) = posterior
            && probing_done(post, max_probes)
        {
            break;
        }
        let batch_size = TOKENIZER_BATCH_SIZE.min(max_probes - probes_run);
        let plan = next_probes(posterior.as_ref(), &asked, batch_size)?;
        if plan.is_empty() {
            break;
        }
        for id in &plan {
            asked.insert(id.clone());
        }
        let futs = plan
            .iter()
            .map(|id| async move { send_tokenizer_probe(p, Some(id.as_str())).await });
        let results = futures::future::join_all(futs).await;
        let mut batch_ok = 0usize;
        let mut last_err = None;
        for res in results {
            match res {
                Ok(obs) => {
                    observations.push(obs);
                    probes_run += 1;
                    batch_ok += 1;
                }
                Err(err) => last_err = Some(err),
            }
        }
        if batch_ok == 0 {
            return Err(last_err.unwrap_or_else(|| "all tokenizer probes failed".into()));
        }
        posterior = compute_posterior(&observations)?;
        if let Some(ref post) = posterior {
            let provisional = resolve_tokenizer_verdict(p, post).ok();
            let _ = emit(
                tx,
                &VerifyEvent::TokenizerProgress {
                    probes_run,
                    max_probes,
                    posterior: post.clone(),
                    verdict: provisional,
                },
            )
            .await;
        }
    }

    let baseline_drift = if tx.is_closed() {
        None
    } else if let Ok(end_obs) = send_tokenizer_probe(p, None).await {
        let drift = (end_obs.tokens - baseline_tokens).abs();
        observations.push(end_obs);
        if let Ok(Some(updated)) = compute_posterior(&observations) {
            posterior = Some(updated);
        }
        Some(drift)
    } else {
        None
    };

    let final_posterior = posterior
        .ok_or_else(|| "Tokenizer probe collected insufficient observations.".to_owned())?;
    let verdict = resolve_tokenizer_verdict(p, &final_posterior)?;

    Ok(TokenizerReport {
        posterior: final_posterior,
        verdict,
        probes_run,
        baseline_tokens,
        baseline_drift,
        observations,
        latency_ms: elapsed_ms(started),
    })
}
