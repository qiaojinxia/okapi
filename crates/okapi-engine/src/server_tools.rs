//! Request authorization and monetary bounds for native Anthropic tools.
//!
//! 已接受的风险（有意为之，2026-10-11 定）：OpenAI / Gemini 的内置工具（`web_search*`、
//! `file_search`、`code_interpreter`、`googleSearch` 等）不在这里识别，原样透传给上游，
//! 网关既不按 `max_uses` 限次，也不计量计费——上游按次收取的工具费由平台承担，只收 token 费。
//! 要收口得另立这些厂商的价格结构与用量解析（`ServerToolPrices` 目前只有 Anthropic 一种契约）。
use bytes::Bytes;
use okapi_domain::{AnthropicToolUsage, Money, ServerToolUsage};
use okapi_pricing::{
    AnthropicToolScope, CalcContext, PriceBook, PricingError, Quote, ServerToolPrices, ToolPrice,
    calculate, calculate_with_server_tool_default, calculate_with_server_tool_scope,
};
use okapi_providers::UpstreamError;
use serde_json::{Value, json};

/// A gateway policy, explicitly forwarded; not a provider default.
const DEFAULT_MAX_USES: u32 = 5;

#[derive(Clone, Default)]
pub struct ToolAdmission {
    tools: Vec<Value>,
    search: Option<u32>,
    fetch: Option<u32>,
    execution: bool,
    /// 模型没配工具价格：只许走订阅渠道，工具次数含在订阅里，按「已包含」计。
    subscription_only: bool,
    /// 入口原样的请求体，以及对它做出站校验的结果（用入口已解析好的值算，见 [`Self::remember_source`]）。
    /// 出站体就是这同一份字节时直接复用结果，不再把几百 KB 的正文整包解析一遍。
    source: Option<(Bytes, bool)>,
}

fn kind(tool: &Value) -> Result<Option<&'static str>, &'static str> {
    let Some(t) = tool.get("type").and_then(Value::as_str) else {
        return Ok(None);
    };
    let name = match t {
        "web_search_20250305" | "web_search_20260209" | "web_search_20260318" => "web_search",
        "web_fetch_20250910" | "web_fetch_20260209" | "web_fetch_20260309"
        | "web_fetch_20260318" => "web_fetch",
        "code_execution_20250522"
        | "code_execution_20250825"
        | "code_execution_20260120"
        | "code_execution_20260521" => "code_execution",
        t if ["web_search_", "web_fetch_", "code_execution_"]
            .iter()
            .any(|prefix| {
                t.strip_prefix(prefix)
                    .is_some_and(|date| date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()))
            }) =>
        {
            return Err("tools.type");
        }
        _ => return Ok(None),
    };
    if tool.get("name").and_then(Value::as_str) != Some(name) {
        return Err("tools.name");
    }
    Ok(Some(name))
}

fn build_error(param: &str) -> UpstreamError {
    UpstreamError::Build(param.to_owned())
}

