//! PriceBook：配置时编译产物，请求路径 O(1) 查表（DESIGN §3.3）。

use crate::error::{CompileError, PricingError};
use crate::model::PricingMode;
use crate::ratio::{RATIO_SCALE, RatioFp};
use crate::rules::{PricingRule, RuleKind, Stacking};
use okapi_domain::{GroupCode, ModelCode, Money, UserId};
use std::collections::HashMap;

/// 基准价 $2/1M input tokens 的 micro 表示（与 new-api 倍率基准对齐）。
pub const BASE_PRICE_PER_1M_MICRO: i64 = 2_000_000;
/// System setting uses integer micro-USD; cap at $1M / 1M tokens.
pub const MAX_BASE_PRICE_PER_1M_MICRO: i64 = 1_000_000_000_000;

/// 编译输入：模型定价条目（model_pricing 行）。
#[derive(Debug, Clone)]
pub struct ModelEntry {
    pub model: ModelCode,
    pub pricing: PricingMode,
    /// service_tier 档位倍率（空 = 全档 1.0，DESIGN §3-4.5）。
    pub tier_ratios: Vec<(String, RatioFp)>,
}

/// 编译输入：分组倍率条目（price_groups 行）。
#[derive(Debug, Clone)]
pub struct GroupEntry {
    pub group: GroupCode,
    pub ratio: RatioFp,
}

/// 用户专属覆盖（user_pricing 行）：ratio 直给，或 absolute 绝对价（编译期换算为倍率）。
#[derive(Debug, Clone)]
pub enum OverrideSpec {
    Ratio(PricingMode),
    Absolute {
        input_per_1m: Money,
        output_per_1m: Money,
        cache_ratio: RatioFp,
        cache_write_ratio: RatioFp,
    },
}

/// 编译输入：用户专属覆盖条目。
#[derive(Debug, Clone)]
pub struct OverrideEntry {
    pub user: UserId,
    pub model: ModelCode,
    pub spec: OverrideSpec,
}

/// 编译输入全集（M2 起由 console 从 PG 读出并发布）。
#[derive(Debug, Clone)]
pub struct PriceBookSource {
    pub epoch: i64,
    pub models: Vec<ModelEntry>,
    pub groups: Vec<GroupEntry>,
    pub overrides: Vec<OverrideEntry>,
    pub rules: Vec<PricingRule>,
}

/// 已编译价格表（进程内经 ArcSwap 只读共享）。
#[derive(Debug, Clone)]
pub struct PriceBook {
    epoch: i64,
    base_price_per_1m_micro: i64,
    models: HashMap<ModelCode, PricingMode>,
    pub(crate) server_tool_prices: HashMap<ModelCode, crate::ServerToolPrices>,
    /// service_tier 档位倍率（仅存配置了的模型）。
    tiers: HashMap<ModelCode, HashMap<String, RatioFp>>,
    groups: HashMap<GroupCode, RatioFp>,
    /// 两层用户覆盖表：`user -> (model -> (mode, is_absolute))`，配合 `Borrow<str>` 实现零分配 O(1) 查找。
    overrides: HashMap<UserId, HashMap<ModelCode, (PricingMode, bool)>>,
    /// 已按 类间固定序 → priority → code 排序。
    rules: Vec<PricingRule>,
    /// 编译期算好的触发输入门控位图：无此类规则时 gateway 不采集对应输入（热路径零开销）。
    rule_flags: u8,
}

const RULE_FLAG_VOLUME: u8 = 1 << 0;
const RULE_FLAG_SPEND: u8 = 1 << 1;
const RULE_FLAG_SURGE: u8 = 1 << 2;
const RULE_FLAG_BUCKETED: u8 = 1 << 3;

/// 解析结果：用户专属覆盖优先于模型定价（DESIGN §3.4 优先级 1–2）。
pub(crate) struct ResolvedRate<'a> {
    pub pricing: &'a PricingMode,
    pub group_ratio: RatioFp,
    pub base_price_per_1m_micro: i64,
}

