use crate::{UsageProbe, chat::cache_counter};
use serde_json::{Value, json};

fn read_u32_field(object: &Value, key: &str) -> Result<Option<u32>, ()> {
    let map = object.as_object().ok_or(())?;
    match map.get(key).filter(|v| !v.is_null()) {
        Some(value) => serde_json::from_value::<u32>(value.clone())
            .map(Some)
            .map_err(|_| ()),
        None => Ok(None),
    }
}

fn envelope_parts<'a>(
    raw: Option<Value>,
    timings: Option<&'a Value>,
    choice_usages: impl IntoIterator<Item = &'a Value>,
) -> Result<Option<UsageProbe>, ()> {
    let mut reads = Vec::new();
    for usage in choice_usages {
        if !usage.is_null()
            && let Some(read) = read_u32_field(usage, "cached_tokens")?
        {
            reads.push(Some(read));
        }
    }
    if let Some(timings) = timings.filter(|v| !v.is_null())
        && let Some(read) = read_u32_field(timings, "cache_n")?
    {
        reads.push(Some(read));
    }
    let read = cache_counter(&reads).map_err(|_| ())?;
    let raw = raw.filter(|v| !v.is_null());
    if raw.is_none() && read.is_none() {
        return Ok(None);
    }
    let mut raw = raw.unwrap_or_else(|| json!({}));
    if let Some(read) = read {
        let object = raw.as_object_mut().ok_or(())?;
        // Keep a root alias, allowing the common parser to compare it with
        // prompt details. Choice counters describe the request, not a sum of choices.
        if let Some(existing) = object.get("cached_tokens").filter(|v| !v.is_null()) {
            let existing: u32 = serde_json::from_value(existing.clone()).map_err(|_| ())?;
            if existing != read {
                return Err(());
            }
        }
        object.insert("cached_tokens".into(), json!(read));
    }
    Ok(Some(serde_json::from_value(raw).map_err(|_| ())?))
}

fn envelope(value: &Value) -> Result<Option<UsageProbe>, ()> {
    let choice_usages = value
        .get("choices")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|choice| choice.get("usage"));
    envelope_parts(
        value.get("usage").filter(|v| !v.is_null()).cloned(),
        value.get("timings"),
        choice_usages,
    )
}

/// Streaming fast-path counterpart of [`usage_from_chat`] for already-extracted
/// optional usage subtrees, avoiding a full-chunk `serde_json::Value` DOM.
#[must_use]
pub(crate) fn usage_from_chat_parts<'a>(
    raw: Option<Value>,
    timings: Option<&'a Value>,
    choice_usages: impl IntoIterator<Item = &'a Value>,
) -> Option<UsageProbe> {
    envelope_parts(raw, timings, choice_usages).unwrap_or_else(|()| Some(UsageProbe::invalid()))
}

/// Read Chat usage, including Kimi choice usage and llama.cpp timing counters.
/// Invalid reported counters remain invalid rather than falling back to estimates.
#[must_use]
pub fn usage_from_chat(value: &Value) -> Option<UsageProbe> {
    envelope(value).unwrap_or_else(|()| Some(UsageProbe::invalid()))
}

struct ChoiceUsage(Option<Value>);

impl<'de> serde::Deserialize<'de> for ChoiceUsage {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ChoiceVisitor;
        impl<'de> serde::de::Visitor<'de> for ChoiceVisitor {
            type Value = ChoiceUsage;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut usage = None;
                while let Some(key) = map.next_key::<crate::json_probe::BorrowedKey<'de>>()? {
                    if key.0.as_ref() == "usage" {
                        usage = Some(map.next_value::<Value>()?);
                    } else {
                        let _ = map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(ChoiceUsage(usage))
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(ChoiceUsage(None))
            }

            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ChoiceUsage(None))
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ChoiceUsage(None))
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ChoiceUsage(None))
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ChoiceUsage(None))
            }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(ChoiceUsage(None))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(ChoiceUsage(None))
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(ChoiceUsage(None))
            }
        }
        deserializer.deserialize_any(ChoiceVisitor)
    }
}

struct ChoicesUsage(Vec<Value>);

impl<'de> serde::Deserialize<'de> for ChoicesUsage {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ChoicesVisitor;
        impl<'de> serde::de::Visitor<'de> for ChoicesVisitor {
            type Value = ChoicesUsage;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                let mut usages = Vec::new();
                while let Some(ChoiceUsage(usage)) = seq.next_element::<ChoiceUsage>()? {
                    if let Some(u) = usage {
                        usages.push(u);
                    }
                }
                Ok(ChoicesUsage(usages))
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(ChoicesUsage(Vec::new()))
            }

            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ChoicesUsage(Vec::new()))
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ChoicesUsage(Vec::new()))
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ChoicesUsage(Vec::new()))
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ChoicesUsage(Vec::new()))
            }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(ChoicesUsage(Vec::new()))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(ChoicesUsage(Vec::new()))
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(ChoicesUsage(Vec::new()))
            }
        }
        deserializer.deserialize_any(ChoicesVisitor)
    }
}

#[derive(Default)]
struct ChatUsageEnvelope {
    usage: Option<Value>,
    timings: Option<Value>,
    choice_usages: Vec<Value>,
}

impl<'de> serde::Deserialize<'de> for ChatUsageEnvelope {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct EnvelopeVisitor;
        impl<'de> serde::de::Visitor<'de> for EnvelopeVisitor {
            type Value = ChatUsageEnvelope;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut out = ChatUsageEnvelope::default();
                while let Some(key) = map.next_key::<crate::json_probe::BorrowedKey<'de>>()? {
                    match key.0.as_ref() {
                        "usage" => out.usage = Some(map.next_value::<Value>()?),
                        "timings" => out.timings = Some(map.next_value::<Value>()?),
                        "choices" => out.choice_usages = map.next_value::<ChoicesUsage>()?.0,
                        _ => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                Ok(out)
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(ChatUsageEnvelope::default())
            }

            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ChatUsageEnvelope::default())
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ChatUsageEnvelope::default())
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ChatUsageEnvelope::default())
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ChatUsageEnvelope::default())
            }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(ChatUsageEnvelope::default())
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(ChatUsageEnvelope::default())
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(ChatUsageEnvelope::default())
            }
        }
        deserializer.deserialize_any(EnvelopeVisitor)
    }
}

/// 零 DOM 流式提取非流式响应中的 `usage` / `timings` / `choices[].usage`，
/// 用 `IgnoredAny` 跳过 `data[]`（embeddings 数十万浮点向量）与正文文本，避免构造整棵 `Value` 树。
#[must_use]
pub fn usage_from_chat_bytes(body: &[u8]) -> Option<UsageProbe> {
    let extracted = serde_json::from_slice::<ChatUsageEnvelope>(body).ok()?;
    usage_from_chat_parts(
        extracted.usage,
        extracted.timings.as_ref(),
        extracted.choice_usages.iter(),
    )
}
