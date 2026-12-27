//! 计费引擎：PriceBook 上的纯整数乘加，请求路径零 IO（DESIGN §3.2 / §3.4）。
//!
//! 取整语义：每一步乘法后对 scale 做 floor（`div_euclid`），最终 micro 亦 floor——
//! 与 new-api `int()` 截断在精确可表示场景下一致（parity fixtures 验证）。

use crate::book::{BASE_PRICE_PER_1M_MICRO, PriceBook};
use crate::error::PricingError;
use crate::model::PricingMode;
use crate::ratio::{RATIO_SCALE, RatioFp};
use crate::rules::{PricingRule, Stacking};
use crate::snapshot::{AppliedRule, PricingSnapshot};
use okapi_domain::{GroupCode, ModelCode, Money, TokenUsage, UserId};

/// 请求上下文：运行期动态因素全部由调用方注入，engine 不做任何 IO。
#[derive(Debug, Clone)]
pub struct CalcContext {
    pub user: UserId,
    pub model: ModelCode,
    /// 用户的生效定价分组（多组取优先级最高，M2 起由 console/gateway 解析）。
    pub group: GroupCode,
    /// users.price_multiplier。
    pub user_multiplier: RatioFp,
    /// 用户当月累计 tokens（Redis KPI 计数，volume 规则输入）。
    pub monthly_tokens: u64,
    /// 用户当月累计消费 micro-USD（volume 规则的消费额轴输入；
    /// 仅当价簿含消费额阈值规则时由 gateway 采集，否则恒 0）。
    pub monthly_spend_micro: u64,
    /// 站点本地时区分钟数 0..1440（time_based 规则输入）。
    pub local_minute_of_day: u16,
    /// unix 秒（规则生效窗口判定）。
    pub now_unix: i64,
    /// Machine timezone offset at admission, including daylight saving time.
    pub utc_offset_seconds: i32,
    /// 网关本地负载判定（surge 规则输入）。
    pub surge_active: bool,
    /// service_tier 结算档位（None = default/未启用；只降不升选择在 gateway 侧完成，
    /// DESIGN §3-4.5）。
    pub service_tier: Option<String>,
}

/// 报价结果：四金额语义对齐 IMPLEMENTATION §5.1/§5.2。
#[derive(Debug, Clone)]
pub struct Quote {
    /// 实付（标价 × 个人倍率 × 规则栈）。
    pub amount: Money,
    /// 标价（模型 × 补全 × 缓存 × 分组；个人倍率与规则不进标价）。
    pub original: Money,
    /// original − amount（负值 = surge 加价）。
    pub discount: Money,
    /// 官方价：乘分组倍率之前的模型标价（模型 × 补全 × 缓存 × 档位）。
    /// 上游按这条价收钱，渠道相对成本系数乘在它上面得上游成本（§11.18）；
    /// 分组倍率是站内加价 / 折扣，不进上游成本。
    pub list_price: Money,
    /// 每笔账可解释的完整快照。
    pub snapshot: PricingSnapshot,
}

/// 一次计费用到的 token 侧倍率轴（DESIGN §3.2）。
struct RatioSet {
    base_price_per_1m_micro: i64,
    model: RatioFp,
    completion: RatioFp,
    /// 缓存读取（命中折扣）。
    cache: RatioFp,
    /// 缓存写入（创建加价）。
    cache_write: RatioFp,
    /// 音频输入（相对文本的倍数）。
    audio: RatioFp,
    /// 音频输出（叠乘在 audio 之上）。
    audio_completion: RatioFp,
    /// 图片输入（相对文本的倍数）。
    image: RatioFp,
    modalities: crate::ModalityRatios,
}

fn audio_output_scaled(set: &RatioSet) -> Result<i128, PricingError> {
    if set.audio.as_scaled() == RatioFp::ONE.as_scaled()
        && set.audio_completion.as_scaled() == RatioFp::ONE.as_scaled()
    {
        Ok(i128::from(set.completion.as_scaled()))
    } else {
        i128::from(set.audio.as_scaled())
            .checked_mul(i128::from(set.audio_completion.as_scaled()))
            .map(|v| v.div_euclid(i128::from(RATIO_SCALE)))
            .ok_or(PricingError::Overflow)
    }
}