/// 编译：校验 + 规则排序 + absolute 换算。任何配置错误 fail-closed 拒绝发布。
pub fn compile(source: PriceBookSource) -> Result<PriceBook, CompileError> {
    compile_with_base(source, BASE_PRICE_PER_1M_MICRO)
}

#[allow(clippy::too_many_lines)]
pub fn compile_with_base(
    source: PriceBookSource,
    base_price_per_1m_micro: i64,
) -> Result<PriceBook, CompileError> {
    if !(1..=MAX_BASE_PRICE_PER_1M_MICRO).contains(&base_price_per_1m_micro) {
        return Err(CompileError::InvalidBasePrice);
    }
    let mut models = HashMap::with_capacity(source.models.len());
    let mut tiers: HashMap<ModelCode, HashMap<String, RatioFp>> = HashMap::new();
    for entry in source.models {
        entry.pricing.validate(entry.model.as_str())?;
        let key = entry.model.clone();
        if !entry.tier_ratios.is_empty() {
            tiers.insert(key.clone(), entry.tier_ratios.iter().cloned().collect());
        }
        if models.insert(key, entry.pricing).is_some() {
            return Err(CompileError::DuplicateModel(entry.model.to_string()));
        }
    }

    let mut groups = HashMap::with_capacity(source.groups.len());
    for entry in source.groups {
        let key = entry.group.clone();
        if groups.insert(key, entry.ratio).is_some() {
            return Err(CompileError::DuplicateGroup(entry.group.to_string()));
        }
    }

    let mut overrides: HashMap<UserId, HashMap<ModelCode, (PricingMode, bool)>> = HashMap::new();
    for entry in source.overrides {
        let is_absolute = matches!(&entry.spec, OverrideSpec::Absolute { .. });
        let pricing = match entry.spec {
            OverrideSpec::Ratio(mode) => {
                mode.validate(entry.model.as_str())?;
                mode
            }
            OverrideSpec::Absolute {
                input_per_1m,
                output_per_1m,
                cache_ratio,
                cache_write_ratio,
            } => absolute_to_ratio(
                entry.user,
                &entry.model,
                AbsolutePriceSpec {
                    input_per_1m,
                    output_per_1m,
                    cache_ratio,
                    cache_write_ratio,
                },
                // 模态轴从模型级继承：audio_ratio 是"音频相对文本的倍数"，属模型固有
                // 属性（gpt-4o-audio 音频恒为文本 16×），不因用户而变。专属绝对价只
                // 覆盖文本单价；若退化为 1.0，专属价大客户用音频会严重少收。
                models.get(&entry.model).map(modal_axes),
            )?,
        };
        if overrides
            .entry(entry.user)
            .or_default()
            .insert(entry.model.clone(), (pricing, is_absolute))
            .is_some()
        {
            return Err(CompileError::DuplicateOverride {
                user: entry.user.get(),
                model: entry.model.to_string(),
            });
        }
    }

    let mut rules = source.rules;
    rules.sort_by(|a, b| {
        (a.kind.order(), a.priority, a.code.as_str()).cmp(&(
            b.kind.order(),
            b.priority,
            b.code.as_str(),
        ))
    });

    let mut rule_flags = 0u8;
    for r in &rules {
        if matches!(r.kind, RuleKind::Volume { .. }) {
            rule_flags |= RULE_FLAG_VOLUME;
        }
        if matches!(
            r.kind,
            RuleKind::Volume {
                min_monthly_spend_micro: 1..,
                ..
            }
        ) {
            rule_flags |= RULE_FLAG_SPEND;
        }
        if matches!(r.kind, RuleKind::Surge) {
            rule_flags |= RULE_FLAG_SURGE;
        }
        if !matches!(r.stacking, Stacking::Stackable) {
            rule_flags |= RULE_FLAG_BUCKETED;
        }
    }

    Ok(PriceBook {
        epoch: source.epoch,
        base_price_per_1m_micro,
        models,
        server_tool_prices: HashMap::new(),
        tiers,
        groups,
        overrides,
        rules,
        rule_flags,
    })
}

