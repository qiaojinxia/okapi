//! L2 深度行为指纹归因阶段（ModelTrace / `lmfpd` 3 轮随机整数挑战并发采样与打分）。

use super::wire::invoke_pinned;
use super::{PreparedVerify, build_text_probe_body, elapsed_ms, emit};
use axum::response::sse::Event;
use futures::stream::{FuturesUnordered, StreamExt};
use okapi_engine::model_verify::{
    ChallengeSampleSummary, FingerprintReport, Output, VerifyEvent, evaluate_challenge_text,
    generate_challenges, load_detector, score_outputs,
};
use std::convert::Infallible;
use std::time::Instant;
use tokio::sync::mpsc;

async fn sample_single_challenge(
    p: &PreparedVerify,
    idx: usize,
    prompt: &str,
    expected_count: u64,
) -> (usize, ChallengeSampleSummary, Output) {
    let started = Instant::now();
    let body = build_text_probe_body(p.primary_surface, &p.model, prompt, None);
    let res = invoke_pinned(&p.ctx, p.primary_surface, &body).await;
    let latency_ms = elapsed_ms(started);
    match res {
        Ok(resp) => {
            let (parsed_numbers, minimum_numbers, accepted) =
                evaluate_challenge_text(&resp.text, expected_count);
            let summary = ChallengeSampleSummary {
                index: idx,
                expected_count,
                parsed_numbers,
                minimum_numbers,
                accepted,
                latency_ms,
                response_model: resp.response_model,
                error: None,
            };
            let output = Output {
                text: if accepted { resp.text } else { String::new() },
                expected_count,
            };
            (idx, summary, output)
        }
        Err(err) => {
            let (_, minimum_numbers, _) = evaluate_challenge_text("", expected_count);
            let summary = ChallengeSampleSummary {
                index: idx,
                expected_count,
                parsed_numbers: 0,
                minimum_numbers,
                accepted: false,
                latency_ms,
                response_model: None,
                error: Some(err),
            };
            (
                idx,
                summary,
                Output {
                    text: String::new(),
                    expected_count,
                },
            )
        }
    }
}

pub(super) async fn run_fingerprint_check(
    p: &PreparedVerify,
    tx: &mpsc::Sender<Result<Event, Infallible>>,
) -> Result<FingerprintReport, String> {
    let _ = emit(
        tx,
        &VerifyEvent::Stage {
            stage: "fingerprint".into(),
            status: "loading_bank".into(),
            detail: Some("Loading ModelTrace reference bank".into()),
            completed: Some(0),
            total: Some(3),
        },
    )
    .await;
    let detector = load_detector(false).await?;
    let challenges = generate_challenges()?;

    let _ = emit(
        tx,
        &VerifyEvent::Stage {
            stage: "fingerprint".into(),
            status: "running".into(),
            detail: Some("Running 3 behavioral fingerprint challenges".into()),
            completed: Some(0),
            total: Some(challenges.len()),
        },
    )
    .await;

    let mut tasks = FuturesUnordered::new();
    for (idx, challenge) in challenges.iter().enumerate() {
        tasks.push(sample_single_challenge(
            p,
            idx,
            &challenge.prompt,
            challenge.expected_count,
        ));
    }

    let mut summaries: Vec<Option<ChallengeSampleSummary>> = vec![None; challenges.len()];
    let mut outputs: Vec<Option<Output>> = vec![None; challenges.len()];
    let mut completed = 0usize;

    while let Some((idx, summary, output)) = tasks.next().await {
        completed += 1;
        let _ = emit(
            tx,
            &VerifyEvent::FingerprintSample {
                sample: summary.clone(),
            },
        )
        .await;
        let _ = emit(
            tx,
            &VerifyEvent::Stage {
                stage: "fingerprint".into(),
                status: "running".into(),
                detail: None,
                completed: Some(completed),
                total: Some(challenges.len()),
            },
        )
        .await;
        summaries[idx] = Some(summary);
        outputs[idx] = Some(output);
    }

    let ordered_summaries: Vec<ChallengeSampleSummary> = summaries.into_iter().flatten().collect();
    let ordered_outputs: Vec<Output> = outputs.into_iter().flatten().collect();

    if ordered_summaries.iter().all(|s| !s.accepted) {
        let first_err = ordered_summaries
            .iter()
            .find_map(|s| s.error.clone())
            .unwrap_or_else(|| {
                "All 3 behavioral challenges failed or produced too few numbers.".into()
            });
        return Err(first_err);
    }

    let mut report = score_outputs(
        &detector,
        &p.upstream_model,
        &ordered_outputs,
        ordered_summaries,
    )?;
    if !report.declared_in_bank && p.upstream_model != p.model {
        let alt = score_outputs(
            &detector,
            &p.model,
            &ordered_outputs,
            report.samples.clone(),
        )?;
        if alt.declared_in_bank
            || (report.declared_family.is_none() && alt.declared_family.is_some())
        {
            report = alt;
        }
    }
    Ok(report)
}
