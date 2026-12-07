//! PG 定价行 → PriceBookSource 翻译（装配层；okapi-pricing 不依赖存储）。
//! 非法配置条目：跳过 + 告警（单条脏配置不应导致整表不可用），
//! 但编译失败（重复键等结构性错误）会向上抛出 —— fail-closed。

use okapi_domain::{GroupCode, ModelCode, Money, UserId};
use okapi_pricing::{
    GroupEntry, ModelEntry, OverrideEntry, OverrideSpec, PriceBook, PriceBookSource, PricingMode,
    PricingRule, RatioFp, RuleKind, RuleScope, TierTable, book,
};
use okapi_store::pricing::{ModelPricingRow, PricingSourceRows, RuleRow, UserPricingRow};
use sqlx::PgPool;

pub const BASE_PRICE_SETTING: &str = "pricing_base_per_1m_micro";

pub fn valid_base_price(value: &serde_json::Value) -> Option<i64> {
    value
        .as_i64()
        .filter(|v| (1..=book::MAX_BASE_PRICE_PER_1M_MICRO).contains(v))
}

pub fn parse_base_price(value: Option<serde_json::Value>) -> Result<i64, okapi_store::StoreError> {
    match value {
        None => Ok(book::BASE_PRICE_PER_1M_MICRO),
        Some(value) => valid_base_price(&value).ok_or(okapi_store::StoreError::InvalidData(
            "pricing_base_per_1m_micro",
        )),
    }
}

/// Settings are a draft; gateway startup/reloads must never activate an unpublished base.
pub async fn draft_base_price(pool: &PgPool) -> Result<i64, okapi_store::StoreError> {
    parse_base_price(
        sqlx::query_scalar::<_, serde_json::Value>("SELECT value FROM settings WHERE key = $1")
            .bind(BASE_PRICE_SETTING)
            .fetch_optional(pool)
            .await?,
    )
}

pub async fn published_base_price(
    pool: &PgPool,
    epoch: Option<i64>,
) -> Result<i64, okapi_store::StoreError> {
    let value: Option<Option<serde_json::Value>> = sqlx::query_scalar(
        "SELECT snapshot -> 'base_price_per_1m_micro' FROM pricing_epochs WHERE ($1::bigint IS NULL OR epoch = $1) ORDER BY epoch DESC LIMIT 1"
    ).bind(epoch).fetch_optional(pool).await?;
    parse_base_price(value.flatten())
}

fn fp(scaled: i64) -> Option<RatioFp> {
    RatioFp::from_scaled(scaled)
}

fn row_to_mode(row: &ModelPricingRow) -> Option<PricingMode> {
    match row.pricing_mode.as_str() {
        "ratio" => Some(PricingMode::Ratio {
            model_ratio: fp(row.model_ratio_scaled?)?,
            completion_ratio: fp(row.completion_ratio_scaled)?,
            cache_ratio: fp(row.cache_ratio_scaled)?,
            cache_write_ratio: fp(row.cache_write_ratio_scaled)?,
            audio_ratio: fp(row.audio_ratio_scaled)?,
            audio_completion_ratio: fp(row.audio_completion_ratio_scaled)?,
            image_ratio: fp(row.image_ratio_scaled)?,
            modality_ratios: okapi_pricing::ModalityRatios::parse(&row.modality_ratios).ok()?,
        }),
        "per_call" => Some(PricingMode::PerCall {
            price: Money::from_micros(row.per_call_price_micro?),
        }),
        "tiered" => Some(PricingMode::Tiered {
            completion_ratio: fp(row.completion_ratio_scaled)?,
            cache_ratio: fp(row.cache_ratio_scaled)?,
            cache_write_ratio: fp(row.cache_write_ratio_scaled)?,
            audio_ratio: fp(row.audio_ratio_scaled)?,
            audio_completion_ratio: fp(row.audio_completion_ratio_scaled)?,
            image_ratio: fp(row.image_ratio_scaled)?,
            modality_ratios: okapi_pricing::ModalityRatios::parse(&row.modality_ratios).ok()?,
            tiers: TierTable::parse(row.tier_expr.as_deref()?).ok()?,
        }),
        _ => None,
    }
}

