//! okapi-media：同步/异步生图、批量生图与视频任务执行器。
//!
//! 从 `okapi-engine` 拆出，使 `okapi-console` 不再编译或链接 6,400+ 行媒体执行栈与 `async_zip`；
//! `okapi-gateway` 与 `okapi-worker` 按需引入本 crate，`okapi-gateway` 在原路径继续再导出 `images`/`videos`。

pub mod images;
pub mod videos;

#[allow(unused_imports)]
pub(crate) use okapi_engine::{
    account_control, admission, auth, candidates, channel_permit, content_filter, credentials,
    diagnostics, failure, key_gate, key_health, oauth_cred, openai_dialect,
    refresh_pricebook_if_newer, request_policy, rule_inputs, scheduler, state, stream_policy,
    upstream_cost, upstream_failure,
};
