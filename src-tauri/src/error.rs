use std::error::Error as StdError;
use std::path::Path;

use serde::{ser::SerializeStruct, Serialize};

use crate::tr_fmt;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("{}", tr_fmt!("配置文件无法解析：{}", "Config file could not be read: {}", .0))]
    Config(String),
    #[error("{0}")]
    Api(String),
    #[error("{message}")]
    Coded { code: String, message: String },
    #[error("{}", tr_fmt!("中转站请求失败（HTTP {}）", "Relay request failed (HTTP {})", .0))]
    RelayUnavailable(u16),
    #[error(
        "{}",
        crate::lang::tr(
            "中转站暂不支持 Agent Tokens",
            "The relay does not support Agent Tokens"
        )
    )]
    AgentTokensUnsupported,
    #[error(
        "{}",
        crate::lang::tr(
            "登录已失效，请重新登录",
            "Your session has expired. Please sign in again."
        )
    )]
    Unauthorized,
    #[error("{}", tr_fmt!("网络错误：{}", "Network error: {}", .0))]
    Network(String),
    /// The OS credential store failed (Windows and Linux; macOS uses a file).
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    #[error("{}", tr_fmt!("钥匙串错误：{}", "Keychain error: {}", .0))]
    Keychain(String),
    #[error("{0}")]
    Other(String),
}

impl Error {
    pub fn coded(code: &str) -> Option<Self> {
        let (zh, en) = Self::coded_messages(code)?;
        Some(Self::Coded {
            code: code.into(),
            message: crate::lang::tr(zh, en).into(),
        })
    }

    fn coded_messages(code: &str) -> Option<(&'static str, &'static str)> {
        Some(match code {
            "IP_BLOCKED" => (
                "当前地区无法访问此站点，请切换站点",
                "This station is unavailable in your region. Switch stations.",
            ),
            "STEP_UP_REQUIRED" => (
                "请先输入动态验证码，再重试此操作",
                "Enter your authenticator code, then retry this action.",
            ),
            "STEP_UP_TOTP_NOT_ENABLED" => (
                "请先启用动态口令两步验证",
                "Enable authenticator-based two-step verification first.",
            ),
            "PASSWORD_MANAGED_BY_PRIMARY" => (
                "密码由主站管理，请前往主站修改",
                "Change your password on the primary station.",
            ),
            "BALANCE_MANAGED_BY_PRIMARY" => (
                "余额由主站管理，请前往主站操作",
                "Manage your balance on the primary station.",
            ),
            "TOO_MANY_PENDING" => (
                "待支付订单过多，请先支付或取消已有订单",
                "Too many pending orders. Pay or cancel an existing order first.",
            ),
            "ALIPAY_MOBILE_NOT_SUPPORTED" => (
                "请使用桌面浏览器完成支付宝付款",
                "Use a desktop browser to pay with Alipay.",
            ),
            "PAYMENT_ACCOUNT_INELIGIBLE" => (
                "当前账号不符合支付条件",
                "This account is not eligible to make payments.",
            ),
            "PAYMENT_PROXY_UNAVAILABLE" => (
                "支付代理暂不可用，请稍后重试",
                "The payment proxy is temporarily unavailable. Try again later.",
            ),
            "ORDER_NOT_PENDING" => (
                "此订单已不在待支付状态",
                "This order is no longer pending payment.",
            ),
            "ORDER_EXPIRED" => (
                "订单已过期，请重新下单",
                "This order has expired. Place a new order.",
            ),
            "ORDER_RESUME_UNAVAILABLE" => (
                "此订单无法继续支付",
                "Payment cannot be resumed for this order.",
            ),
            "PAYMENT_DISABLED" => (
                "当前站点未开启支付功能",
                "Payments are disabled on this station.",
            ),
            "BALANCE_PAYMENT_DISABLED" => (
                "当前站点未开启余额充值",
                "Balance top-ups are disabled on this station.",
            ),
            "INVALID_ORDER_TYPE" => ("订单类型无效", "Invalid order type."),
            _ => return None,
        })
    }

    pub fn io(path: &Path, source: std::io::Error) -> Self {
        Error::Io {
            path: path.display().to_string(),
            source,
        }
    }

    pub fn from_reqwest(error: reqwest::Error) -> Self {
        Self::from_network_error(&error)
    }