impl ToolAdmission {
    #[cfg(test)]
    pub fn parse(body: &[u8]) -> Result<Self, &'static str> {
        let value: Value = serde_json::from_slice(body).map_err(|_| "tools")?;
        Self::from_value(&value)
    }

    /// 已解析好的请求体（`prepare_chat` 共用同一份，不再按字节重解析）。
    pub fn from_value(value: &Value) -> Result<Self, &'static str> {
        let mut plan = Self::default();
        for tool in value
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(name) = kind(tool)? else {
                continue;
            };
            if name == "code_execution" {
                if plan.execution {
                    return Err("tools.duplicate");
                }
                plan.execution = true;
                plan.tools.push(tool.clone());
                continue;
            }
            let cap = match tool.get("max_uses") {
                None => DEFAULT_MAX_USES,
                Some(n) => n
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|n| *n > 0 && i32::try_from(*n).is_ok())
                    .ok_or("tools.max_uses")?,
            };
            let axis = if name == "web_search" {
                &mut plan.search
            } else {
                &mut plan.fetch
            };
            if axis.replace(cap).is_some() {
                return Err("tools.duplicate");
            }
            let mut tool = tool.clone();
            tool["max_uses"] = json!(cap);
            plan.tools.push(tool);
        }
        // A Chat tool_choice=none disables native tools as well as ordinary functions.
        if value.get("tool_choice").and_then(Value::as_str) == Some("none") {
            return Ok(Self::default());
        }
        Ok(plan)
    }

    pub fn has_tools(&self) -> bool {
        !self.tools.is_empty()
    }

    /// 转换后由 [`Self::restore`] 原样装回上游体的原生工具类型：转换不会丢它们，
    /// 不该再算进 `tool_loss` 的「会丢的工具」。
    pub fn carried_types(&self) -> Vec<&str> {
        self.tools
            .iter()
            .filter_map(|t| t.get("type").and_then(Value::as_str))
            .collect()
    }

    pub fn estimated_usage(&self) -> Option<ServerToolUsage> {
        (self.search.is_some() || self.fetch.is_some()).then_some(ServerToolUsage::Anthropic(
            AnthropicToolUsage {
                web_search_requests: Some(self.search.unwrap_or(0)),
                web_fetch_requests: Some(self.fetch.unwrap_or(0)),
                code_execution_requests: None,
            },
        ))
    }

    /// Pre-check on an immutable `Value` before cloning a copy-on-write body.
    pub fn needs_restore(
        &self,
        current: &Value,
        dialect: okapi_providers::registry::Dialect,
    ) -> Result<bool, UpstreamError> {
        if self.has_tools() && dialect != okapi_providers::registry::Dialect::Anthropic {
            return Err(build_error("tools.provider"));
        }
        let mut has_native = false;
        if let Some(tools) = current.get("tools").and_then(Value::as_array) {
            for tool in tools {
                if kind(tool).map_err(build_error)?.is_some() {
                    has_native = true;
                }
            }
        }
        Ok(has_native || self.has_tools())
    }

    /// Mutate `value` in place to strip native tools and restore the admitted definitions.
    pub fn restore_value(
        &self,
        value: &mut Value,
        dialect: okapi_providers::registry::Dialect,
    ) -> Result<(), UpstreamError> {
        if self.has_tools() && dialect != okapi_providers::registry::Dialect::Anthropic {
            return Err(build_error("tools.provider"));
        }
        let mut ordinary = Vec::new();
        if let Some(tools) = value.get_mut("tools").and_then(Value::as_array_mut) {
            for tool in tools.drain(..) {
                if kind(&tool).map_err(build_error)?.is_none() {
                    ordinary.push(tool);
                }
            }
        }
        ordinary.extend(self.tools.iter().cloned());
        if ordinary.is_empty() {
            if let Some(map) = value.as_object_mut() {
                map.remove("tools");
            }
        } else {
            value["tools"] = Value::Array(ordinary);
        }
        Ok(())
    }

    /// Directional converters handle ordinary tools. Restore the authorized native
    /// definitions afterwards, without changing them into client function tools.
    #[cfg(test)]
    pub fn restore(
        &self,
        body: Bytes,
        dialect: okapi_providers::registry::Dialect,
    ) -> Result<Bytes, UpstreamError> {
        if self.has_tools() && dialect != okapi_providers::registry::Dialect::Anthropic {
            return Err(build_error("tools.provider"));
        }
        let mut value: Value = serde_json::from_slice(&body).map_err(|_| build_error("tools"))?;
        if !self.needs_restore(&value, dialect)? {
            return Ok(body);
        }
        self.restore_value(&mut value, dialect)?;
        serde_json::to_vec(&value)
            .map(Bytes::from)
            .map_err(|_| build_error("tools"))
    }

    /// Check a parsed outbound body after channel injection/stripping.
    pub fn verify_outbound_value(&self, value: &Value) -> Result<(), UpstreamError> {
        let mut native = Vec::new();
        for tool in value
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if kind(tool).map_err(build_error)?.is_some() {
                native.push(tool);
            }
        }
        if native != self.tools.iter().collect::<Vec<_>>() {
            return Err(build_error("tools.admission_changed"));
        }
        Ok(())
    }

    /// 记下入口原样的请求体，并用入口已解析好的值先做一遍出站校验：对同一份字节，
    /// 这与日后 [`Self::verify_outbound`] 重新解析再校验的结果完全相同。
    pub fn remember_source(&mut self, body: &Bytes, parsed: &Value) {
        self.source = Some((body.clone(), self.verify_outbound_value(parsed).is_ok()));
    }

    /// 同 [`Self::verify_outbound`]；出站体就是入口原样的那份字节（同一块内存、同样长）且当时校验通过时
    /// 直接放行。任何改写都会产生新的字节，不会误判成原样。
    pub fn verify_outbound_bytes(&self, body: &Bytes) -> Result<(), UpstreamError> {
        if let Some((source, true)) = &self.source
            && source.as_ptr() == body.as_ptr()
            && source.len() == body.len()
        {
            return Ok(());
        }
        self.verify_outbound(body)
    }

    /// Check the final body after channel injection/stripping. Missing max_uses
    /// must not be normalized back to our default here: it is no longer bounded.
    pub fn verify_outbound(&self, body: &[u8]) -> Result<(), UpstreamError> {
        if !self.has_tools()
            && memchr::memmem::find(body, b"\"tools\"").is_none()
            && memchr::memchr(b'\\', body).is_none()
        {
            return Ok(());
        }
        let value: Value = serde_json::from_slice(body).map_err(|_| build_error("tools"))?;
        self.verify_outbound_value(&value)
    }

    pub fn validate_usage(
        &self,
        prices: Option<ServerToolPrices>,
        observed: Option<ServerToolUsage>,
    ) -> Result<(), PricingError> {
        let counts = match observed {
            Some(ServerToolUsage::Anthropic(u)) => u,
            None => AnthropicToolUsage::default(),
        };
        let prices = prices.map(|ServerToolPrices::AnthropicServerToolUseV1(p)| p);
        for (cap, count, price) in [
            (
                self.search,
                counts.web_search_requests,
                prices.map(|p| p.web_search),
            ),
            (
                self.fetch,
                counts.web_fetch_requests,
                prices.map(|p| p.web_fetch),
            ),
        ] {
            if let Some(cap) = cap {
                if count.is_some_and(|n| n > cap) {
                    return Err(PricingError::InvalidServerToolAdmission(
                        "max_uses_exceeded",
                    ));
                }
                if count.is_none()
                    && matches!(price, Some(ToolPrice::Additional { price_per_request_micro }) if !price_per_request_micro.is_zero())
                {
                    return Err(PricingError::MissingServerToolUsage);
                }
            } else if prices.is_some() && count.is_some_and(|n| n > 0) {
                return Err(PricingError::InvalidServerToolAdmission(
                    "undeclared_tool_usage",
                ));
            }
        }
        Ok(())
    }

    /// 准入时按请求模型定下计价方式。声明了原生工具、模型却没配工具价格：上游按次计费的搜索
    /// 不能白送，所以只许走订阅渠道（次数含在订阅里，Anthropic 不另收），按「已包含」计；
    /// 没有可用订阅渠道时选渠道那一步回 `SERVER_TOOL_UNPRICED`。只在准入调用：结算沿用准入时
    /// 冻结的价簿和这个决定，响应模型缺工具价格仍按既有规则拒绝改价并退款。
    pub fn admit(&mut self, book: &PriceBook, model: &okapi_domain::ModelCode) {
        self.subscription_only = self.has_tools() && book.server_tool_prices(model).is_none();
    }

    pub fn subscription_only(&self) -> bool {
        self.subscription_only
    }

    /// 兜底链上的备选模型能不能接这次请求：请求模型配了工具价格时，备选也得配
    /// （不然换了模型就白送）；只走订阅时备选同样按「已包含」计。
    pub fn allows_fallback(&self, book: &PriceBook, model: &okapi_domain::ModelCode) -> bool {
        !self.has_tools() || self.subscription_only || book.server_tool_prices(model).is_some()
    }

    /// 实际生效的工具价格：价簿配了以价簿为准，只走订阅时缺省按「已包含」。
    pub fn prices(
        &self,
        book: &PriceBook,
        model: &okapi_domain::ModelCode,
    ) -> Option<ServerToolPrices> {
        book.server_tool_prices(model)
            .or(self.subscription_only.then_some(ServerToolPrices::INCLUDED))
    }

    pub fn quote(
        &self,
        book: &PriceBook,
        calc: &CalcContext,
        usage: okapi_domain::TokenUsage,
    ) -> Result<Quote, PricingError> {
        let scope = AnthropicToolScope {
            web_search: self.search.is_some(),
            web_fetch: self.fetch.is_some(),
        };
        if self.subscription_only {
            calculate_with_server_tool_default(book, calc, usage, scope, ServerToolPrices::INCLUDED)
        } else if self.has_tools() || book.server_tool_prices(&calc.model).is_some() {
            calculate_with_server_tool_scope(book, calc, usage, scope)
        } else {
            calculate(book, calc, usage)
        }
    }

    pub fn snapshot(&self, reserved_amount: Money) -> Value {
        json!({"tools":self.tools,"reserved_amount_micro":reserved_amount})
    }

    /// Counts do not provide billed duration, organization allowance or inclusion.
    /// Keep known search/fetch fees without claiming they cover the whole cost.
    pub fn cost_coverage(&self, observed: Option<ServerToolUsage>) -> Option<Value> {
        let count = observed.and_then(|ServerToolUsage::Anthropic(u)| u.code_execution_requests);
        (self.execution || count.is_some_and(|n| n > 0)).then(|| {
            json!({
                "version":1,"source":"anthropic_native_tool_usage","complete":false,
                "reason":"container_duration_price_contract_unavailable","provider":"anthropic",
                "tool":"code_execution","billing_unit":"container_duration",
                "requested":self.execution,"observed_requests":count
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use okapi_pricing::AnthropicToolPrices;

    fn plan(tool: &Value) -> ToolAdmission {
        ToolAdmission::parse(&serde_json::to_vec(&json!({"tools":[tool]})).unwrap()).unwrap()
    }
    fn paid() -> ServerToolPrices {
        ServerToolPrices::AnthropicServerToolUseV1(AnthropicToolPrices {
            web_search: ToolPrice::Additional {
                price_per_request_micro: Money::from_micros(10000),
            },
            web_fetch: ToolPrice::Included {},
        })
    }

    #[test]
    fn execution_native_definitions_are_protected_without_fabricated_caps_or_counts() {
        for version in ["20250522", "20250825", "20260120", "20260521"] {
            let tool = json!({"type":format!("code_execution_{version}"),"name":"code_execution"});
            let p = plan(&tool);
            assert!(p.has_tools());
            assert!(p.estimated_usage().is_none());
            let restored = p
                .restore(
                    Bytes::from_static(b"{}"),
                    okapi_providers::registry::Dialect::Anthropic,
                )
                .unwrap();
            p.verify_outbound(&restored).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&restored).unwrap()["tools"],
                json!([tool])
            );
            assert!(
                p.restore(
                    Bytes::from_static(b"{}"),
                    okapi_providers::registry::Dialect::OpenAi
                )
                .is_err()
            );
            assert!(p.verify_outbound(b"{}").is_err());
            for count in [None, Some(0), Some(2)] {
                let coverage = p
                    .cost_coverage(Some(ServerToolUsage::Anthropic(AnthropicToolUsage {
                        code_execution_requests: count,
                        ..AnthropicToolUsage::default()
                    })))
                    .unwrap();
                assert_eq!(coverage["observed_requests"], json!(count));
                assert_eq!(coverage["complete"], false);
                assert_eq!(coverage["requested"], true);
            }
            let body = json!({"tools":[tool,tool]});
            assert!(ToolAdmission::parse(&serde_json::to_vec(&body).unwrap()).is_err());
        }
        for tool in [
            json!({"name":"code_execution","input_schema":{}}),
            json!({"type":"function","function":{"name":"code_execution"}}),
        ] {
            let p = plan(&tool);
            assert!(!p.has_tools());
            assert!(p.cost_coverage(None).is_none());
        }
        for count in [None, Some(0), Some(1)] {
            let coverage = ToolAdmission::default().cost_coverage(Some(
                ServerToolUsage::Anthropic(AnthropicToolUsage {
                    code_execution_requests: count,
                    ..AnthropicToolUsage::default()
                }),
            ));
            assert_eq!(coverage.is_some(), count == Some(1));
        }
    }

    #[test]
    fn native_declarations_are_bounded_without_inventing_function_authorization() {
        let p = plan(
            &json!({"type":"web_search_20250305","name":"web_search","allowed_domains":["example.org"]}),
        );
        assert_eq!(p.search, Some(5));
        let b = p
            .restore(
                Bytes::from_static(
                    br#"{"messages":[],"tools":[{"name":"local","input_schema":{}}]}"#,
                ),
                okapi_providers::registry::Dialect::Anthropic,
            )
            .unwrap();
        p.verify_outbound(&b).unwrap();
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!(v["tools"][1]["max_uses"], 5);
        assert_eq!(v["tools"][1]["allowed_domains"], json!(["example.org"]));
        assert!(
            p.restore(
                Bytes::from_static(b"{}"),
                okapi_providers::registry::Dialect::OpenAi
            )
            .is_err()
        );
        assert!(!plan(&json!({"type":"function","function":{"name":"web_search"}})).has_tools());
        assert!(!plan(&json!({"name":"web_search","input_schema":{"type":"object"}})).has_tools());
    }

    /// 已接受的风险：其他厂商的内置工具有意透传、不限次、不计费（见模块注释）。
    /// 这条测试同时钉住两件事：不会被错当成 Anthropic 工具去限次计价，也不会被改写或丢弃。
    #[test]
    fn other_provider_builtin_tools_pass_through_unmetered_by_design() {
        for tool in [
            json!({"type":"web_search"}),
            json!({"type":"web_search_preview"}),
            json!({"type":"web_search_preview_2025_03_11"}),
            json!({"type":"file_search"}),
            json!({"googleSearch":{}}),
        ] {
            let p = plan(&tool);
            assert!(!p.has_tools());
            let body = Bytes::from(serde_json::to_vec(&json!({"tools":[tool]})).unwrap());
            assert_eq!(
                p.restore(body.clone(), okapi_providers::registry::Dialect::OpenAi)
                    .unwrap(),
                body
            );
        }
    }

    /// 出站体就是入口原样那份字节时复用入口的校验结果；结果必须与重新解析校验逐一相同。
    #[test]
    fn verbatim_outbound_reuses_the_entry_verification() {
        let check = |body: Value| {
            let bytes = Bytes::from(serde_json::to_vec(&body).unwrap());
            let mut admission = ToolAdmission::from_value(&body).unwrap();
            admission.remember_source(&bytes, &body);
            let copy = Bytes::from(bytes.to_vec());
            (
                admission.verify_outbound_bytes(&bytes).is_ok(),
                admission.verify_outbound_bytes(&copy).is_ok(),
                admission.verify_outbound(&bytes).is_ok(),
            )
        };
        // 带 max_uses 的原生工具：原样字节与改写后的副本都通过
        let explicit = json!({"tools":[{"type":"web_search_20250305","name":"web_search","max_uses":3}],
            "messages":[{"role":"user","content":"a \\ backslash"}]});
        assert_eq!(check(explicit), (true, true, true));
        // 没写 max_uses：准入补了缺省值，原样字节对不上（与原先重新解析校验同样报错）
        let implicit = json!({"tools":[{"type":"web_search_20250305","name":"web_search"}]});
        assert_eq!(check(implicit), (false, false, false));
        // tool_choice=none 时准入里没有原生工具，原样带着的原生工具同样报错
        let none = json!({"tool_choice":"none","tools":[{"type":"web_search_20250305","name":"web_search","max_uses":3}]});
        assert_eq!(check(none), (false, false, false));
        // 只有普通函数工具：通过
        let plain = json!({"tools":[{"name":"read","input_schema":{"type":"object"}}]});
        assert_eq!(check(plain), (true, true, true));
    }

    #[test]
    fn malformed_or_repeated_native_definitions_are_rejected() {
        for n in [
            json!(0),
            json!(-1),
            json!("2"),
            json!(null),
            json!(2_147_483_648_u64),
        ] {
            let v =
                json!({"tools":[{"type":"web_search_20250305","name":"web_search","max_uses":n}]});
            assert_eq!(
                ToolAdmission::parse(&serde_json::to_vec(&v).unwrap()).err(),
                Some("tools.max_uses")
            );
        }
        for tool in [
            json!({"type":"web_search_20990101","name":"web_search"}),
            json!({"type":"web_search_20250305","name":"local"}),
        ] {
            assert!(
                ToolAdmission::parse(&serde_json::to_vec(&json!({"tools":[tool]})).unwrap())
                    .is_err()
            );
        }
        let t = json!({"type":"web_search_20250305","name":"web_search"});
        assert_eq!(
            ToolAdmission::parse(&serde_json::to_vec(&json!({"tools":[t,t]})).unwrap()).err(),
            Some("tools.duplicate")
        );
    }

    #[test]
    fn channel_mutation_cannot_remove_or_raise_the_forwarded_cap() {
        let p = plan(&json!({"type":"web_search_20250305","name":"web_search","max_uses":2}));
        for tools in [
            json!([]),
            json!([{"type":"web_search_20250305","name":"web_search"}]),
            json!([{"type":"web_search_20250305","name":"web_search","max_uses":3}]),
        ] {
            assert!(
                p.verify_outbound(&serde_json::to_vec(&json!({"tools":tools})).unwrap())
                    .is_err()
            );
        }
    }

    #[test]
    fn missing_whole_usage_or_over_cap_is_not_an_observed_zero() {
        let p = plan(&json!({"type":"web_search_20250305","name":"web_search","max_uses":2}));
        assert!(p.validate_usage(Some(paid()), None).is_err());
        for count in [0, 2, 3] {
            let u = Some(ServerToolUsage::Anthropic(AnthropicToolUsage {
                web_search_requests: Some(count),
                web_fetch_requests: None,
                code_execution_requests: None,
            }));
            assert_eq!(p.validate_usage(Some(paid()), u).is_ok(), count <= 2);
            assert_eq!(
                ToolAdmission::default()
                    .validate_usage(Some(paid()), u)
                    .is_ok(),
                count == 0
            );
        }
        // Legacy unpriced quantities stay captured as unknown monetary components.
        assert!(
            ToolAdmission::default()
                .validate_usage(
                    None,
                    Some(ServerToolUsage::Anthropic(AnthropicToolUsage {
                        web_search_requests: Some(9),
                        web_fetch_requests: None,
                        code_execution_requests: None
                    }))
                )
                .is_ok()
        );
    }
}