fn row_to_override(row: &UserPricingRow, model: Option<&ModelPricingRow>) -> Option<OverrideSpec> {
    let cache_write = row
        .custom_cache_write_ratio_scaled
        .unwrap_or_else(|| model.map_or(1_000_000, |m| m.cache_write_ratio_scaled));
    match row.override_kind.as_str() {
        "ratio" => Some(OverrideSpec::Ratio(PricingMode::Ratio {
            model_ratio: fp(row.custom_model_ratio_scaled?)?,
            completion_ratio: fp(row.custom_completion_ratio_scaled.unwrap_or(1_000_000))?,
            cache_ratio: fp(row.custom_cache_ratio_scaled.unwrap_or(1_000_000))?,
            cache_write_ratio: fp(cache_write)?,
            // 模态轴不做用户级覆盖：它表达"音频相对文本的倍数"，属模型固有属性
            audio_ratio: fp(model.map_or(1_000_000, |m| m.audio_ratio_scaled))?,
            audio_completion_ratio: fp(
                model.map_or(1_000_000, |m| m.audio_completion_ratio_scaled)
            )?,
            image_ratio: fp(model.map_or(1_000_000, |m| m.image_ratio_scaled))?,
            modality_ratios: match model {
                Some(model) => okapi_pricing::ModalityRatios::parse(&model.modality_ratios).ok()?,
                None => okapi_pricing::ModalityRatios::default(),
            },
        })),
        "absolute" => Some(OverrideSpec::Absolute {
            input_per_1m: Money::from_micros(row.custom_input_per_1m_micro?),
            output_per_1m: Money::from_micros(row.custom_output_per_1m_micro?),
            cache_ratio: fp(row.custom_cache_ratio_scaled.unwrap_or(1_000_000))?,
            cache_write_ratio: fp(cache_write)?,
        }),
        _ => None,
    }
}

fn ratio_from_json(value: Option<&serde_json::Value>) -> Option<RatioFp> {
    let value = value?;
    let literal = match value {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Number(n) => n.to_string(),
        _ => return None,
    };
    literal.parse().ok()
}

fn u64_from_json(value: Option<&serde_json::Value>) -> Option<u64> {
    value?.as_u64()
}

fn u16_from_json(value: Option<&serde_json::Value>) -> Option<u16> {
    value?.as_u64().and_then(|v| u16::try_from(v).ok())
}

fn scope_from_json(value: &serde_json::Value) -> RuleScope {
    let list = |key: &str| -> Option<Vec<String>> {
        value.get(key)?.as_array().map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
    };
    RuleScope {
        groups: list("groups").map(|v| v.into_iter().map(GroupCode::from).collect()),
        models: list("models").map(|v| v.into_iter().map(ModelCode::from).collect()),
        users: value.get("users").and_then(|u| u.as_array()).map(|items| {
            items
                .iter()
                .filter_map(serde_json::Value::as_i64)
                .map(UserId::new)
                .collect()
        }),
    }
}

fn row_to_rule(row: &RuleRow) -> Option<PricingRule> {
    let multiplier = ratio_from_json(row.params.get("multiplier"))?;
    let kind = match row.rule_type.as_str() {
        "volume" => {
            // 双阈值轴（AND；0 = 该轴不设）。两轴全空 = 无条件规则冒充 volume，
            // 属配置错误 → 按脏行跳过（console 写入口会拦，这里防直写库）
            let min_monthly_tokens =
                u64_from_json(row.params.get("min_monthly_tokens")).unwrap_or(0);
            let min_monthly_spend_micro =
                u64_from_json(row.params.get("min_monthly_spend_micro")).unwrap_or(0);
            if min_monthly_tokens == 0 && min_monthly_spend_micro == 0 {
                return None;
            }
            RuleKind::Volume {
                min_monthly_tokens,
                min_monthly_spend_micro,
            }
        }
        "time_based" => RuleKind::TimeBased {
            start_minute: u16_from_json(row.params.get("start_minute"))?,
            end_minute: u16_from_json(row.params.get("end_minute"))?,
            weekdays: weekdays_from_json(row.params.get("weekdays"))?,
        },
        "discount" => RuleKind::Discount,
        "surge" => RuleKind::Surge,
        _ => return None,
    };
    // 未知 stacking_mode 按脏行跳过（fail-closed）：静默当 stackable 会让本应
    // 排他的活动错误叠加，造成超额折扣——老 ok-api 同一决策
    let stacking = match row.params.get("stacking_mode").and_then(|v| v.as_str()) {
        None => okapi_pricing::Stacking::Stackable,
        Some(raw) => okapi_pricing::Stacking::parse(raw)?,
    };
    Some(PricingRule {
        code: row.rule_code.clone(),
        kind,
        multiplier,
        scope: scope_from_json(&row.scope),
        priority: row.priority,
        stacking,
        valid_from: row.valid_from.map(|t| t.timestamp()),
        valid_to: row.valid_to.map(|t| t.timestamp()),
    })
}

