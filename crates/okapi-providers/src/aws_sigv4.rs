//! AWS Signature Version 4（IMPLEMENTATION §11.35，Bedrock 上游用）。
//!
//! 单块载荷、路径段 RFC 3986 编码、签 host / x-amz-date 与调用方给的头。
//! S3 使用已编码的原始路径；其它服务再次编码。不做流式分块签名。
//! 纯函数，时间戳由调用方传入以便测试。

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

/// 静态 AWS 凭证。渠道凭证串 `ACCESS_KEY_ID:SECRET[:SESSION_TOKEN]` 解析而来。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AwsCredentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
}

impl AwsCredentials {
    /// 形态判定：第一段是 16–128 位大写字母数字（AKIA… / ASIA…）且带 `:` 分隔的才当 SigV4 凭证；
    /// 其它形态（Bedrock API key 是 base64 样式，不含 `:`）交给调用方按 Bearer 处理。
    #[must_use]
    pub fn parse(credential: &str) -> Option<Self> {
        let mut parts = credential.trim().splitn(3, ':');
        let access_key_id = parts.next()?;
        let secret_access_key = parts.next()?;
        let looks_like_key_id = (16..=128).contains(&access_key_id.len())
            && access_key_id
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
        if !looks_like_key_id || secret_access_key.is_empty() {
            return None;
        }
        Some(Self {
            access_key_id: access_key_id.to_owned(),
            secret_access_key: secret_access_key.to_owned(),
            session_token: parts.next().filter(|t| !t.is_empty()).map(str::to_owned),
        })
    }
}

/// 一次签名的输入。`headers` 是除 host / x-amz-date（自动加入）外要参与签名的头，
/// 调用方必须把它们原样设到真实请求上。
pub struct SignParams<'a> {
    pub method: &'a str,
    pub url: &'a reqwest::Url,
    pub region: &'a str,
    pub service: &'a str,
    pub headers: &'a [(&'a str, &'a str)],
    /// 载荷 SHA-256 十六进制（空载荷也要算）。
    pub payload_hash: &'a str,
    pub timestamp: chrono::DateTime<chrono::Utc>,
}

/// 计算签名，返回要设到请求上的头：`x-amz-date`、`authorization`，有会话令牌时再加
/// `x-amz-security-token`（同样参与签名）。
#[must_use]
pub fn sign(creds: &AwsCredentials, p: &SignParams<'_>) -> Vec<(String, String)> {
    let amz_date = p.timestamp.format("%Y%m%dT%H%M%SZ").to_string();
    let date = p.timestamp.format("%Y%m%d").to_string();

    let mut headers: Vec<(String, String)> = p
        .headers
        .iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), normalize_header_value(v)))
        .collect();
    headers.push(("host".to_owned(), host_header(p.url)));
    headers.push(("x-amz-date".to_owned(), amz_date.clone()));
    if let Some(token) = &creds.session_token {
        headers.push(("x-amz-security-token".to_owned(), token.clone()));
    }
    headers.sort();
    headers.dedup_by(|a, b| a.0 == b.0);

    let canonical_headers = headers.iter().fold(String::new(), |mut acc, (k, v)| {
        use std::fmt::Write as _;
        let _ = writeln!(acc, "{k}:{v}");
        acc
    });
    let signed_headers = headers
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(";");
    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        p.method.to_ascii_uppercase(),
        if p.service == "s3" {
            p.url.path().to_owned()
        } else {
            canonical_uri(p.url)
        },
        canonical_query(p.url),
        canonical_headers,
        signed_headers,
        p.payload_hash
    );
    let scope = format!("{date}/{}/{}/aws4_request", p.region, p.service);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        hex::encode(Sha256::digest(canonical_request.as_bytes()))
    );
    let signing_key = cached_signing_key(&creds.secret_access_key, &date, p.region, p.service);
    let signature = hex::encode(hmac_array(&signing_key, string_to_sign.as_bytes()));

    let mut out = vec![
        ("x-amz-date".to_owned(), amz_date),
        (
            "authorization".to_owned(),
            format!(
                "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
                creds.access_key_id
            ),
        ),
    ];
    if let Some(token) = &creds.session_token {
        out.push(("x-amz-security-token".to_owned(), token.clone()));
    }
    out
}