    pub fn from_network_error(error: &(dyn StdError + 'static)) -> Self {
        let mut parts = Vec::new();
        let mut current: Option<&dyn StdError> = Some(error);
        while let Some(err) = current {
            let text = redact_network_text(&err.to_string());
            if !text.is_empty() && !parts.iter().any(|item| item == &text) {
                parts.push(text);
            }
            current = err.source();
        }
        Error::Network(parts.join(": "))
    }
}

fn redact_network_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        let rest = &input[index..];
        let boundary = index == 0
            || input[..index]
                .chars()
                .next_back()
                .is_some_and(|ch| !ch.is_ascii_alphanumeric());
        if boundary
            && rest
                .get(..3)
                .is_some_and(|value| value.eq_ignore_ascii_case("sk-"))
        {
            let end = rest[3..]
                .char_indices()
                .find(|(_, ch)| !ch.is_ascii_alphanumeric() && *ch != '_' && *ch != '-')
                .map(|(offset, _)| index + 3 + offset)
                .unwrap_or(input.len());
            if end > index + 3 {
                out.push_str("[redacted]");
                index = end;
                continue;
            }
        }
        if boundary
            && rest
                .get(..6)
                .is_some_and(|value| value.eq_ignore_ascii_case("cb_dt_"))
        {
            let end = rest[6..]
                .char_indices()
                .find(|(_, ch)| !ch.is_ascii_alphanumeric() && !matches!(*ch, '.' | '_' | '-'))
                .map(|(offset, _)| index + 6 + offset)
                .unwrap_or(input.len());
            if end > index + 6 {
                out.push_str("[redacted]");
                index = end;
                continue;
            }
        }
        let ch = rest.chars().next().expect("index within input");
        out.push(ch);
        index += ch.len_utf8();
    }

    let mut search = 0;
    while let Some(relative) = out[search..].find("://") {
        let authority_start = search + relative + 3;
        let authority_end = out[authority_start..]
            .find(|ch: char| {
                ch.is_whitespace()
                    || matches!(ch, '/' | '?' | '#' | ')' | ']' | '"' | '\'' | ',' | ';')
            })
            .map(|offset| authority_start + offset)
            .unwrap_or(out.len());
        if let Some(at_relative) = out[authority_start..authority_end].rfind('@') {
            let at = authority_start + at_relative;
            out.replace_range(authority_start..at, "[redacted]");
            search = authority_start + "[redacted]".len() + 1;
        } else {
            search = authority_end;
        }
    }
    out
}

// Existing errors retain their string IPC representation.
impl Serialize for Error {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        if let Self::Coded { code, message } = self {
            let mut fields = s.serialize_struct("Coded", 2)?;
            fields.serialize_field("code", code)?;
            fields.serialize_field("message", message)?;
            fields.end()
        } else {
            s.serialize_str(&self.to_string())
        }
    }
}

pub type Result<T> = std::result::Result<T, Error>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_text_redacts_credentials_and_api_keys_and_deduplicates_chain() {
        let redacted = redact_network_text("https://user:pass@example.test/path sk-live-secret");
        assert!(!redacted.contains("user:pass@"));
        assert!(!redacted.contains("sk-live-secret"));
        assert!(redacted.contains("[redacted]"));
        assert_eq!(
            redact_network_text("task-list.tsx desk-app mask-image"),
            "task-list.tsx desk-app mask-image"
        );
        assert_eq!(
            redact_network_text("(https://u:p@ss@proxy.test)"),
            "(https://[redacted]@proxy.test)"
        );
        assert!(!redact_network_text("gateway cb_dt_test.A-1").contains("cb_dt_"));
    }

    #[test]
    fn payment_errors_have_bilingual_messages_and_structured_ipc_codes() {
        for reason in [
            "PAYMENT_ACCOUNT_INELIGIBLE",
            "PAYMENT_PROXY_UNAVAILABLE",
            "ORDER_NOT_PENDING",
            "ORDER_EXPIRED",
            "ORDER_RESUME_UNAVAILABLE",
            "PAYMENT_DISABLED",
            "BALANCE_PAYMENT_DISABLED",
            "INVALID_ORDER_TYPE",
        ] {
            let (zh, en) = Error::coded_messages(reason).unwrap();
            assert!(
                zh.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)),
                "{reason}"
            );
            assert!(en.is_ascii() && en.contains(' '), "{reason}");
            let error = Error::coded(reason).unwrap();
            assert_eq!(
                serde_json::to_value(error).unwrap(),
                serde_json::json!({"code":reason, "message":crate::lang::tr(zh, en)})
            );
        }
        assert!(Error::coded("UNKNOWN_PAYMENT_ERROR").is_none());
    }
}
