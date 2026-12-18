//! okapi-engine：三角色（gateway / console / worker）共享的运行时与数据面执行底座。
//!
//! 职责明确拆为三层，均不含任何 HTTP 路由表，使 `okapi-gateway`、`okapi-console`、`okapi-worker`
//! 保持平级兄弟 crate 并行编译：
//! - **共享状态与同步**：`bootstrap`、`sync`、`state`、`bridge`、`auth`、`conversation_archive`、
//!   `diagnostics`、`settlement_retry`、`user_turns`
//! - **渠道凭证与账号治理**：`account_control`、`channel_*`、`credentials`、`key_gate`、`key_health`、
//!   `model_verify`、`oauth_cred`
//! - **数据面执行与异步媒体**：`admission`、`candidates`、`dialect`、`execution_plan`、`extensions`、`failure`、
//!   `ingress`、`openai_dialect`、`policy_pipeline`、`request_policy`、`rule_inputs`、`scheduler`、`server_tools`、
//!   `stream_policy`、`upstream_cost`、`upstream_failure`、`images`、`videos`

// ---- 共享状态、装配、桥接与后台同步 ----
pub mod auth;
mod bootstrap;
pub mod bridge;
pub mod conversation_archive;
pub mod diagnostics;
pub mod routing_snapshot;
pub mod settlement_retry;
pub mod state;
mod sync;
pub mod user_turns;

// ---- 渠道凭证、账号控制与验真 ----
pub mod account_control;
pub mod channel_balance;
pub mod channel_permit;
pub mod channel_probe;
pub mod channel_test;
pub mod credentials;
pub mod key_gate;
pub mod key_health;
pub mod model_verify;
pub mod oauth_cred;

// ---- 数据面准入、调度、协议执行与异步媒体 ----
pub mod admission;
pub mod candidates;
pub mod content_filter;
pub mod dialect;
pub mod execution_plan;
pub mod extensions;
pub mod failure;
pub mod images;
pub mod ingress;
pub mod openai_dialect;
pub mod policy_pipeline;
pub mod request_policy;
pub mod rule_inputs;
pub mod scheduler;
pub mod server_tools;
pub mod stream_policy;
pub mod upstream_cost;
pub mod upstream_failure;
pub mod videos;

pub use bootstrap::{
    SETTLE_DRAIN_CAP, build_ch_optional, build_state, build_state_with_clients,
    build_state_with_resources, connect_nats_optional, flow_control_for_pool,
};
pub use conversation_archive::ARCHIVE_DRAIN_CAP;
pub use sync::{
    apply_revision_topics, refresh_pricebook_if_newer, spawn_epoch_poller, spawn_epoch_subscriber,
    spawn_revision_sync, spawn_revision_sync_with_interval, spawn_routing_invalidate_subscriber,
    spawn_ssrf_policy_sync, spawn_state_sync, sync_reporting_timezone, sync_setting_runtime,
    sync_ssrf_policy,
};