/// 载荷哈希（十六进制小写）。
#[must_use]
pub fn payload_hash(payload: &[u8]) -> String {
    hex::encode(Sha256::digest(payload))
}

/// `kSigning = HMAC(HMAC(HMAC(HMAC("AWS4"+secret, date), region), service), "aws4_request")`。
#[must_use]
pub fn derive_signing_key(secret: &str, date: &str, region: &str, service: &str) -> Vec<u8> {
    derive_signing_key_array(secret, date, region, service).to_vec()
}

fn derive_signing_key_array(secret: &str, date: &str, region: &str, service: &str) -> [u8; 32] {
    let mut initial = Vec::with_capacity(4 + secret.len());
    initial.extend_from_slice(b"AWS4");
    initial.extend_from_slice(secret.as_bytes());
    let k_date = hmac_array(&initial, date.as_bytes());
    let k_region = hmac_array(&k_date, region.as_bytes());
    let k_service = hmac_array(&k_region, service.as_bytes());
    hmac_array(&k_service, b"aws4_request")
}

/// 按 `(secret, date, region, service)` 的 SHA-256 指纹缓存日级 SigV4 派生密钥，
/// 避免每次 Bedrock 请求重算 4 次 HMAC-SHA256 与 5 次堆分配。
fn cached_signing_key(secret: &str, date: &str, region: &str, service: &str) -> [u8; 32] {
    use std::collections::HashMap;
    use std::sync::{LazyLock, RwLock};
    const CAP: usize = 64;
    static CACHE: LazyLock<RwLock<HashMap<[u8; 32], [u8; 32]>>> =
        LazyLock::new(|| RwLock::new(HashMap::new()));

    let mut hasher = Sha256::new();
    hasher.update(secret.as_bytes());
    hasher.update(b"\0");
    hasher.update(date.as_bytes());
    hasher.update(b"\0");
    hasher.update(region.as_bytes());
    hasher.update(b"\0");
    hasher.update(service.as_bytes());
    let fingerprint: [u8; 32] = hasher.finalize().into();

    if let Some(&hit) = CACHE
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&fingerprint)
    {
        return hit;
    }
    let derived = derive_signing_key_array(secret, date, region, service);
    let mut guard = CACHE
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if guard.len() >= CAP {
        guard.clear();
    }
    guard.insert(fingerprint, derived);
    derived
}

fn hmac_array(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC 接受任意长度密钥，构造不会失败");
    mac.update(data);
    mac.finalize().into_bytes().into()
}

/// RFC 3986 非保留字符不编，其余按字节 `%XX`（大写）。
#[must_use]
pub fn uri_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(char::from(byte));
            }
            _ => {
                use std::fmt::Write as _;
                let _ = write!(out, "%{byte:02X}");
            }
        }
    }
    out
}

/// 规范 URI：请求路径已由调用方按段编码过一次（`uri_encode`），非 S3 服务的规范要求在此之上
/// **再编码一次**（`%3A` → `%253A`，`/` 分隔符保留）——AWS 文档「Each path segment must be
/// URI-encoded twice (except for Amazon S3)」，botocore / JS / Go SDK 同此。空路径为 `/`。
fn canonical_uri(url: &reqwest::Url) -> String {
    let path = url.path();
    if path.is_empty() {
        return "/".to_owned();
    }
    path.split('/')
        .map(uri_encode)
        .collect::<Vec<_>>()
        .join("/")
}