#[derive(Clone, Copy)]
struct ModalAxes {
    audio: RatioFp,
    audio_completion: RatioFp,
    image: RatioFp,
    modalities: crate::ModalityRatios,
}

impl Default for ModalAxes {
    fn default() -> Self {
        Self {
            audio: RatioFp::ONE,
            audio_completion: RatioFp::ONE,
            image: RatioFp::ONE,
            modalities: crate::ModalityRatios::default(),
        }
    }
}

#[derive(Clone, Copy)]
struct AbsolutePriceSpec {
    input_per_1m: Money,
    output_per_1m: Money,
    cache_ratio: RatioFp,
    cache_write_ratio: RatioFp,
}

/// absolute 专属价 → 倍率三元组（DESIGN §3.2 换算，整数定点，floor）。
/// 从已编译的模型定价里取出三条模态轴（per_call 模式无 token 轴 → 全 1.0）。
fn modal_axes(mode: &PricingMode) -> ModalAxes {
    match mode {
        PricingMode::Ratio {
            audio_ratio,
            audio_completion_ratio,
            image_ratio,
            modality_ratios,
            ..
        }
        | PricingMode::Tiered {
            audio_ratio,
            audio_completion_ratio,
            image_ratio,
            modality_ratios,
            ..
        } => ModalAxes {
            audio: *audio_ratio,
            audio_completion: *audio_completion_ratio,
            image: *image_ratio,
            modalities: *modality_ratios,
        },
        PricingMode::PerCall { .. } => ModalAxes::default(),
    }
}

fn absolute_to_ratio(
    user: UserId,
    model: &ModelCode,
    spec: AbsolutePriceSpec,
    // 模型级模态轴；None = 该模型无定价行（罕见，按 1.0 处理）
    axes: Option<ModalAxes>,
) -> Result<PricingMode, CompileError> {
    let input = spec.input_per_1m.as_micros();
    let output = spec.output_per_1m.as_micros();
    let invalid = |reason: &'static str| CompileError::InvalidAbsoluteOverride {
        user: user.get(),
        model: model.to_string(),
        reason,
    };
    if input <= 0 {
        return Err(invalid("input price must be positive"));
    }
    if output < 0 {
        return Err(invalid("output price must be non-negative"));
    }

    let model_scaled = i128::from(input)
        .checked_mul(i128::from(RATIO_SCALE))
        .map(|v| v.div_euclid(i128::from(BASE_PRICE_PER_1M_MICRO)))
        .ok_or_else(|| invalid("model ratio overflow"))?;
    let completion_scaled = i128::from(output)
        .checked_mul(i128::from(RATIO_SCALE))
        .map(|v| v.div_euclid(i128::from(input)))
        .ok_or_else(|| invalid("completion ratio overflow"))?;

    let model_ratio = i64::try_from(model_scaled)
        .ok()
        .and_then(RatioFp::from_scaled)
        .ok_or_else(|| invalid("model ratio out of range"))?;
    let completion_ratio = i64::try_from(completion_scaled)
        .ok()
        .and_then(RatioFp::from_scaled)
        .ok_or_else(|| invalid("completion ratio out of range"))?;

    let ModalAxes {
        audio: audio_ratio,
        audio_completion: audio_completion_ratio,
        image: image_ratio,
        modalities: modality_ratios,
    } = axes.unwrap_or_default();
    Ok(PricingMode::Ratio {
        model_ratio,
        completion_ratio,
        cache_ratio: spec.cache_ratio,
        cache_write_ratio: spec.cache_write_ratio,
        audio_ratio,
        audio_completion_ratio,
        image_ratio,
        modality_ratios,
    })
}

impl PriceBook {
    #[must_use]
    pub const fn base_price_per_1m_micro(&self) -> i64 {
        self.base_price_per_1m_micro
    }
    #[must_use]
    pub const fn epoch(&self) -> i64 {
        self.epoch
    }