/// params.weekdays（0–6 数组）→ 掩码；缺省 = 每天；非法值/空数组 = 脏行（None）。
fn weekdays_from_json(value: Option<&serde_json::Value>) -> Option<okapi_pricing::WeekdayMask> {
    let Some(value) = value else {
        return Some(okapi_pricing::WeekdayMask::ALL);
    };
    let days: Vec<u8> = value
        .as_array()?
        .iter()
        .map(|v| v.as_u64().and_then(|d| u8::try_from(d).ok()))
        .collect::<Option<Vec<u8>>>()?;
    okapi_pricing::WeekdayMask::from_days(&days)
}

fn parse_tier_ratios(value: Option<&serde_json::Value>) -> Option<Vec<(String, RatioFp)>> {
    let Some(value) = value else {
        return Some(Vec::new());
    };
    value
        .as_object()?
        .iter()
        .map(|(key, value)| {
            let literal = match value {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Number(n) => n.to_string(),
                _ => return None,
            };
            Some((key.clone(), literal.parse::<RatioFp>().ok()?))
        })
        .collect()
}

/// 行集 → 编译源（脏条目跳过并告警）。
#[must_use]
pub fn build_source(rows: &PricingSourceRows) -> PriceBookSource {
    let mut models = Vec::with_capacity(rows.models.len());
    for row in &rows.models {
        if let Some(pricing) = row_to_mode(row) {
            let Some(tier_ratios) = parse_tier_ratios(row.tier_ratios.as_ref()) else {
                tracing::error!(model = %row.model_name, "invalid tier ratios; model disabled in pricebook");
                continue;
            };
            models.push(ModelEntry {
                model: ModelCode::from(row.model_name.as_str()),
                pricing,
                tier_ratios,
            });
        } else {
            tracing::warn!(model = %row.model_name, "跳过非法模型定价行");
        }
    }

    let groups = rows
        .groups
        .iter()
        .filter_map(|row| {
            let ratio = fp(row.ratio_scaled)?;
            Some(GroupEntry {
                group: GroupCode::from(row.group_code.as_str()),
                ratio,
            })
        })
        .collect();

    let model_rows: std::collections::HashMap<_, _> = rows
        .models
        .iter()
        .map(|row| (row.model_name.as_str(), row))
        .collect();
    let mut overrides = Vec::new();
    for row in &rows.overrides {
        let model = model_rows.get(row.model_name.as_str()).copied();
        if let Some(spec) = row_to_override(row, model) {
            overrides.push(OverrideEntry {
                user: UserId::new(row.user_id),
                model: ModelCode::from(row.model_name.as_str()),
                spec,
            });
        } else {
            tracing::warn!(user = row.user_id, model = %row.model_name, "跳过非法用户定价行");
        }
    }

    let mut rules = Vec::new();
    for row in &rows.rules {
        if let Some(rule) = row_to_rule(row) {
            rules.push(rule);
        } else {
            tracing::warn!(rule = %row.rule_code, "跳过非法定价规则");
        }
    }

    PriceBookSource {
        epoch: rows.epoch,
        models,
        groups,
        overrides,
        rules,
    }
}

pub fn publication_base_price(
    publication: &okapi_store::pricing::PublishedPricing,
) -> Result<i64, okapi_store::StoreError> {
    parse_base_price(publication.base_price_per_1m_micro.clone())
}