/// 规范查询串：键值各自编码后按键（再按值）排序，`&` 连接；无查询串为空行。
fn canonical_query(url: &reqwest::Url) -> String {
    let mut pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (uri_encode(&k), uri_encode(&v)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// host 头与 reqwest 实际发出的一致：非默认端口带端口。
fn host_header(url: &reqwest::Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    }
}

/// 头值：去首尾空白，连续空白压成一个空格（SigV4 规范要求）。
fn normalize_header_value(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";

    /// Independent AWS S3 examples, including a key that must not be double encoded.
    /// https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html
    #[test]
    fn s3_signatures_match_official_get_and_encoded_put_vectors() {
        let creds = AwsCredentials {
            access_key_id: "AKIAIOSFODNN7EXAMPLE".into(),
            secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into(),
            session_token: None,
        };
        let timestamp = chrono::DateTime::parse_from_rfc3339("2013-05-24T00:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let empty = payload_hash(b"");
        let get = sign(
            &creds,
            &SignParams {
                method: "GET",
                url: &reqwest::Url::parse("https://examplebucket.s3.amazonaws.com/test.txt")
                    .unwrap(),
                region: "us-east-1",
                service: "s3",
                headers: &[("range", "bytes=0-9"), ("x-amz-content-sha256", &empty)],
                payload_hash: &empty,
                timestamp,
            },
        );
        assert!(
            get.iter()
                .find(|(k, _)| k == "authorization")
                .unwrap()
                .1
                .ends_with(
                    "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
                )
        );
        let hash = "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072";
        let put = sign(
            &creds,
            &SignParams {
                method: "PUT",
                url: &reqwest::Url::parse(
                    "https://examplebucket.s3.amazonaws.com/test%24file.text",
                )
                .unwrap(),
                region: "us-east-1",
                service: "s3",
                headers: &[
                    ("date", "Fri, 24 May 2013 00:00:00 GMT"),
                    ("x-amz-content-sha256", hash),
                    ("x-amz-storage-class", "REDUCED_REDUNDANCY"),
                ],
                payload_hash: hash,
                timestamp,
            },
        );
        assert!(
            put.iter()
                .find(|(k, _)| k == "authorization")
                .unwrap()
                .1
                .ends_with(
                    "Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd"
                )
        );
    }

    #[test]
    fn derived_signing_key_matches_aws_documentation_vector() {
        let key = derive_signing_key(SECRET, "20150830", "us-east-1", "iam");
        assert_eq!(
            hex::encode(key),
            "c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9"
        );
    }

    /// AWS SigV4 测试套件 `get-vanilla`：GET / 只签 host 与 x-amz-date。
    #[test]
    fn get_vanilla_signature_matches_test_suite() {
        let creds = AwsCredentials {
            access_key_id: "AKIDEXAMPLE".to_owned(),
            secret_access_key: SECRET.to_owned(),
            session_token: None,
        };
        let url = reqwest::Url::parse("https://example.amazonaws.com/").unwrap();
        let ts = chrono::DateTime::parse_from_rfc3339("2015-08-30T12:36:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let headers = sign(
            &creds,
            &SignParams {
                method: "GET",
                url: &url,
                region: "us-east-1",
                service: "service",
                headers: &[],
                payload_hash: &payload_hash(b""),
                timestamp: ts,
            },
        );
        let auth = headers
            .iter()
            .find(|(k, _)| k == "authorization")
            .map(|(_, v)| v.as_str())
            .unwrap();
        assert_eq!(
            auth,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, \
             SignedHeaders=host;x-amz-date, \
             Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        );
        assert!(
            headers
                .iter()
                .any(|(k, v)| k == "x-amz-date" && v == "20150830T123600Z")
        );
    }

    #[test]
    fn session_token_is_signed_and_emitted() {
        let creds = AwsCredentials::parse("AKIDEXAMPLEAKIDEXAMP:secret:tok").unwrap();
        assert_eq!(creds.session_token.as_deref(), Some("tok"));
        let url = reqwest::Url::parse(
            "https://bedrock-runtime.us-east-1.amazonaws.com/model/x%3A0/invoke",
        )
        .unwrap();
        let headers = sign(
            &creds,
            &SignParams {
                method: "POST",
                url: &url,
                region: "us-east-1",
                service: "bedrock",
                headers: &[("content-type", "application/json")],
                payload_hash: &payload_hash(b"{}"),
                timestamp: chrono::Utc::now(),
            },
        );
        let auth = headers.iter().find(|(k, _)| k == "authorization").unwrap();
        assert!(
            auth.1
                .contains("SignedHeaders=content-type;host;x-amz-date;x-amz-security-token")
        );
        assert!(
            headers
                .iter()
                .any(|(k, v)| k == "x-amz-security-token" && v == "tok")
        );
    }

    /// 路径段含 `%3A` 的 Bedrock 请求：规范 URI 要在请求路径（已编码一次）之上**再编码一次**
    /// （`%3A` → `%253A`，非 S3 服务的规范要求）。向量由 botocore 1.42.97 生成；此前只签单次
    /// 编码的路径，mock 用同一实现重算所以对得上，真实 AWS 回 SignatureDoesNotMatch——
    /// 而 Bedrock 的 Anthropic 模型 ID 全部带 `:0`。
    #[test]
    fn encoded_path_segment_is_double_encoded_like_botocore() {
        let creds = AwsCredentials {
            access_key_id: "AKIDEXAMPLE".to_owned(),
            secret_access_key: SECRET.to_owned(),
            session_token: None,
        };
        let url = reqwest::Url::parse(
            "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/invoke",
        )
        .unwrap();
        assert_eq!(
            canonical_uri(&url),
            "/model/anthropic.claude-3-haiku-20240307-v1%253A0/invoke"
        );
        let body = br#"{"anthropic_version":"bedrock-2023-05-31","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}"#;
        let ts = chrono::DateTime::parse_from_rfc3339("2026-09-07T12:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let headers = sign(
            &creds,
            &SignParams {
                method: "POST",
                url: &url,
                region: "us-east-1",
                service: "bedrock",
                headers: &[("content-type", "application/json")],
                payload_hash: &payload_hash(body),
                timestamp: ts,
            },
        );
        let auth = headers.iter().find(|(k, _)| k == "authorization").unwrap();
        assert_eq!(
            auth.1,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260907/us-east-1/bedrock/aws4_request, \
             SignedHeaders=content-type;host;x-amz-date, \
             Signature=c74bd26dfefd8594aaaab983b4ae4a7f880cf2bde42af3ea451d058cf085e667"
        );
    }

    #[test]
    fn credential_shapes() {
        assert!(AwsCredentials::parse("AKIAIOSFODNN7EXAMPLE:wJalr/K7MDENG").is_some());
        // Bedrock API key：无冒号 → 不是 SigV4 凭证
        assert!(AwsCredentials::parse("ABSKQmVkcm9ja0FQSUtleS1hYmM").is_none());
        // 小写段不是 access key id
        assert!(AwsCredentials::parse("akiaiosfodnn7example:secret").is_none());
        assert!(AwsCredentials::parse("AKIAIOSFODNN7EXAMPLE:").is_none());
    }

    #[test]
    fn uri_encoding_and_host_port() {
        assert_eq!(
            uri_encode("us.anthropic.claude-v1:0"),
            "us.anthropic.claude-v1%3A0"
        );
        assert_eq!(uri_encode("a b/c~"), "a%20b%2Fc~");
        let url = reqwest::Url::parse("http://127.0.0.1:8123/x").unwrap();
        assert_eq!(host_header(&url), "127.0.0.1:8123");
        let url = reqwest::Url::parse("https://h.example.com/x?b=2&a=1").unwrap();
        assert_eq!(host_header(&url), "h.example.com");
        assert_eq!(canonical_query(&url), "a=1&b=2");
    }
}
