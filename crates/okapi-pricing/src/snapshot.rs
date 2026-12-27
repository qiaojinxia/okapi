//! pricing_snapshot：每笔账可解释（DESIGN §3.4），落 billing_records.pricing_snapshot。
//!
//! 倍率与单价序列化为**精确 JSON 数字**（serde_json arbitrary_precision），
//! 全程不经过浮点。

use crate::ratio::RatioFp;
use okapi_domain::Money;
use serde::ser::Error as _;
use serde::{Serialize, Serializer};
use std::str::FromStr;

/// Physical input unit; a character-priced quote is not a Token measurement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InputUnit {
    Tokens,
    Characters,
}

fn ser_decimal<S: Serializer>(literal: &str, serializer: S) -> Result<S::Ok, S::Error> {
    let number = serde_json::Number::from_str(literal).map_err(S::Error::custom)?;
    number.serialize(serializer)
}

// serde 的 serialize_with 契约固定按引用传字段。
#[allow(clippy::trivially_copy_pass_by_ref)]
fn ser_ratio<S: Serializer>(ratio: &RatioFp, serializer: S) -> Result<S::Ok, S::Error> {
    let mut buf = [0u8; 32];
    ser_decimal(
        okapi_domain::money::format_scaled_1e6_buf(ratio.as_scaled(), &mut buf),
        serializer,
    )
}

// serde 的 serialize_with 契约固定传 `&Option<T>`，此处不适用 ref_option 建议。
#[allow(clippy::ref_option)]
fn ser_ratio_opt<S: Serializer>(ratio: &Option<RatioFp>, serializer: S) -> Result<S::Ok, S::Error> {
    match ratio {
        Some(inner) => ser_ratio(inner, serializer),
        None => serializer.serialize_none(),
    }
}

#[allow(clippy::ref_option)]
fn ser_usd_opt<S: Serializer>(money: &Option<Money>, serializer: S) -> Result<S::Ok, S::Error> {
    match money {
        Some(inner) => {
            let mut buf = [0u8; 32];
            ser_decimal(
                okapi_domain::money::format_scaled_1e6_buf(inner.as_micros(), &mut buf),
                serializer,
            )
        }
        None => serializer.serialize_none(),
    }
}

/// 命中并施加的规则（顺序即施加顺序）。
#[derive(Debug, Clone, Serialize)]
pub struct AppliedRule {
    pub code: String,
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(serialize_with = "ser_ratio")]
    pub multiplier: RatioFp,
}

/// 计费快照：审计可回放、账单解释器数据源。
#[derive(Debug, Clone, Serialize)]
pub struct PricingSnapshot {
    pub epoch: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_unit: Option<InputUnit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_characters: Option<u32>,
    /// Effective normalization base for this bill; absent on historical/per-call records.
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_usd_opt"
    )]
    pub base_price_per_1m_usd: Option<Money>,
    /// ratio / per_call / tiered。
    pub mode: &'static str,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_ratio_opt"
    )]
    pub model_ratio: Option<RatioFp>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_ratio_opt"
    )]
    pub completion_ratio: Option<RatioFp>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_ratio_opt"
    )]
    pub cache_ratio: Option<RatioFp>,
    /// 缓存写入倍率（仅本次实际发生缓存写入时出现）。
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_ratio_opt"
    )]
    pub cache_write_ratio: Option<RatioFp>,
    /// 音频输入倍率（仅本次含音频输入时出现）。
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_ratio_opt"
    )]
    pub audio_ratio: Option<RatioFp>,
    /// 音频输出倍率（叠乘在 audio_ratio 之上；仅本次含音频输出时出现）。
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_ratio_opt"
    )]
    pub audio_completion_ratio: Option<RatioFp>,
    /// 图片输入倍率（仅本次含图片输入时出现）。
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_ratio_opt"
    )]
    pub image_ratio: Option<RatioFp>,
    /// Effective independent prices used for cache/modal intersections and image output.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modality_ratios: Option<crate::ModalityRatios>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_modalities: Option<okapi_domain::CacheModalities>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_modalities: Option<okapi_domain::CacheModalities>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_completion_tokens: Option<u32>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_usd_opt"
    )]
    pub per_call_price_usd: Option<Money>,
    /// service_tier 结算档位（None = 未启用/default，DESIGN §3-4.5）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_ratio_opt"
    )]
    pub tier_ratio: Option<RatioFp>,
    pub group: String,
    #[serde(serialize_with = "ser_ratio")]
    pub group_ratio: RatioFp,
    #[serde(serialize_with = "ser_ratio")]
    pub user_multiplier: RatioFp,
    pub rules: Vec<AppliedRule>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub server_tool_fees: Vec<crate::ServerToolFee>,
    /// 媒体单位数。按张收费时作为乘数；Images Token 定价时仅记录成功张数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_units: Option<u32>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "ser_usd_opt"
    )]
    pub final_unit_price_input_per_1m_usd: Option<Money>,
}
