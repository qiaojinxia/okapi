//! 金额类型：micro-USD 整数（$1 = 1_000_000 micro）。
//!
//! 计费路径唯一合法货币载体（DESIGN §3 / IMPLEMENTATION §1.1）。
//! quota 视图（new-api 生态兼容）：1 quota = $2e-6 = 2 micro，仅展示层换算。

use serde::{Deserialize, Serialize};

/// 每美元的 micro 数。
pub const MICROS_PER_USD: i64 = 1_000_000;

/// quota 视图换算：1 quota = 2 micro（$1 = 500_000 quota，与 new-api QuotaPerUnit 对齐）。
pub const MICROS_PER_QUOTA: i64 = 2;

/// 金额（micro-USD，i64）。
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(transparent)]
pub struct Money(i64);

impl Money {
    pub const ZERO: Self = Self(0);

    #[must_use]
    pub const fn from_micros(micros: i64) -> Self {
        Self(micros)
    }

    #[must_use]
    pub const fn as_micros(self) -> i64 {
        self.0
    }

    #[must_use]
    pub const fn is_zero(self) -> bool {
        self.0 == 0
    }

    #[must_use]
    pub const fn is_negative(self) -> bool {
        self.0 < 0
    }

    #[must_use]
    pub fn checked_add(self, other: Self) -> Option<Self> {
        self.0.checked_add(other.0).map(Self)
    }

    #[must_use]
    pub fn checked_sub(self, other: Self) -> Option<Self> {
        self.0.checked_sub(other.0).map(Self)
    }

    #[must_use]
    pub fn saturating_add(self, other: Self) -> Self {
        Self(self.0.saturating_add(other.0))
    }

    #[must_use]
    pub fn saturating_sub(self, other: Self) -> Self {
        Self(self.0.saturating_sub(other.0))
    }

    /// quota 视图，向下取整（与 new-api `int()` 截断语义对齐；仅用于展示/导出）。
    #[must_use]
    pub const fn to_quota_floor(self) -> i64 {
        self.0.div_euclid(MICROS_PER_QUOTA)
    }

    /// USD 十进制字符串（如 `"1.5"`、`"0.000002"`），供快照/展示使用。
    #[must_use]
    pub fn to_usd_string(self) -> String {
        format_scaled_1e6(self.0)
    }
}

impl std::fmt::Display for Money {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut buf = [0u8; 32];
        f.write_str("$")?;
        f.write_str(format_scaled_1e6_buf(self.0, &mut buf))
    }
}

/// 把 scale=1e6 的定点整数零分配写入栈缓冲（去尾零），返回有效 UTF-8 切片。
#[must_use]
pub fn format_scaled_1e6_buf(value: i64, buf: &mut [u8; 32]) -> &str {
    let mut abs = value.unsigned_abs();
    let mut frac = u32::try_from(abs % 1_000_000).unwrap_or(0);
    abs /= 1_000_000;

    let mut pos = buf.len();
    if frac != 0 {
        let mut digits = [0u8; 6];
        for slot in digits.iter_mut().rev() {
            *slot = b'0' + u8::try_from(frac % 10).unwrap_or(0);
            frac /= 10;
        }
        let mut end = 6;
        while end > 0 && digits[end - 1] == b'0' {
            end -= 1;
        }
        pos -= end;
        buf[pos..pos + end].copy_from_slice(&digits[..end]);
        pos -= 1;
        buf[pos] = b'.';
    }
    if abs == 0 {
        pos -= 1;
        buf[pos] = b'0';
    } else {
        while abs > 0 {
            pos -= 1;
            buf[pos] = b'0' + u8::try_from(abs % 10).unwrap_or(0);
            abs /= 10;
        }
    }
    if value < 0 {
        pos -= 1;
        buf[pos] = b'-';
    }
    std::str::from_utf8(&buf[pos..]).unwrap_or("0")
}

/// 把 scale=1e6 的定点整数格式化为十进制字符串（去尾零）。
/// 同时服务 [`Money`]（micro-USD）与 pricing 的定点倍率。
#[must_use]
pub fn format_scaled_1e6(value: i64) -> String {
    let mut buf = [0u8; 32];
    format_scaled_1e6_buf(value, &mut buf).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_view_truncates_toward_negative_infinity() {
        assert_eq!(Money::from_micros(3).to_quota_floor(), 1);
        assert_eq!(Money::from_micros(2).to_quota_floor(), 1);
        assert_eq!(Money::from_micros(1).to_quota_floor(), 0);
        assert_eq!(Money::from_micros(0).to_quota_floor(), 0);
    }

    #[test]
    fn checked_arithmetic_detects_overflow() {
        let max = Money::from_micros(i64::MAX);
        assert_eq!(max.checked_add(Money::from_micros(1)), None);
        assert_eq!(
            Money::from_micros(1).checked_sub(Money::from_micros(3)),
            Some(Money::from_micros(-2))
        );
    }

    #[test]
    fn usd_formatting_trims_trailing_zeros() {
        assert_eq!(Money::from_micros(1_500_000).to_usd_string(), "1.5");
        assert_eq!(Money::from_micros(2).to_usd_string(), "0.000002");
        assert_eq!(Money::from_micros(-90_000).to_usd_string(), "-0.09");
        assert_eq!(Money::from_micros(2_000_000).to_usd_string(), "2");
    }
}