/// 单步乘法：value × ratio / SCALE（floor）。
pub(crate) fn step(value: i128, ratio: RatioFp) -> Result<i128, PricingError> {
    value
        .checked_mul(i128::from(ratio.as_scaled()))
        .map(|v| v.div_euclid(i128::from(RATIO_SCALE)))
        .ok_or(PricingError::Overflow)
}

/// token·scale 空间 → micro-USD（× 每 token 基准价，floor）。
fn micro_from_token_scaled(
    value: i128,
    base_price_per_1m_micro: i64,
) -> Result<Money, PricingError> {
    let micros = value
        .checked_mul(i128::from(base_price_per_1m_micro))
        .ok_or(PricingError::Overflow)?
        .div_euclid(i128::from(RATIO_SCALE) * 1_000_000);
    i64::try_from(micros)
        .map(Money::from_micros)
        .map_err(|_| PricingError::Overflow)
}

/// micro·scale 空间 → micro-USD（floor）。
pub(crate) fn micro_from_money_scaled(value: i128) -> Result<Money, PricingError> {
    let micros = value.div_euclid(i128::from(RATIO_SCALE));
    i64::try_from(micros)
        .map(Money::from_micros)
        .map_err(|_| PricingError::Overflow)
}

/// $/1M 单价 → 等效模型倍率（阶梯计费代入 model_ratio 位置）。
fn ratio_from_price_per_1m(price: Money) -> Result<RatioFp, PricingError> {
    let scaled = i128::from(price.as_micros())
        .checked_mul(i128::from(RATIO_SCALE))
        .map(|v| v.div_euclid(i128::from(BASE_PRICE_PER_1M_MICRO)))
        .ok_or(PricingError::Overflow)?;
    i64::try_from(scaled)
        .ok()
        .and_then(RatioFp::from_scaled)
        .ok_or(PricingError::Overflow)
}

/// 计算一笔请求的报价。
pub fn calculate(
    book: &PriceBook,
    ctx: &CalcContext,
    usage: TokenUsage,
) -> Result<Quote, PricingError> {
    calculate_inner(book, ctx, &usage, None, None)
}

/// Quote under explicit native-tool request authority, without changing observed quantities.
pub fn calculate_with_server_tool_scope(
    book: &PriceBook,
    ctx: &CalcContext,
    usage: TokenUsage,
    scope: crate::AnthropicToolScope,
) -> Result<Quote, PricingError> {
    calculate_inner(book, ctx, &usage, Some(scope), None)
}

/// 同上，但价簿没给这个模型配工具价格时按 `unpriced` 计（调用方决定什么情况下可以这样算，
/// 例如订阅渠道的工具次数含在订阅里，按「已包含」计）。价簿配了的永远以价簿为准。
pub fn calculate_with_server_tool_default(
    book: &PriceBook,
    ctx: &CalcContext,
    usage: TokenUsage,
    scope: crate::AnthropicToolScope,
    unpriced: crate::ServerToolPrices,
) -> Result<Quote, PricingError> {
    calculate_inner(book, ctx, &usage, Some(scope), Some(unpriced))
}

