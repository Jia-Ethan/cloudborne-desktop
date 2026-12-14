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
    #[error("{}", crate::lang::tr("中转站暂不支持 Agent Tokens", "The relay does not support Agent Tokens"))]
    AgentTokensUnsupported,
    #[error("{}", crate::lang::tr("登录已失效，请重新登录", "Your session has expired. Please sign in again."))]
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
        let (zh, en) = match code {
            "IP_BLOCKED" => ("当前地区无法访问此站点，请切换站点", "This station is unavailable in your region. Switch stations."),
            "STEP_UP_REQUIRED" => ("请先输入动态验证码，再重试此操作", "Enter your authenticator code, then retry this action."),
            "STEP_UP_TOTP_NOT_ENABLED" => ("请先启用动态口令两步验证", "Enable authenticator-based two-step verification first."),
            "PASSWORD_MANAGED_BY_PRIMARY" => ("密码由主站管理，请前往主站修改", "Change your password on the primary station."),
            "BALANCE_MANAGED_BY_PRIMARY" => ("余额由主站管理，请前往主站操作", "Manage your balance on the primary station."),
            "TOO_MANY_PENDING" => ("待支付订单过多，请先支付或取消已有订单", "Too many pending orders. Pay or cancel an existing order first."),
            "ALIPAY_MOBILE_NOT_SUPPORTED" => ("请使用桌面浏览器完成支付宝付款", "Use a desktop browser to pay with Alipay."),
            _ => return None,
        };
        Some(Self::Coded { code: code.into(), message: crate::lang::tr(zh, en).into() })
    }

    pub fn io(path: &Path, source: std::io::Error) -> Self {
        Error::Io { path: path.display().to_string(), source }
    }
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