#[cfg(test)]
mod tests {
    #[test]
    fn workspace_crate_dependency_boundaries_are_enforced() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("crates dir");
        let rules: &[(&str, &[&str])] = &[
            ("okapi-domain", &[]),
            ("okapi-api", &["okapi-domain"]),
            ("okapi-pricing", &["okapi-domain"]),
            ("okapi-store", &["okapi-domain"]),
            ("okapi-providers", &["okapi-api", "okapi-domain"]),
            (
                "okapi-ledger",
                &["okapi-domain", "okapi-pricing", "okapi-store"],
            ),
            (
                "okapi-kernel",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-ledger",
                    "okapi-pricing",
                    "okapi-store",
                ],
            ),
            (
                "okapi-engine",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-pricing",
                    "okapi-providers",
                    "okapi-store",
                ],
            ),
            (
                "okapi-gateway",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-engine",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-pricing",
                    "okapi-providers",
                    "okapi-store",
                ],
            ),
            (
                "okapi-console",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-engine",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-pricing",
                    "okapi-providers",
                    "okapi-store",
                ],
            ),
            (
                "okapi-worker",
                &[
                    "okapi-domain",
                    "okapi-engine",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-providers",
                    "okapi-store",
                ],
            ),
        ];

        for &(crate_name, allowed) in rules {
            let path = root.join(crate_name).join("Cargo.toml");
            let content = std::fs::read_to_string(&path)
                .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
            let mut in_deps = false;
            for line in content.lines() {
                let trimmed = line.trim();
                if trimmed.starts_with('[') {
                    in_deps = trimmed == "[dependencies]";
                    continue;
                }
                if !in_deps || trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if let Some((key, _)) = trimmed.split_once('=') {
                    let dep = key.trim();
                    if dep.starts_with("okapi-") {
                        assert!(
                            allowed.contains(&dep),
                            "architecture boundary violation: `{crate_name}` must not depend on `{dep}` (allowed: {allowed:?})"
                        );
                    }
                }
            }
        }
    }

    fn visit_rs_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", dir.display()))
        {
            let path = entry.expect("dir entry").path();
            if path.is_dir() {
                visit_rs_files(&path, out);
            } else if path.extension().and_then(|s| s.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    #[test]
    fn sibling_role_sources_never_reference_gateway_or_alias_engine_as_gateway() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("crates dir");
        for role_crate in ["okapi-console", "okapi-worker"] {
            let mut files = Vec::new();
            visit_rs_files(&root.join(role_crate).join("src"), &mut files);
            assert!(
                !files.is_empty(),
                "{role_crate}/src must contain rust sources"
            );
            for path in files {
                let content = std::fs::read_to_string(&path)
                    .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
                for (idx, line) in content.lines().enumerate() {
                    let code = line.split("//").next().unwrap_or("");
                    assert!(
                        !code.contains("okapi_gateway"),
                        "architecture boundary violation: {}:{} references `okapi_gateway` directly",
                        path.display(),
                        idx + 1
                    );
                    assert!(
                        !(code.contains("okapi_engine") && code.contains("as gateway")),
                        "naming boundary violation: {}:{} aliases `okapi_engine` as `gateway`",
                        path.display(),
                        idx + 1
                    );
                }
            }
        }
    }

    fn is_test_source(path: &std::path::Path) -> bool {
        let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
        name == "tests.rs" || name == "test_support.rs" || name.ends_with("_tests.rs")
    }

    fn for_each_production_code_line(
        path: &std::path::Path,
        mut f: impl FnMut(usize, &str),
    ) {
        if is_test_source(path) {
            return;
        }
        let content = std::fs::read_to_string(path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
        let lines: Vec<&str> = content.lines().collect();
        for (idx, line) in lines.iter().enumerate() {
            if line.trim() == "#[cfg(test)]"
                && lines.get(idx + 1).is_some_and(|next| {
                    let next = next.trim();
                    (next.starts_with("mod ") || next.starts_with("pub(crate) mod "))
                        && !next.ends_with(';')
                })
            {
                break;
            }
            let code = line.split("//").next().unwrap_or("");
            f(idx + 1, code);
        }
    }

    #[test]
    fn production_sources_reuse_guarded_http_client() {
        // 仅允许出站连接池本体与两处受信任基础设施客户端直接构造 reqwest::Client；
        // 其余对外请求必须复用 `okapi_providers::HttpPool` / `guarded_direct_client` 以保留 SSRF 连接期校验。
        const ALLOWED: &[&str] = &[
            "crates/okapi-providers/src/http.rs",
            "crates/okapi-store/src/ch.rs",
            "crates/okapi-engine/src/bridge.rs",
        ];
        let workspace = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(std::path::Path::parent)
            .expect("workspace root");
        for group in ["crates", "bins"] {
            for entry in std::fs::read_dir(workspace.join(group)).expect("read workspace group") {
                let src = entry.expect("dir entry").path().join("src");
                if !src.is_dir() {
                    continue;
                }
                let mut files = Vec::new();
                visit_rs_files(&src, &mut files);
                for path in files {
                    let rel = path
                        .strip_prefix(workspace)
                        .expect("under workspace")
                        .to_string_lossy()
                        .replace('\\', "/");
                    if ALLOWED.contains(&rel.as_str()) {
                        continue;
                    }
                    for_each_production_code_line(&path, |line_no, code| {
                        assert!(
                            !code.contains("reqwest::Client::"),
                            "SSRF/DIP guard violation: {rel}:{line_no} constructs `reqwest::Client` directly instead of reusing `okapi_providers::HttpPool`"
                        );
                    });
                }
            }
        }
    }

    #[test]
    fn production_raw_sql_stays_within_store_and_ledger_boundaries() {
        // 仅 `okapi-store` 与 `okapi-ledger` 拥有 SQL 职责；
        // 其余 crate 对裸 SQL 实行增量棘轮上限（只降不升），避免查询继续散落到上层。
        const SQL_OWNER_CRATES: &[&str] = &["okapi-store", "okapi-ledger"];
        const LEGACY_CAPS: &[(&str, usize)] = &[
            ("okapi-console", 88),
            ("okapi-kernel", 4), // ops/probes.rs
        ];
        let crates_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("crates dir");
        for entry in std::fs::read_dir(crates_dir).expect("read crates dir") {
            let pkg_dir = entry.expect("dir entry").path();
            let src = pkg_dir.join("src");
            if !src.is_dir() {
                continue;
            }
            let crate_name = pkg_dir
                .file_name()
                .and_then(|s| s.to_str())
                .expect("crate dir name");
            if SQL_OWNER_CRATES.contains(&crate_name) {
                continue;
            }
            let cap = LEGACY_CAPS
                .iter()
                .find_map(|&(name, limit)| (name == crate_name).then_some(limit))
                .unwrap_or(0);
            let mut files = Vec::new();
            visit_rs_files(&src, &mut files);
            files.sort();
            let mut hits = Vec::new();
            for path in files {
                let rel = path
                    .strip_prefix(crates_dir)
                    .expect("under crates")
                    .to_string_lossy()
                    .replace('\\', "/");
                for_each_production_code_line(&path, |line_no, code| {
                    if code.contains("sqlx::query")
                        || code.contains("sqlx::raw_sql")
                        || code.contains("QueryBuilder::")
                    {
                        hits.push(format!("{rel}:{line_no}"));
                    }
                });
            }
            assert!(
                hits.len() <= cap,
                "SRP/SQL boundary violation: `{crate_name}` has {} raw SQL sites (cap {cap}); move queries into `okapi-store`:\n{}",
                hits.len(),
                hits.join("\n")
            );
        }
    }
}