fn calculate_inner(
    book: &PriceBook,
    ctx: &CalcContext,
    usage: &TokenUsage,
    scope: Option<crate::AnthropicToolScope>,
    unpriced: Option<crate::ServerToolPrices>,
) -> Result<Quote, PricingError> {
    usage.validate()?;
    let resolved = book.resolve(ctx.user, &ctx.model, &ctx.group)?;
    let group_ratio = resolved.group_ratio;

    // service_tier 档位修饰（DESIGN §3-4.5）：有效 model_ratio ×= tier_ratio；
    // 未配置模型/档位名 → 1.0（无修饰、快照不记）。
    let tier: Option<(String, RatioFp)> = ctx
        .service_tier
        .as_deref()
        .and_then(|t| book.tier_ratio(&ctx.model, t).map(|r| (t.to_owned(), r)));
    let tier_r = tier.as_ref().map_or(RatioFp::ONE, |(_, r)| *r);

    let quote = match resolved.pricing {
        PricingMode::Ratio {
            model_ratio,
            completion_ratio,
            cache_ratio,
            cache_write_ratio,
            audio_ratio,
            audio_completion_ratio,
            image_ratio,
            modality_ratios,
        } => {
            let set = RatioSet {
                base_price_per_1m_micro: resolved.base_price_per_1m_micro,
                model: mul_ratio(*model_ratio, tier_r)?,
                completion: *completion_ratio,
                cache: *cache_ratio,
                cache_write: *cache_write_ratio,
                audio: *audio_ratio,
                audio_completion: *audio_completion_ratio,
                image: *image_ratio,
                modalities: *modality_ratios,
            };
            calc_tokens(
                book,
                ctx,
                usage,
                TokenQuoteTarget::new(&set, group_ratio, "ratio", tier.as_ref()),
            )
        }
        PricingMode::Tiered {
            completion_ratio,
            cache_ratio,
            cache_write_ratio,
            audio_ratio,
            audio_completion_ratio,
            image_ratio,
            modality_ratios,
            tiers,
        } => {
            // 按请求输入（含缓存读写）落档：官方长上下文阶梯（Gemini / Claude 1M / Qwen）都按
            // 输入长度定档，输出再长也不把请求推进高档；按总量落档会在阈值附近比官方贵。
            let price = tiers
                .resolve(u64::from(usage.prompt_tokens))
                .ok_or(PricingError::Internal("empty tier table"))?;
            let set = RatioSet {
                // Tier tables contain absolute USD prices, normalized against $2.
                base_price_per_1m_micro: BASE_PRICE_PER_1M_MICRO,
                model: mul_ratio(ratio_from_price_per_1m(price)?, tier_r)?,
                completion: *completion_ratio,
                cache: *cache_ratio,
                cache_write: *cache_write_ratio,
                audio: *audio_ratio,
                audio_completion: *audio_completion_ratio,
                image: *image_ratio,
                modalities: *modality_ratios,
            };
            calc_tokens(
                book,
                ctx,
                usage,
                TokenQuoteTarget::new(&set, group_ratio, "tiered", tier.as_ref()),
            )
        }
        PricingMode::PerCall { price } => {
            let effective = if tier_r.as_scaled() == RatioFp::ONE.as_scaled() {
                *price
            } else {
                Money::from_micros(
                    i64::try_from(
                        i128::from(price.as_micros()) * i128::from(tier_r.as_scaled())
                            / i128::from(RATIO_SCALE),
                    )
                    .map_err(|_| PricingError::Overflow)?,
                )
            };
            calc_per_call(book, ctx, effective, group_ratio, tier.as_ref())
        }
    }?;
    crate::server_tools::add_to_quote(
        quote,
        book,
        &ctx.model,
        usage.server_tool_usage,
        scope,
        unpriced,
    )
}

/// Character-priced input follows the existing price chain, including tiers and
/// per-call pricing. The surrogate quantity never leaves this pricing function.
pub fn calculate_characters(
    book: &PriceBook,
    ctx: &CalcContext,
    characters: u32,
) -> Result<Quote, PricingError> {
    let mut quote = calculate(
        book,
        ctx,
        TokenUsage {
            prompt_tokens: characters,
            ..TokenUsage::default()
        },
    )?;
    quote.snapshot.input_unit = Some(crate::InputUnit::Characters);
    quote.snapshot.input_characters = Some(characters);
    Ok(quote)
}

/// 定点倍率相乘（floor；tier 修饰用）。
fn mul_ratio(a: RatioFp, b: RatioFp) -> Result<RatioFp, PricingError> {
    if b.as_scaled() == RatioFp::ONE.as_scaled() {
        return Ok(a);
    }
    let v = i128::from(a.as_scaled()) * i128::from(b.as_scaled()) / i128::from(RATIO_SCALE);
    RatioFp::from_scaled(i64::try_from(v).map_err(|_| PricingError::Overflow)?)
        .ok_or(PricingError::Overflow)
}