    /// 模型是否配置了 service_tier 档位倍率（gateway 据此决定是否采集响应档位）。
    #[must_use]
    pub fn has_tiers(&self, model: &ModelCode) -> bool {
        self.tiers.contains_key(model)
    }

    /// 价簿里是否配了这个模型（不含用户级覆盖）。
    ///
    /// 修饰符变体定价用（§11.25）：`gpt-5@effort:high` 配了价就按变体收，没配就回退基座。
    /// 拿它先问一句，好过用 `resolve` 的 `UnknownModel` 错误当分支条件。
    #[must_use]
    pub fn has_model(&self, model: &ModelCode) -> bool {
        self.models.contains_key(model)
    }

    /// 本价簿是否认识该分组。
    ///
    /// 分组写进 `price_groups` 后要等下一次发布才进价簿；把用户放进一个价簿还不认识的分组，
    /// 他的每笔请求都会在 `resolve` 处撞 `UnknownGroup`（fail-closed 回 500）。管理端写入前
    /// 用它先问一句，把这类配置错误拦在写入这一步。
    #[must_use]
    pub fn has_group(&self, group: &GroupCode) -> bool {
        self.groups.contains_key(group)
    }

    /// 该分组在本价簿里的倍率；价簿还不认识它时为 None。
    #[must_use]
    pub fn group_ratio(&self, group: &GroupCode) -> Option<RatioFp> {
        self.groups.get(group).copied()
    }

    /// 是否存在启用的 volume 规则（gateway 据此决定是否读 `tok:{uid}:<yyyymm>`）。
    #[must_use]
    pub const fn has_volume_rules(&self) -> bool {
        (self.rule_flags & RULE_FLAG_VOLUME) != 0
    }

    /// 是否存在带消费额阈值的 volume 规则（gateway 据此决定是否读写
    /// `usd:{uid}:<yyyymm>`）。
    #[must_use]
    pub const fn has_spend_rules(&self) -> bool {
        (self.rule_flags & RULE_FLAG_SPEND) != 0
    }

    /// 是否存在启用的 surge 规则（gateway 据此决定是否读在途计数与阈值设置）。
    #[must_use]
    pub const fn has_surge_rules(&self) -> bool {
        (self.rule_flags & RULE_FLAG_SURGE) != 0
    }

    /// 档位倍率查询（未配置模型/档位名 → None，调用方按 1.0 处理）。
    /// OpenAI 2026-07-30 把 Priority 改名 Fast，请求两个名字都收，GPT-6 起响应报 `fast`：
    /// 两个名字是同一档，只配了其中一个也认（精确名优先）。
    #[must_use]
    pub fn tier_ratio(&self, model: &ModelCode, tier: &str) -> Option<RatioFp> {
        let ratios = self.tiers.get(model)?;
        let same_tier = match tier {
            "fast" => Some("priority"),
            "priority" => Some("fast"),
            _ => None,
        };
        ratios
            .get(tier)
            .or_else(|| same_tier.and_then(|name| ratios.get(name)))
            .copied()
    }

