use super::{AppError, hash_json};
use bytes::Bytes;
use okapi_providers::{batch::MAX_INPUT_BYTES, image_store::fetch::content_type};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::io::Read as _;
use uuid::Uuid;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    pub model: String,
    #[serde(default)]
    pub task_name: String,
    #[serde(default)]
    pub parent_batch_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    pub items: Vec<Item>,
    #[serde(default)]
    pub aspect_ratio: Option<String>,
    #[serde(default)]
    pub image_size: Option<String>,
    #[serde(default)]
    pub response_mime_type: Option<String>,
    #[serde(default)]
    pub metadata: BTreeMap<String, String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Item {
    pub custom_id: String,
    pub prompt: String,
    #[serde(default = "one")]
    pub output_count: u32,
    #[serde(default)]
    pub reference_images: Vec<Reference>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Reference {
    #[serde(default)]
    id: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
    mime_type: String,
    data: String,
}
const fn one() -> u32 {
    1
}
fn invalid(field: &'static str) -> AppError {
    AppError::bad_request().with_param(field)
}
impl Input {
    pub fn read(bytes: &[u8]) -> Result<(Self, u32, String), AppError> {
        let input: Self = serde_json::from_slice(bytes).map_err(|_| invalid("body"))?;
        if input.model.trim().is_empty()
            || input.model.len() > 128
            || input.task_name.len() > 256
            || input.task_name.chars().any(char::is_control)
            || input.items.is_empty()
            || input.items.len() > 200
            || input.provider.as_deref().is_some_and(|p| {
                okapi_providers::registry::lookup(p).is_none_or(|adapter| {
                    !adapter.serves(okapi_providers::registry::MediaSurface::ImageBatches)
                })
            })
        {
            return Err(invalid("batch_request"));
        }
        if input.aspect_ratio.as_deref().is_some_and(|v| {
            !matches!(
                v,
                "1:1"
                    | "1:4"
                    | "1:8"
                    | "2:3"
                    | "3:2"
                    | "3:4"
                    | "4:1"
                    | "4:3"
                    | "4:5"
                    | "5:4"
                    | "8:1"
                    | "9:16"
                    | "16:9"
                    | "21:9"
            )
        }) || input
            .image_size
            .as_deref()
            .is_some_and(|v| !matches!(v, "512" | "1K" | "2K" | "4K"))
        {
            return Err(invalid("image_config"));
        }
        // GenerateContent's imageConfig has no output MIME switch. Do not silently ignore one.
        if input
            .response_mime_type
            .as_deref()
            .is_some_and(|v| v != "image/png")
        {
            return Err(invalid("response_mime_type"));
        }
        if input.metadata.len() > 32
            || input
                .metadata
                .iter()
                .any(|(k, v)| k.len() > 128 || v.len() > 1024)
        {
            return Err(invalid("metadata"));
        }
        let mut ids = HashSet::new();
        let mut units = 0_u32;
        let mut references = 0_usize;
        for item in &input.items {
            if item.custom_id.is_empty()
                || item.custom_id.len() > 128
                || item.custom_id.chars().any(char::is_control)
                || !ids.insert(&item.custom_id)
                || item.prompt.trim().is_empty()
                || item.prompt.chars().count() > 8000
                || !(1..=4).contains(&item.output_count)
            {
                return Err(invalid("items"));
            }
            units = units
                .checked_add(item.output_count)
                .ok_or_else(|| invalid("output_count"))?;
            references = references
                .checked_add(item.reference_images.len())
                .ok_or_else(|| invalid("reference_images"))?;
            for reference in &item.reference_images {
                reference.validate()?;
            }
        }
        if units > 200 || references > 1000 {
            return Err(invalid("batch_capacity"));
        }
        let digest = hash_json(&input).map_err(|_| invalid("body"))?;
        Ok((input, units, digest))
    }
    pub fn jsonl(&self, id: Uuid) -> Result<Bytes, AppError> {
        self.jsonl_bounded(id, MAX_INPUT_BYTES)
    }
    fn jsonl_bounded(&self, id: Uuid, limit: usize) -> Result<Bytes, AppError> {
        const RESPONSE_MODALITIES: [&str; 2] = ["TEXT", "IMAGE"];
        let image_config =
            (self.aspect_ratio.is_some() || self.image_size.is_some()).then_some(ImageConfig {
                aspect_ratio: self.aspect_ratio.as_deref(),
                image_size: self.image_size.as_deref(),
            });
        let generation_config = GenerationConfig {
            response_modalities: &RESPONSE_MODALITIES,
            image_config,
        };
        let mut bytes = Vec::new();
        let mut slot = 0_u32;
        let mut parts = Vec::new();
        for item in &self.items {
            parts.clear();
            parts.reserve(1 + item.reference_images.len());
            parts.push(ContentPart::Text { text: &item.prompt });
            for reference in &item.reference_images {
                parts.push(ContentPart::Inline {
                    inline_data: InlineData {
                        mime_type: &reference.mime_type,
                        data: &reference.data,
                    },
                });
            }
            let contents = [ContentItem {
                role: "user",
                parts: &parts,
            }];
            let request = GenerateContentRequest {
                contents: &contents,
                generation_config: &generation_config,
            };
            for _ in 0..item.output_count {
                // Serialize one slot at a time directly from borrowed references,
                // avoiding cloning up to 10 MiB base64 payloads into intermediate DOM trees.
                let mut writer = Bounded {
                    bytes: &mut bytes,
                    limit,
                };
                serde_json::to_writer(
                    &mut writer,
                    &JsonlRow {
                        key: slot_key(id, slot),
                        request: &request,
                    },
                )
                .map_err(|_| invalid("batch_input_size"))?;
                std::io::Write::write_all(&mut writer, b"\n")
                    .map_err(|_| invalid("batch_input_size"))?;
                slot = slot.checked_add(1).ok_or_else(|| invalid("output_count"))?;
            }
        }
        Ok(bytes.into())
    }
}

#[derive(Serialize)]
struct JsonlRow<'a> {
    key: String,
    request: &'a GenerateContentRequest<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerateContentRequest<'a> {
    contents: &'a [ContentItem<'a>],
    generation_config: &'a GenerationConfig<'a>,
}

