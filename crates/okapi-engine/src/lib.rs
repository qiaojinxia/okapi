//! okapi-engine：三角色（gateway / console / worker）共享的运行时与数据面执行底座。
//!
//! 职责明确拆为三层，均不含任何 HTTP 路由表，使 `okapi-gateway`、`okapi-console`、`okapi-worker`
//! 保持平级兄弟 crate 并行编译：
//! - **共享状态与同步**：`bootstrap`、`sync`、`state`、`bridge`、`auth`、`conversation_archive`、
//!   `diagnostics`、`settlement_retry`、`user_turns`
//! - **渠道凭证与账号治理**：`account_control`、`channel_*`、`credentials`、`key_gate`、`key_health`、
//!   `oauth_cred`
//! - **数据面执行辅助**：`admission`、`candidates`、`dialect`、`execution_plan`、`extensions`、`failure`、
//!   `image_storage`、`ingress`、`openai_dialect`、`policy_pipeline`、`request_policy`、`rule_inputs`、
//!   `scheduler`、`server_tools`、`stream_policy`、`upstream_cost`、`upstream_failure`
//!   （异步图片与视频执行器已拆入独立的 `okapi-media`，不污染 `okapi-console`）。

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
pub mod oauth_cred;

// ---- 数据面准入、调度与协议执行辅助 ----
pub mod admission;
pub mod candidates;
pub mod content_filter;
pub mod dialect;
pub mod execution_plan;
pub mod extensions;
pub mod failure;
pub mod image_storage;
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
    #[allow(clippy::too_many_lines)]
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
                "okapi-media",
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
                "okapi-gateway",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-engine",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-media",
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
                    "okapi-media",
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

    /// 统计单行 Rust 代码中的净花括号变化（忽略普通/原始字符串、字符字面量与 `//` 注释；
    /// 暂不解析 `/* ... */` 块注释，当前仓库无含花括号的块注释）。
    /// 用于精确跳过文件中段内联的 `#[cfg(test)] mod ... { ... }`，避免漏检其后的生产代码。
    #[derive(Default)]
    struct BraceScanner {
        in_str: bool,
        raw_hashes: Option<usize>,
    }

    impl BraceScanner {
        fn scan_line(&mut self, line: &str) -> (usize, usize) {
            let bytes = line.as_bytes();
            let (mut i, mut open, mut close) = (0, 0, 0);
            while i < bytes.len() {
                if let Some(hashes) = self.raw_hashes {
                    if bytes[i] == b'"'
                        && i + hashes < bytes.len()
                        && bytes[i + 1..=i + hashes].iter().all(|&b| b == b'#')
                    {
                        self.raw_hashes = None;
                        i += hashes + 1;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                if self.in_str {
                    if bytes[i] == b'\\' {
                        i += 2;
                    } else {
                        if bytes[i] == b'"' {
                            self.in_str = false;
                        }
                        i += 1;
                    }
                    continue;
                }
                match bytes[i] {
                    b'/' if bytes.get(i + 1) == Some(&b'/') => break,
                    b'"' => {
                        self.in_str = true;
                        i += 1;
                    }
                    b'r' | b'b' => {
                        let r = if bytes[i] == b'b' && bytes.get(i + 1) == Some(&b'r') {
                            i + 1
                        } else if bytes[i] == b'r' {
                            i
                        } else {
                            i += 1;
                            continue;
                        };
                        let mut h = r + 1;
                        while bytes.get(h) == Some(&b'#') {
                            h += 1;
                        }
                        if bytes.get(h) == Some(&b'"') {
                            self.raw_hashes = Some(h - r - 1);
                            i = h + 1;
                        } else {
                            i += 1;
                        }
                    }
                    b'\'' => {
                        // 跳过字符字面量 `'{'` / `'\''`；lifetime `'a` 不吞字符。
                        if bytes.get(i + 1) == Some(&b'\\') {
                            i += 3;
                            while i < bytes.len() && bytes[i] != b'\'' {
                                i += 1;
                            }
                            i += 1;
                        } else if bytes.get(i + 2) == Some(&b'\'') {
                            i += 3;
                        } else {
                            i += 1;
                        }
                    }
                    b'{' => {
                        open += 1;
                        i += 1;
                    }
                    b'}' => {
                        close += 1;
                        i += 1;
                    }
                    _ => i += 1,
                }
            }
            (open, close)
        }
    }

    fn for_each_production_code_line_str(content: &str, mut f: impl FnMut(usize, &str)) {
        let lines: Vec<&str> = content.lines().collect();
        let mut scanner = BraceScanner::default();
        let mut skip_mod: Option<(bool, usize)> = None;
        for (idx, line) in lines.iter().enumerate() {
            if let Some((started, depth)) = skip_mod.as_mut() {
                let (open, close) = scanner.scan_line(line);
                if open > 0 {
                    *started = true;
                }
                *depth = depth.saturating_add(open).saturating_sub(close);
                if *started && *depth == 0 {
                    skip_mod = None;
                }
                continue;
            }
            if !scanner.in_str
                && scanner.raw_hashes.is_none()
                && line.trim() == "#[cfg(test)]"
                && lines.get(idx + 1).is_some_and(|next| {
                    let next = next.trim();
                    (next.starts_with("mod ") || next.starts_with("pub(crate) mod "))
                        && !next.ends_with(';')
                })
            {
                skip_mod = Some((false, 0));
                continue;
            }
            let _ = scanner.scan_line(line);
            let code = line.split("//").next().unwrap_or("");
            f(idx + 1, code);
        }
    }

    fn for_each_production_code_line(path: &std::path::Path, f: impl FnMut(usize, &str)) {
        if is_test_source(path) {
            return;
        }
        let content = std::fs::read_to_string(path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
        for_each_production_code_line_str(&content, f);
    }

    fn has_ident_prefix(code: &str, needle: &str) -> bool {
        let bytes = code.as_bytes();
        code.match_indices(needle).any(|(pos, _)| {
            pos == 0 || !(bytes[pos - 1].is_ascii_alphanumeric() || bytes[pos - 1] == b'_')
        })
    }

    fn constructs_reqwest_client(code: &str, imports_client: bool, imports_builder: bool) -> bool {
        code.contains("reqwest::Client::")
            || code.contains("reqwest::ClientBuilder::")
            || code.contains("reqwest::get(")
            || (imports_client
                && (has_ident_prefix(code, "Client::builder")
                    || has_ident_prefix(code, "Client::new")))
            || (imports_builder && has_ident_prefix(code, "ClientBuilder::"))
    }

    #[test]
    fn production_line_scanner_skips_midfile_test_mods_and_ignores_literals() {
        let sample = concat!(
            "fn before() {}\n",
            "#[cfg(test)]\n",
            "mod tests {\n",
            "    fn f() {\n",
            "        let a = \"}}}}}\";\n",
            "        let b = r#\"}\"#;\n",
            "        let c = '}';\n",
            "        let d = \"\\\"\"; // }}}\n",
            "        let _ = reqwest::Client::new();\n",
            "    }\n",
            "}\n",
            "const S: &str = \"\n",
            "#[cfg(test)]\n",
            "mod not_a_mod {\n",
            "\";\n",
            "fn after() {}\n",
        );
        let mut seen = Vec::new();
        for_each_production_code_line_str(sample, |line_no, code| {
            let trimmed = code.trim();
            if !trimmed.is_empty() {
                seen.push((line_no, trimmed.to_owned()));
            }
        });
        assert!(seen.iter().any(|(_, s)| s == "fn before() {}"));
        assert!(seen.iter().any(|(n, s)| *n == 16 && s == "fn after() {}"));
        assert!(
            !seen.iter().any(|(_, s)| s.contains("reqwest::Client::")),
            "inline test mod leaked into production scan: {seen:?}"
        );
        assert!(constructs_reqwest_client("Client::builder()", true, false));
        assert!(!constructs_reqwest_client("ChClient::new()", true, false));
        assert!(!constructs_reqwest_client("Client::new()", false, false));
        assert!(constructs_reqwest_client("reqwest::get(url)", false, false));
    }

    #[test]
    fn production_sources_reuse_guarded_http_client() {
        // 仅允许出站连接池本体与受审豁免点直接构造 reqwest::Client；
        // 其余对外请求必须复用 `okapi_providers::HttpPool` / `guarded_direct_client` 以保留 SSRF 连接期校验。
        const ALLOWED: &[&str] = &[
            "crates/okapi-providers/src/http.rs",
            "crates/okapi-store/src/ch.rs",
            "crates/okapi-engine/src/bridge.rs",
            // 进程配置的私有 S3 兼容对象存储（可能指向内网/MinIO）。
            "crates/okapi-providers/src/image_store.rs",
            // 自行执行 lookup_host + public_ip（含 FetchPolicy.trusted）+ resolve_to_addrs。
            "crates/okapi-providers/src/image_store/fetch.rs",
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
                    let mut in_reqwest_use = false;
                    let mut imports_client = false;
                    let mut imports_builder = false;
                    for_each_production_code_line(&path, |line_no, code| {
                        let trimmed = code.trim();
                        if trimmed.starts_with("use reqwest::") {
                            in_reqwest_use = true;
                        }
                        if in_reqwest_use {
                            if has_ident_prefix(trimmed, "Client") || trimmed.contains("::*") {
                                imports_client = true;
                            }
                            if has_ident_prefix(trimmed, "ClientBuilder") || trimmed.contains("::*")
                            {
                                imports_builder = true;
                            }
                            if trimmed.contains(';') {
                                in_reqwest_use = false;
                            }
                        }
                        assert!(
                            !constructs_reqwest_client(code, imports_client, imports_builder),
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
        const LEGACY_CAPS: &[(&str, usize)] = &[];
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
