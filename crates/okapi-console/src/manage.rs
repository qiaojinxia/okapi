//! 管理面 CRUD 补全（IMPLEMENTATION §11.6 接口面清单），按领域拆分为五个子模块：
//! - `listing`：只读分页列表与池详情
//! - `settings`：系统设置列表与密钥脱敏 / 写回还原
//! - `channels`：渠道批量动作与复制
//! - `diagnose`：路由链路诊断
//! - `resources`：单资源删除、规则启停与用户管理

mod channels;
mod diagnose;
mod listing;
mod resources;
mod settings;

pub use channels::{BatchChannelReq, DuplicateReq, batch_channels, duplicate_channel};
pub use diagnose::{DiagnoseQuery, diagnose_route};
pub use listing::{
    list_groups, list_keys, list_models, list_permissions, list_plans, list_pools,
    list_redemptions, pool_detail,
};
pub use resources::{
    ManageUserReq, RuleToggleReq, delete_group, delete_model, delete_plan, delete_pool,
    delete_role, disable_redemption_batch, manage_user, toggle_rule,
};
pub use settings::list_settings;
pub(super) use settings::{is_secret_key, redact_secret_fields, restore_redacted};

use axum::http::StatusCode;
use okapi_api::codes;
use okapi_kernel::error::AppError;

fn not_found() -> AppError {
    AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND)
}