/// 应用用户倍率与规则栈，返回（终值，命中规则）。
///
/// 多命中裁决（桶内策略，§11.5）：stackable 桶全数生效；exclusive 桶只留
/// priority 最大的一条；best_for_user 桶只留乘数最小（对用户最有利）的一条；
/// 平手一律取 code 字典序小者（确定性可复现）。选中的规则按价簿编译时排好的顺序
/// （kind → priority → code，见 `book::compile`）逐条施加。每一步 `step` 都向下取整，
/// 乘法顺序会影响末位，所以这个顺序本身是计价口径的一部分；快照按同一顺序记录，可复算。
fn apply_modifiers(
    book: &PriceBook,
    ctx: &CalcContext,
    value: i128,
) -> Result<(i128, Vec<AppliedRule>), PricingError> {
    let mut value = step(value, ctx.user_multiplier)?;
    let rules = book.rules();
    if rules.is_empty() {
        return Ok((value, Vec::new()));
    }
    if !book.has_bucketed_rules() {
        let mut applied = Vec::new();
        for rule in rules {
            if rule.applies(ctx) {
                value = step(value, rule.multiplier)?;
                applied.push(AppliedRule {
                    code: rule.code.clone(),
                    kind: rule.kind.tag(),
                    multiplier: rule.multiplier,
                });
            }
        }
        return Ok((value, applied));
    }

    let mut exclusive_winner: Option<&PricingRule> = None;
    let mut best_winner: Option<&PricingRule> = None;
    for rule in rules {
        if !rule.applies(ctx) {
            continue;
        }
        match rule.stacking {
            Stacking::Stackable => {}
            Stacking::Exclusive => {
                if exclusive_winner.is_none_or(|cur| {
                    rule.priority > cur.priority
                        || (rule.priority == cur.priority && rule.code < cur.code)
                }) {
                    exclusive_winner = Some(rule);
                }
            }
            Stacking::BestForUser => {
                if best_winner.is_none_or(|cur| {
                    rule.multiplier.as_scaled() < cur.multiplier.as_scaled()
                        || (rule.multiplier.as_scaled() == cur.multiplier.as_scaled()
                            && rule.code < cur.code)
                }) {
                    best_winner = Some(rule);
                }
            }
        }
    }

    let mut applied = Vec::new();
    for rule in rules {
        if !rule.applies(ctx) {
            continue;
        }
        // 全 stackable 时等价旧路径；有桶时桶内非胜者被裁掉
        let selected = match rule.stacking {
            Stacking::Stackable => true,
            Stacking::Exclusive => exclusive_winner.is_some_and(|w| std::ptr::eq(w, rule)),
            Stacking::BestForUser => best_winner.is_some_and(|w| std::ptr::eq(w, rule)),
        };
        if selected {
            value = step(value, rule.multiplier)?;
            applied.push(AppliedRule {
                code: rule.code.clone(),
                kind: rule.kind.tag(),
                multiplier: rule.multiplier,
            });
        }
    }
    Ok((value, applied))
}

#[derive(Clone, Copy)]
struct TokenQuoteTarget<'a> {
    set: &'a RatioSet,
    group_ratio: RatioFp,
    mode: &'static str,
    tier: Option<&'a (String, RatioFp)>,
}

impl<'a> TokenQuoteTarget<'a> {
    const fn new(
        set: &'a RatioSet,
        group_ratio: RatioFp,
        mode: &'static str,
        tier: Option<&'a (String, RatioFp)>,
    ) -> Self {
        Self {
            set,
            group_ratio,
            mode,
            tier,
        }
    }
}