#[derive(Serialize)]
struct ContentItem<'a> {
    role: &'static str,
    parts: &'a [ContentPart<'a>],
}

#[derive(Serialize)]
#[serde(untagged)]
enum ContentPart<'a> {
    Text {
        text: &'a str,
    },
    Inline {
        #[serde(rename = "inlineData")]
        inline_data: InlineData<'a>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InlineData<'a> {
    mime_type: &'a str,
    data: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerationConfig<'a> {
    response_modalities: &'a [&'static str],
    #[serde(skip_serializing_if = "Option::is_none")]
    image_config: Option<ImageConfig<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageConfig<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    aspect_ratio: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_size: Option<&'a str>,
}
struct Bounded<'a> {
    bytes: &'a mut Vec<u8>,
    limit: usize,
}
impl std::io::Write for Bounded<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > self.limit.saturating_sub(self.bytes.len()) {
            return Err(std::io::Error::other("batch_input_size"));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Reference {
    fn validate(&self) -> Result<(), AppError> {
        if self.id.as_ref().is_some_and(|s| s.len() > 128)
            || self
                .kind
                .as_deref()
                .is_some_and(|s| !matches!(s, "base64" | "inline"))
            || self.data.len() > 14 * 1024 * 1024
            || !matches!(
                self.mime_type.as_str(),
                "image/png" | "image/jpeg" | "image/webp"
            )
        {
            return Err(invalid("reference_images"));
        }
        let mut decoder = base64::read::DecoderReader::new(
            self.data.as_bytes(),
            &base64::prelude::BASE64_STANDARD,
        );
        let mut header = [0_u8; 16];
        let mut header_len = 0_usize;
        let mut total = 0_usize;
        let mut scratch = [0_u8; 8192];
        loop {
            let n = decoder
                .read(&mut scratch)
                .map_err(|_| invalid("reference_images"))?;
            if n == 0 {
                break;
            }
            if header_len < header.len() {
                let take = (header.len() - header_len).min(n);
                header[header_len..header_len + take].copy_from_slice(&scratch[..take]);
                header_len += take;
            }
            total = total.saturating_add(n);
            if total > 10 * 1024 * 1024 {
                return Err(invalid("reference_images"));
            }
        }
        if content_type(&header[..header_len]) != Some(self.mime_type.as_str()) {
            return Err(invalid("reference_images"));
        }
        Ok(())
    }
}
pub(super) fn slot_key(id: Uuid, slot: u32) -> String {
    format!("{}:{slot}", id.simple())
}
pub(super) fn slot_from_key(id: Uuid, key: &str, count: i32) -> Result<u32, AppError> {
    let suffix = key
        .strip_prefix(&format!("{}:", id.simple()))
        .ok_or_else(|| invalid("batch_result_key"))?;
    let slot = suffix
        .parse::<u32>()
        .map_err(|_| invalid("batch_result_key"))?;
    if slot.to_string() != suffix || i64::from(slot) >= i64::from(count) {
        return Err(invalid("batch_result_key"));
    }
    Ok(slot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use serde_json::{Value, json};
    #[test]
    fn expanded_inputs_are_bounded_and_preserve_each_slot_configuration() {
        let (input,_,_)=Input::read(&serde_json::to_vec(&json!({"model":"image","aspect_ratio":"16:9","image_size":"2K","items":[{"custom_id":"one","prompt":"x".repeat(1000),"output_count":4}]})).unwrap()).unwrap();
        assert_eq!(
            input
                .jsonl_bounded(Uuid::nil(), 1500)
                .unwrap_err()
                .param
                .as_deref(),
            Some("batch_input_size")
        );
        let bytes = input.jsonl(Uuid::nil()).unwrap();
        let rows: Vec<Value> = std::str::from_utf8(&bytes)
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(rows.len(), 4);
        for (index, row) in rows.iter().enumerate() {
            assert_eq!(
                row["key"],
                slot_key(Uuid::nil(), u32::try_from(index).unwrap())
            );
            assert_eq!(
                row["request"]["generationConfig"]["imageConfig"],
                json!({"aspectRatio":"16:9","imageSize":"2K"})
            );
        }
    }

    #[test]
    fn reference_validate_streams_base64_and_checks_magic_and_cap() {
        let png = base64::prelude::BASE64_STANDARD.encode(b"\x89PNG\r\n\x1a\nrest");
        let ok_ref = Reference {
            id: None,
            kind: Some("base64".into()),
            mime_type: "image/png".into(),
            data: png.clone(),
        };
        assert!(ok_ref.validate().is_ok());

        let wrong_mime = Reference {
            id: None,
            kind: None,
            mime_type: "image/jpeg".into(),
            data: png,
        };
        assert!(wrong_mime.validate().is_err());

        let bad_b64 = Reference {
            id: None,
            kind: None,
            mime_type: "image/png".into(),
            data: "!!!not-base64!!!".into(),
        };
        assert!(bad_b64.validate().is_err());
    }
}