    pub(crate) fn resolve(
        &self,
        user: UserId,
        model: &ModelCode,
        group: &GroupCode,
    ) -> Result<ResolvedRate<'_>, PricingError> {
        let override_hit = if self.overrides.is_empty() {
            None
        } else {
            self.overrides.get(&user).and_then(|by_model| {
                // Variant-specific agreements win; otherwise inherit the base agreement (零分配 Borrow<str>).
                by_model.get(model.as_str()).or_else(|| {
                    model
                        .as_str()
                        .split_once('@')
                        .and_then(|(base, _)| by_model.get(base))
                })
            })
        };
        let (pricing, is_absolute) = match override_hit {
            Some((mode, is_abs)) => (mode, *is_abs),
            None => (
                self.models
                    .get(model.as_str())
                    .ok_or_else(|| PricingError::UnknownModel(model.to_string()))?,
                false,
            ),
        };
        let group_ratio = *self
            .groups
            .get(group.as_str())
            .ok_or_else(|| PricingError::UnknownGroup(group.to_string()))?;
        Ok(ResolvedRate {
            pricing,
            group_ratio,
            // Absolute overrides retain their USD price, independent of the site base.
            base_price_per_1m_micro: if is_absolute {
                BASE_PRICE_PER_1M_MICRO
            } else {
                self.base_price_per_1m_micro
            },
        })
    }

    pub(crate) fn rules(&self) -> &[PricingRule] {
        &self.rules
    }

    pub(crate) const fn has_bucketed_rules(&self) -> bool {
        (self.rule_flags & RULE_FLAG_BUCKETED) != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::{RuleKind, RuleScope};

    fn rule(code: &str, kind: RuleKind, priority: i32) -> PricingRule {
        PricingRule {
            code: code.to_owned(),
            kind,
            multiplier: RatioFp::ONE,
            scope: RuleScope::default(),
            priority,
            stacking: crate::rules::Stacking::Stackable,
            valid_from: None,
            valid_to: None,
        }
    }

    #[test]
    fn absolute_override_converts_to_ratios() -> Result<(), CompileError> {
        // GPT-4o：$2.5 / $10 per 1M → model_ratio 1.25，completion_ratio 4
        let mode = absolute_to_ratio(
            UserId::new(1),
            &ModelCode::from("gpt-4o"),
            AbsolutePriceSpec {
                input_per_1m: Money::from_micros(2_500_000),
                output_per_1m: Money::from_micros(10_000_000),
                cache_ratio: RatioFp::ONE,
                cache_write_ratio: RatioFp::ONE,
            },
            None,
        )?;
        let PricingMode::Ratio {
            model_ratio,
            completion_ratio,
            ..
        } = mode
        else {
            return Err(CompileError::InvalidAbsoluteOverride {
                user: 1,
                model: "gpt-4o".to_owned(),
                reason: "expected ratio mode",
            });
        };
        assert_eq!(model_ratio.as_scaled(), 1_250_000);
        assert_eq!(completion_ratio.as_scaled(), 4_000_000);
        Ok(())
    }

    #[test]
    fn compile_sorts_rules_by_kind_then_priority_then_code() -> Result<(), CompileError> {
        let source = PriceBookSource {
            epoch: 1,
            models: Vec::new(),
            groups: Vec::new(),
            overrides: Vec::new(),
            rules: vec![
                rule("z-surge", RuleKind::Surge, 0),
                rule("b-discount", RuleKind::Discount, 5),
                rule("a-discount", RuleKind::Discount, 5),
                rule(
                    "vol",
                    RuleKind::Volume {
                        min_monthly_tokens: 1,
                        min_monthly_spend_micro: 0,
                    },
                    9,
                ),
            ],
        };
        let book = compile(source)?;
        let codes: Vec<&str> = book.rules().iter().map(|r| r.code.as_str()).collect();
        assert_eq!(codes, ["vol", "a-discount", "b-discount", "z-surge"]);
        Ok(())
    }

    /// 触发输入门控：gateway 据此决定是否采集 volume/surge 输入，
    /// 误判为 false 会让规则静默失效，误判为 true 则给未用该能力的站点加热路径开销。
    #[test]
    fn compile_flags_rule_kinds_needing_runtime_inputs() -> Result<(), CompileError> {
        let empty = compile(PriceBookSource {
            epoch: 1,
            models: Vec::new(),
            groups: Vec::new(),
            overrides: Vec::new(),
            rules: vec![rule("d", RuleKind::Discount, 0)],
        })?;
        assert!(!empty.has_volume_rules(), "仅 discount 规则不需要月度计数");
        assert!(!empty.has_surge_rules());

        let both = compile(PriceBookSource {
            epoch: 1,
            models: Vec::new(),
            groups: Vec::new(),
            overrides: Vec::new(),
            rules: vec![
                rule(
                    "v",
                    RuleKind::Volume {
                        min_monthly_tokens: 1,
                        min_monthly_spend_micro: 0,
                    },
                    0,
                ),
                rule("s", RuleKind::Surge, 0),
            ],
        })?;
        assert!(both.has_volume_rules());
        assert!(both.has_surge_rules());
        assert!(
            !both.has_spend_rules(),
            "仅 token 阈值不该触发消费额计数采集"
        );

        let spend = compile(PriceBookSource {
            epoch: 1,
            models: Vec::new(),
            groups: Vec::new(),
            overrides: Vec::new(),
            rules: vec![rule(
                "sp",
                RuleKind::Volume {
                    min_monthly_tokens: 0,
                    min_monthly_spend_micro: 50_000_000,
                },
                0,
            )],
        })?;
        assert!(spend.has_volume_rules());
        assert!(spend.has_spend_rules());
        Ok(())
    }

    #[test]
    fn compile_rejects_duplicates() {
        let entry = ModelEntry {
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
        };
        let source = PriceBookSource {
            epoch: 1,
            models: vec![entry.clone(), entry],
            groups: Vec::new(),
            overrides: Vec::new(),
            rules: Vec::new(),
        };
        assert!(matches!(
            compile(source),
            Err(CompileError::DuplicateModel(_))
        ));
    }
    #[test]
    fn fast_and_priority_are_the_same_tier() {
        let ratio = |scaled| RatioFp::from_scaled(scaled).unwrap();
        let entry = |model: &str, tiers: &[(&str, i64)]| ModelEntry {
            model: ModelCode::from(model),
            pricing: PricingMode::PerCall {
                price: Money::from_micros(1),
            },
            tier_ratios: tiers
                .iter()
                .map(|(name, scaled)| ((*name).to_owned(), ratio(*scaled)))
                .collect(),
        };
        let book = compile(PriceBookSource {
            epoch: 1,
            models: vec![
                entry("old", &[("priority", 2_000_000), ("flex", 500_000)]),
                entry("new", &[("fast", 2_500_000)]),
                entry("both", &[("fast", 3_000_000), ("priority", 2_000_000)]),
            ],
            groups: Vec::new(),
            overrides: Vec::new(),
            rules: Vec::new(),
        })
        .unwrap();
        let tier = |model: &str, name: &str| {
            book.tier_ratio(&ModelCode::from(model), name)
                .map(RatioFp::as_scaled)
        };
        assert_eq!(tier("old", "fast"), Some(2_000_000));
        assert_eq!(tier("old", "priority"), Some(2_000_000));
        assert_eq!(tier("new", "priority"), Some(2_500_000));
        assert_eq!(tier("both", "fast"), Some(3_000_000), "精确名优先");
        assert_eq!(tier("both", "priority"), Some(2_000_000));
        assert_eq!(tier("old", "flex"), Some(500_000));
        assert_eq!(tier("new", "flex"), None);
        assert_eq!(tier("old", "default"), None);
    }

    #[test]
    fn variant_inherits_base_override_and_exact_override_wins() {
        let user = UserId::new(1);
        let base = ModelCode::from("model");
        let variant = ModelCode::from("model@effort:high");
        let group = GroupCode::from("default");
        let per_call = |micros| PricingMode::PerCall {
            price: Money::from_micros(micros),
        };
        let source = PriceBookSource {
            epoch: 1,
            models: vec![ModelEntry {
                model: variant.clone(),
                pricing: per_call(1000),
                tier_ratios: Vec::new(),
            }],
            groups: vec![GroupEntry {
                group: group.clone(),
                ratio: RatioFp::ONE,
            }],
            overrides: vec![OverrideEntry {
                user,
                model: base,
                spec: OverrideSpec::Ratio(per_call(400)),
            }],
            rules: Vec::new(),
        };
        let book = compile(source.clone()).unwrap();
        assert_eq!(
            *book.resolve(user, &variant, &group).unwrap().pricing,
            per_call(400)
        );
        let mut exact = source;
        exact.overrides.push(OverrideEntry {
            user,
            model: variant.clone(),
            spec: OverrideSpec::Ratio(per_call(250)),
        });
        assert_eq!(
            *compile(exact)
                .unwrap()
                .resolve(user, &variant, &group)
                .unwrap()
                .pricing,
            per_call(250)
        );
    }
}