/// 有效 token 数（×SCALE 定点），prompt 五段 + completion 两段各乘自己的轴。
fn weighted_effective_tokens(
    usage: &TokenUsage,
    set: &RatioSet,
) -> Result<(i128, crate::ModalityRatios), PricingError> {
    let audio_out_scaled = audio_output_scaled(set)?;
    let (modal_charge, effective_modalities) = set.modalities.charge(
        usage,
        crate::modalities::BaseRatios {
            cache: set.cache,
            write: set.cache_write,
            audio: set.audio,
            image: set.image,
            completion: set.completion,
        },
    )?;
    let eff = i128::from(usage.prompt_uncached())
        .checked_mul(i128::from(RATIO_SCALE))
        .and_then(|acc| {
            acc.checked_add(i128::from(usage.cached_text()) * i128::from(set.cache.as_scaled()))
        })
        .and_then(|acc| {
            acc.checked_add(
                i128::from(usage.cache_write_text()) * i128::from(set.cache_write.as_scaled()),
            )
        })
        .and_then(|acc| {
            acc.checked_add(
                i128::from(usage.audio_prompt_tokens) * i128::from(set.audio.as_scaled()),
            )
        })
        .and_then(|acc| {
            acc.checked_add(
                i128::from(usage.image_prompt_tokens) * i128::from(set.image.as_scaled()),
            )
        })
        .and_then(|acc| {
            acc.checked_add(
                i128::from(usage.text_completion()) * i128::from(set.completion.as_scaled()),
            )
        })
        .and_then(|acc| {
            i128::from(usage.audio_completion_tokens)
                .checked_mul(audio_out_scaled)
                .and_then(|audio| acc.checked_add(audio))
        })
        .and_then(|acc| acc.checked_add(modal_charge))
        .ok_or(PricingError::Overflow)?;
    Ok((eff, effective_modalities))
}

fn calc_tokens(
    book: &PriceBook,
    ctx: &CalcContext,
    usage: &TokenUsage,
    target: TokenQuoteTarget<'_>,
) -> Result<Quote, PricingError> {
    let TokenQuoteTarget {
        set,
        group_ratio,
        mode,
        tier,
    } = target;
    let (eff, effective_modalities) = weighted_effective_tokens(usage, set)?;

    let v = step(eff, set.model)?;
    let list_price = micro_from_token_scaled(v, set.base_price_per_1m_micro)?;
    let v = step(v, group_ratio)?;
    let original = micro_from_token_scaled(v, set.base_price_per_1m_micro)?;

    let (v, applied) = apply_modifiers(book, ctx, v)?;
    let amount = micro_from_token_scaled(v, set.base_price_per_1m_micro)?;
    let discount = original.checked_sub(amount).ok_or(PricingError::Overflow)?;

    // 最终单价（$/1M input）：基准价走同一条乘链，账单解释器直接展示。
    let mut unit = i128::from(set.base_price_per_1m_micro)
        .checked_mul(i128::from(RATIO_SCALE))
        .ok_or(PricingError::Overflow)?;
    unit = step(unit, set.model)?;
    unit = step(unit, group_ratio)?;
    unit = step(unit, ctx.user_multiplier)?;
    for rule in &applied {
        unit = step(unit, rule.multiplier)?;
    }
    let final_unit = micro_from_money_scaled(unit)?;

    let snapshot = PricingSnapshot {
        epoch: book.epoch(),
        input_unit: None,
        input_characters: None,
        base_price_per_1m_usd: Some(Money::from_micros(set.base_price_per_1m_micro)),
        mode,
        model_ratio: Some(set.model),
        completion_ratio: Some(set.completion),
        cache_ratio: Some(set.cache),
        // 各模态轴仅在本次实际发生该段用量时入快照——避免纯文本账单出现一堆
        // 无意义的 1.0 字段，账单解释器也就不必逐个判空
        cache_write_ratio: (usage.cache_write_tokens > 0).then_some(set.cache_write),
        audio_ratio: (usage.audio_prompt_tokens > 0 || usage.audio_completion_tokens > 0)
            .then_some(set.audio),
        audio_completion_ratio: (usage.audio_completion_tokens > 0).then_some(set.audio_completion),
        image_ratio: (usage.image_prompt_tokens > 0).then_some(set.image),
        modality_ratios: (effective_modalities != crate::ModalityRatios::default())
            .then_some(effective_modalities),
        cache_read_modalities: usage.cache_read_modalities,
        cache_write_modalities: usage.cache_write_modalities,
        image_completion_tokens: (usage.image_completion_tokens > 0)
            .then_some(usage.image_completion_tokens),
        per_call_price_usd: None,
        service_tier: tier.map(|(t, _)| t.clone()),
        tier_ratio: tier.map(|(_, r)| *r),
        group: ctx.group.to_string(),
        group_ratio,
        user_multiplier: ctx.user_multiplier,
        rules: applied,
        server_tool_fees: Vec::new(),
        media_units: None,
        final_unit_price_input_per_1m_usd: Some(final_unit),
    };

    Ok(Quote {
        amount,
        original,
        discount,
        list_price,
        snapshot,
    })
}