/// Draft preview, publication and gateway reload use the same validated fee profiles.
pub fn compile_rows(
    rows: &PricingSourceRows,
    base: i64,
) -> Result<PriceBook, okapi_pricing::CompileError> {
    let book = book::compile_with_base(build_source(rows), base)?;
    let entries = rows
        .models
        .iter()
        .filter_map(|row| {
            row.server_tool_prices.as_ref().map(|value| {
                okapi_pricing::ServerToolPrices::parse(value)
                    .map(|prices| prices.map(|p| (ModelCode::from(row.model_name.as_str()), p)))
                    .map_err(
                        |reason| okapi_pricing::CompileError::InvalidServerToolPrices {
                            model: row.model_name.clone(),
                            reason,
                        },
                    )
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    book.with_server_tool_prices(entries.into_iter().flatten())
}

/// 装载已发布快照时最多容忍丢掉的条目数；再多说明快照整体有问题，照旧报错。
const MAX_DROPPED_ENTRIES: usize = 64;

/// 定位 `error` 点名的那一条脏条目并从行集里摘掉，返回摘了什么；点不到具体条目（重复键、
/// 基准价非法这类结构性错误）返回 None。
fn drop_offender(
    rows: &mut PricingSourceRows,
    error: &okapi_pricing::CompileError,
) -> Option<String> {
    use okapi_pricing::CompileError as E;
    match error {
        E::NegativePerCallPrice(model) | E::InvalidTierTable { model, .. } => {
            let before = rows.models.len();
            rows.models.retain(|row| row.model_name != *model);
            (rows.models.len() < before).then(|| format!("model {model}: {error}"))
        }
        E::InvalidServerToolPrices { model, .. } => {
            let row = rows
                .models
                .iter_mut()
                .find(|row| row.model_name == *model && row.server_tool_prices.is_some())?;
            row.server_tool_prices = None;
            Some(format!("server tool prices of {model}: {error}"))
        }
        E::InvalidAbsoluteOverride { user, model, .. } => {
            let before = rows.overrides.len();
            rows.overrides
                .retain(|row| !(row.user_id == *user && row.model_name == *model));
            (rows.overrides.len() < before)
                .then(|| format!("override of user {user} on {model}: {error}"))
        }
        _ => None,
    }
}

/// 容错编译：碰到能定位到单条的脏条目就摘掉重编，返回价簿和被摘掉的条目说明。
///
/// 发布时 `compile_rows` 已经把关（脏值进不了快照），所以装载时再编失败只可能是绕过控制面直写了
/// 快照，或这个版本的校验比发布时更严。严格报错的话网关起不来、热更永远卡在旧价簿上——
/// 一条脏条目拖垮全站。摘掉之后，相关模型的请求查不到价会被拒（fail-closed），不会免费放行。
/// 发布和草稿预览仍走严格的 `compile_rows`：那里要让管理员看到错误并修好。
pub fn compile_tolerant(
    mut rows: PricingSourceRows,
    base: i64,
) -> Result<(PriceBook, Vec<String>), okapi_pricing::CompileError> {
    let mut dropped = Vec::new();
    loop {
        match compile_rows(&rows, base) {
            Ok(book) => return Ok((book, dropped)),
            Err(error) if dropped.len() < MAX_DROPPED_ENTRIES => {
                match drop_offender(&mut rows, &error) {
                    Some(entry) => dropped.push(entry),
                    None => return Err(error),
                }
            }
            Err(error) => return Err(error),
        }
    }
}

/// Only a published snapshot can activate prices, even after restart/cache clear.
pub async fn load_pricebook(pool: &PgPool) -> anyhow::Result<PriceBook> {
    let mut conn = pool.acquire().await?;
    let publication = okapi_store::pricing::published_pricing(&mut conn).await?;
    let base = publication_base_price(&publication)?;
    let (compiled, dropped) = compile_tolerant(publication.source, base)
        .map_err(|e| anyhow::anyhow!("pricebook compile: {e}"))?;
    for entry in &dropped {
        tracing::error!(%entry, "已发布价簿里有无法编译的条目，已跳过（相关模型 / 覆盖的请求会被拒）");
    }
    Ok(compiled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_only_prices_remain_available_without_a_base_model_price() {
        for kind in ["ratio", "absolute"] {
            let rows = PricingSourceRows {
                epoch: 1,
                models: vec![],
                rules: vec![],
                groups: vec![okapi_store::pricing::GroupRow {
                    group_code: "default".into(),
                    ratio_scaled: 1_000_000,
                }],
                overrides: vec![UserPricingRow {
                    user_id: 1,
                    model_name: "m".into(),
                    override_kind: kind.into(),
                    custom_model_ratio_scaled: Some(5_000_000),
                    custom_completion_ratio_scaled: Some(4_000_000),
                    custom_cache_ratio_scaled: Some(250_000),
                    custom_cache_write_ratio_scaled: None,
                    custom_input_per_1m_micro: Some(10_000_000),
                    custom_output_per_1m_micro: Some(40_000_000),
                }],
            };
            let book = book::compile(build_source(&rows)).unwrap();
            let quote = okapi_pricing::calculate(
                &book,
                &okapi_pricing::CalcContext {
                    user: UserId::new(1),
                    model: "m".into(),
                    group: "default".into(),
                    user_multiplier: RatioFp::ONE,
                    monthly_tokens: 0,
                    monthly_spend_micro: 0,
                    local_minute_of_day: 0,
                    now_unix: 0,
                    utc_offset_seconds: 0,
                    surge_active: false,
                    service_tier: None,
                },
                okapi_domain::TokenUsage {
                    prompt_tokens: 1,
                    completion_tokens: 1,
                    ..okapi_domain::TokenUsage::default()
                },
            )
            .unwrap();
            assert_eq!(quote.amount.as_micros(), 50);
        }
    }
    fn ratio_row(model: &str) -> okapi_store::pricing::ModelPricingRow {
        okapi_store::pricing::ModelPricingRow {
            model_name: model.into(),
            pricing_mode: "ratio".into(),
            model_ratio_scaled: Some(1_000_000),
            completion_ratio_scaled: 1_000_000,
            cache_ratio_scaled: 1_000_000,
            cache_write_ratio_scaled: 1_000_000,
            audio_ratio_scaled: 1_000_000,
            audio_completion_ratio_scaled: 1_000_000,
            image_ratio_scaled: 1_000_000,
            modality_ratios: serde_json::json!({}),
            server_tool_prices: None,
            per_call_price_micro: None,
            tier_expr: None,
            tier_ratios: None,
        }
    }

    #[test]
    fn a_dirty_published_entry_is_dropped_instead_of_blocking_the_whole_book() {
        let bad_call = okapi_store::pricing::ModelPricingRow {
            pricing_mode: "per_call".into(),
            model_ratio_scaled: None,
            per_call_price_micro: Some(-5),
            ..ratio_row("bad-call")
        };
        let bad_tier = okapi_store::pricing::ModelPricingRow {
            pricing_mode: "tiered".into(),
            model_ratio_scaled: None,
            tier_expr: Some("1000:2,2000:4".into()),
            ..ratio_row("bad-tier")
        };
        let bad_tools = okapi_store::pricing::ModelPricingRow {
            server_tool_prices: Some(serde_json::json!({"web_search": "not-a-price-table"})),
            ..ratio_row("bad-tools")
        };
        let rows = PricingSourceRows {
            epoch: 3,
            models: vec![ratio_row("ok-model"), bad_call, bad_tier, bad_tools],
            rules: vec![],
            groups: vec![okapi_store::pricing::GroupRow {
                group_code: "default".into(),
                ratio_scaled: 1_000_000,
            }],
            overrides: vec![UserPricingRow {
                user_id: 9,
                model_name: "ok-model".into(),
                override_kind: "absolute".into(),
                custom_model_ratio_scaled: None,
                custom_completion_ratio_scaled: None,
                custom_cache_ratio_scaled: None,
                custom_cache_write_ratio_scaled: None,
                custom_input_per_1m_micro: Some(0),
                custom_output_per_1m_micro: Some(10),
            }],
        };
        // 严格路径（发布 / 预览）照旧报错，让管理员看见
        assert!(compile_rows(&rows, book::BASE_PRICE_PER_1M_MICRO).is_err());
        let (book, dropped) = compile_tolerant(rows, book::BASE_PRICE_PER_1M_MICRO).unwrap();
        assert!(book.has_model(&ModelCode::from("ok-model")));
        for gone in ["bad-call", "bad-tier"] {
            assert!(!book.has_model(&ModelCode::from(gone)), "{gone}");
        }
        assert!(
            book.has_model(&ModelCode::from("bad-tools")),
            "只摘掉脏的内置工具价，模型本身的 token 定价保留"
        );
        assert_eq!(dropped.len(), 4, "{dropped:?}");
    }

    #[test]
    fn structural_errors_still_fail_the_load() {
        let rows = PricingSourceRows {
            epoch: 1,
            models: vec![ratio_row("dup"), ratio_row("dup")],
            rules: vec![],
            groups: vec![],
            overrides: vec![],
        };
        assert!(compile_tolerant(rows, book::BASE_PRICE_PER_1M_MICRO).is_err());
    }

    #[test]
    fn tier_ratios_parse_decimal_without_float_or_silent_drop() {
        let value: serde_json::Value =
            serde_json::from_str(r#"{"priority":0.123456,"flex":"0.5"}"#).unwrap();
        let parsed = super::parse_tier_ratios(Some(&value)).unwrap();
        assert!(
            parsed
                .iter()
                .any(|(key, ratio)| key == "priority" && ratio.as_scaled() == 123_456)
        );
        assert!(super::parse_tier_ratios(Some(&serde_json::json!({"bad":"invalid"}))).is_none());
    }
}