fn calc_per_call(
    book: &PriceBook,
    ctx: &CalcContext,
    price: Money,
    group_ratio: RatioFp,
    tier: Option<&(String, RatioFp)>,
) -> Result<Quote, PricingError> {
    let v = i128::from(price.as_micros())
        .checked_mul(i128::from(RATIO_SCALE))
        .ok_or(PricingError::Overflow)?;
    let v = step(v, group_ratio)?;
    let original = micro_from_money_scaled(v)?;

    let (v, applied) = apply_modifiers(book, ctx, v)?;
    let amount = micro_from_money_scaled(v)?;
    let discount = original.checked_sub(amount).ok_or(PricingError::Overflow)?;

    let snapshot = PricingSnapshot {
        epoch: book.epoch(),
        input_unit: None,
        input_characters: None,
        base_price_per_1m_usd: None,
        mode: "per_call",
        model_ratio: None,
        completion_ratio: None,
        cache_ratio: None,
        cache_write_ratio: None,
        audio_ratio: None,
        audio_completion_ratio: None,
        image_ratio: None,
        modality_ratios: None,
        cache_read_modalities: None,
        cache_write_modalities: None,
        image_completion_tokens: None,
        per_call_price_usd: Some(price),
        service_tier: tier.map(|(t, _)| t.clone()),
        tier_ratio: tier.map(|(_, r)| *r),
        group: ctx.group.to_string(),
        group_ratio,
        user_multiplier: ctx.user_multiplier,
        rules: applied,
        server_tool_fees: Vec::new(),
        media_units: None,
        final_unit_price_input_per_1m_usd: None,
    };

    Ok(Quote {
        amount,
        original,
        discount,
        list_price: price,
        snapshot,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::book::{GroupEntry, ModelEntry, PriceBookSource, compile};
    use crate::rules::{RuleKind, RuleScope, WeekdayMask};
    use okapi_domain::TokenUsage;

    fn fp(scaled: i64) -> RatioFp {
        RatioFp::from_scaled(scaled).unwrap()
    }

    fn rule(code: &str, multiplier_fp: i64, priority: i32, stacking: Stacking) -> PricingRule {
        PricingRule {
            code: code.to_owned(),
            kind: RuleKind::Discount,
            multiplier: fp(multiplier_fp),
            scope: RuleScope::default(),
            priority,
            stacking,
            valid_from: None,
            valid_to: None,
        }
    }

    fn book_with(rules: Vec<PricingRule>) -> PriceBook {
        compile(PriceBookSource {
            epoch: 1,
            models: vec![ModelEntry {
                model: ModelCode::from("m"),
                pricing: PricingMode::Ratio {
                    model_ratio: RatioFp::ONE,
                    completion_ratio: RatioFp::ONE,
                    cache_ratio: RatioFp::ONE,
                    cache_write_ratio: RatioFp::ONE,
                    audio_ratio: RatioFp::ONE,
                    audio_completion_ratio: RatioFp::ONE,
                    image_ratio: RatioFp::ONE,
                    modality_ratios: crate::ModalityRatios::default(),
                },
                tier_ratios: Vec::new(),
            }],
            groups: vec![GroupEntry {
                group: GroupCode::from("g"),
                ratio: RatioFp::ONE,
            }],
            overrides: Vec::new(),
            rules,
        })
        .unwrap()
    }

    fn ctx() -> CalcContext {
        CalcContext {
            user: UserId::new(1),
            model: ModelCode::from("m"),
            group: GroupCode::from("g"),
            user_multiplier: RatioFp::ONE,
            monthly_tokens: 0,
            monthly_spend_micro: 0,
            local_minute_of_day: 600,
            now_unix: 1_788_220_800, // 2026-09-01（周二）
            utc_offset_seconds: 0,
            surge_active: false,
            service_tier: None,
        }
    }

    /// 基线用量：500k prompt（1.0 倍率 → 1_000_000 micro = $1），方便按乘数读金额。
    fn usage() -> TokenUsage {
        TokenUsage {
            prompt_tokens: 500_000,
            ..TokenUsage::default()
        }
    }

    /// 阶梯按请求输入落档：输入 19 万 + 输出 2 万仍是低档（全部 token 按低档价），
    /// 输入到 20 万才整体进入高档。
    #[test]
    fn tiers_are_selected_by_input_tokens_not_output() {
        let book = compile(PriceBookSource {
            epoch: 1,
            models: vec![ModelEntry {
                model: ModelCode::from("m"),
                pricing: PricingMode::Tiered {
                    completion_ratio: RatioFp::ONE,
                    cache_ratio: RatioFp::ONE,
                    cache_write_ratio: RatioFp::ONE,
                    audio_ratio: RatioFp::ONE,
                    audio_completion_ratio: RatioFp::ONE,
                    image_ratio: RatioFp::ONE,
                    modality_ratios: crate::ModalityRatios::default(),
                    tiers: crate::TierTable::parse("0:2,200000:4").unwrap(),
                },
                tier_ratios: Vec::new(),
            }],
            groups: vec![GroupEntry {
                group: GroupCode::from("g"),
                ratio: RatioFp::ONE,
            }],
            overrides: Vec::new(),
            rules: Vec::new(),
        })
        .unwrap();
        let usage = |prompt_tokens, completion_tokens| TokenUsage {
            prompt_tokens,
            completion_tokens,
            ..TokenUsage::default()
        };
        let low = calculate(&book, &ctx(), usage(190_000, 20_000)).unwrap();
        assert_eq!(low.amount.as_micros(), 420_000, "210k tokens at $2/1M");
        let high = calculate(&book, &ctx(), usage(200_000, 20_000)).unwrap();
        assert_eq!(high.amount.as_micros(), 880_000, "220k tokens at $4/1M");
    }

    /// best_for_user 桶：双十一 8 折与新人 9 折同时在线，用户只享受 8 折——
    /// 这正是 §11.5 点名的"无脑连乘 = 0.72 失控"场景的解法。
    #[test]
    fn best_for_user_picks_single_cheapest() {
        let book = book_with(vec![
            rule("double11", 800_000, 0, Stacking::BestForUser),
            rule("newcomer", 900_000, 0, Stacking::BestForUser),
        ]);
        let quote = calculate(&book, &ctx(), usage()).unwrap();
        assert_eq!(quote.amount.as_micros(), 800_000, "只乘 0.8，不乘 0.72");
        assert_eq!(quote.snapshot.rules.len(), 1);
        assert_eq!(quote.snapshot.rules[0].code, "double11");
    }

    /// exclusive 桶：priority 大者独占；平手取 code 字典序小者。
    #[test]
    fn exclusive_picks_highest_priority() {
        let book = book_with(vec![
            rule("low", 500_000, 1, Stacking::Exclusive),
            rule("high", 900_000, 10, Stacking::Exclusive),
        ]);
        let quote = calculate(&book, &ctx(), usage()).unwrap();
        assert_eq!(quote.amount.as_micros(), 900_000, "priority 10 独占");
        assert_eq!(quote.snapshot.rules[0].code, "high");

        let tie = book_with(vec![
            rule("b-rule", 700_000, 5, Stacking::Exclusive),
            rule("a-rule", 600_000, 5, Stacking::Exclusive),
        ]);
        let quote = calculate(&tie, &ctx(), usage()).unwrap();
        assert_eq!(quote.snapshot.rules[0].code, "a-rule", "平手取 code 小者");
    }

    /// 三桶合并：stackable 与桶内胜者连乘，快照按编译序排列。
    #[test]
    fn buckets_compose_with_stackable() {
        let book = book_with(vec![
            rule("always", 900_000, 0, Stacking::Stackable),
            rule("promo-a", 800_000, 0, Stacking::BestForUser),
            rule("promo-b", 850_000, 0, Stacking::BestForUser),
        ]);
        let quote = calculate(&book, &ctx(), usage()).unwrap();
        // 0.9 × 0.8 = 0.72（promo-b 被裁）
        assert_eq!(quote.amount.as_micros(), 720_000);
        let codes: Vec<&str> = quote
            .snapshot
            .rules
            .iter()
            .map(|r| r.code.as_str())
            .collect();
        assert_eq!(codes, ["always", "promo-a"]);
    }

    /// volume 消费额轴：与 token 轴 AND；仅达标一轴不命中。
    #[test]
    fn volume_spend_axis_is_and_with_tokens() {
        let vol = PricingRule {
            kind: RuleKind::Volume {
                min_monthly_tokens: 1_000,
                min_monthly_spend_micro: 50_000_000,
            },
            ..rule("big-spender", 900_000, 0, Stacking::Stackable)
        };
        let book = book_with(vec![vol]);

        let mut c = ctx();
        c.monthly_tokens = 2_000;
        c.monthly_spend_micro = 49_999_999;
        let quote = calculate(&book, &c, usage()).unwrap();
        assert_eq!(quote.amount.as_micros(), 1_000_000, "消费额未达标不打折");

        c.monthly_spend_micro = 50_000_000;
        let quote = calculate(&book, &c, usage()).unwrap();
        assert_eq!(quote.amount.as_micros(), 900_000, "两轴同达标才命中");
    }

    /// weekdays：周末规则在周二不命中、周日命中；分钟窗仍同时约束。
    #[test]
    fn time_based_respects_weekday_mask() {
        let weekend = PricingRule {
            kind: RuleKind::TimeBased {
                start_minute: 0,
                end_minute: 1440,
                weekdays: WeekdayMask::from_days(&[0, 6]).unwrap(),
            },
            ..rule("weekend", 800_000, 0, Stacking::Stackable)
        };
        let book = book_with(vec![weekend]);

        let tuesday = ctx(); // 2026-09-01 周二
        let quote = calculate(&book, &tuesday, usage()).unwrap();
        assert_eq!(quote.amount.as_micros(), 1_000_000, "周二不享周末价");

        let mut sunday = ctx();
        sunday.now_unix = 1_788_220_800 + 5 * 86_400; // 2026-09-06 周日
        let quote = calculate(&book, &sunday, usage()).unwrap();
        assert_eq!(quote.amount.as_micros(), 800_000, "周日命中");
    }
    #[test]
    fn time_rule_uses_local_weekday_at_midnight() {
        let rule = PricingRule {
            kind: RuleKind::TimeBased {
                start_minute: 0,
                end_minute: 60,
                weekdays: WeekdayMask::from_days(&[0]).unwrap(),
            },
            ..rule("night", 800_000, 0, Stacking::Stackable)
        };
        let book = book_with(vec![rule]);
        let mut context = ctx();
        context.now_unix = 1_788_220_800 + 4 * 86_400 + 16 * 3600; // Saturday UTC, Sunday at UTC+8.
        context.local_minute_of_day = 0;
        assert_eq!(
            calculate(&book, &context, usage())
                .unwrap()
                .amount
                .as_micros(),
            1_000_000
        );
        context.utc_offset_seconds = 8 * 3600;
        assert_eq!(
            calculate(&book, &context, usage())
                .unwrap()
                .amount
                .as_micros(),
            800_000
        );
    }
}
