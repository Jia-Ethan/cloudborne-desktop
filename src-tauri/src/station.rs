//! Only built-in station IDs can come from IPC. A custom origin is a
//! process-local override and never changes the saved built-in preference.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};
use crate::lang::tr;
use crate::session::Store;

pub const GLOBAL: &str = "https://api.cloudborne.cn";
pub const CN: &str = "https://cn.cloudborne.cn";
pub const PREFERENCE: &str = "station";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct StationInfo {
    pub id: &'static str,
    pub origin: String,
    pub can_switch: bool,
}

impl StationInfo {
    pub fn builtin(id: &str) -> Result<Self> {
        let (id, origin) = match id {
            "global" => ("global", GLOBAL),
            "cn" => ("cn", CN),
            _ => return Err(Error::Other(tr("未知站点", "Unknown station").into())),
        };
        Ok(Self {
            id,
            origin: origin.into(),
            can_switch: true,
        })
    }

    pub fn initial(store: &dyn Store, custom: Option<&str>) -> Self {
        if let Some(origin) = custom.map(str::trim).filter(|s| !s.is_empty()) {
            return Self {
                id: "custom",
                origin: origin.trim_end_matches('/').to_owned(),
                can_switch: false,
            };
        }
        let saved = store.get(PREFERENCE).ok().flatten();
        saved.as_deref().and_then(|id| Self::builtin(id).ok()).unwrap_or_else(|| {
            // Pre-account-index releases only had the legacy global session.
            let existing = [crate::accounts::INDEX, crate::accounts::LEGACY].iter()
                .any(|name| store.get(name).ok().flatten().is_some());
            Self::builtin(if existing { "global" } else { "cn" }).unwrap()
        })
    }

    /// Paths must never contain user-supplied URL components.
    pub fn namespace(&self) -> String {
        match self.id {
            "global" => String::new(),
            "cn" => "cn".into(),
            _ => format!("custom-{:x}", Sha256::digest(self.origin.as_bytes())),
        }
    }
}

pub const NETWORK: &str = "network_config";

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NetworkMode {
    Direct,
    #[default]
    System,
    Custom,
}

#[derive(Clone, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkConfig {
    pub mode: NetworkMode,
    pub proxy_url: Option<String>,
}

impl NetworkConfig {
    pub fn load(store: &dyn Store) -> Self {
        store.get(NETWORK).ok().flatten()
            .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    pub fn builder(&self) -> Result<reqwest::ClientBuilder> {
        self.builder_with_snapshot(&crate::proxy::current())
    }

    pub fn builder_with_snapshot(&self, snapshot: &crate::proxy::ProxySnapshot) -> Result<reqwest::ClientBuilder> {
        let builder = reqwest::Client::builder();
        match self.mode {
            NetworkMode::System => {
                let snapshot = snapshot.clone();
                Ok(builder.no_proxy().proxy(reqwest::Proxy::custom(move |url| {
                    snapshot.proxy_for(url).and_then(|raw| reqwest::Url::parse(raw).ok())
                })))
            }
            NetworkMode::Direct => Ok(builder.no_proxy()),
            NetworkMode::Custom => {
                let invalid = || Error::Config(tr("请输入有效的 HTTP(S) 代理地址", "Invalid HTTP(S) proxy URL").into());
                let url = reqwest::Url::parse(self.proxy_url.as_deref().unwrap_or("").trim()).map_err(|_| invalid())?;
                if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
                    return Err(invalid());
                }
                Ok(builder.proxy(reqwest::Proxy::all(url).map_err(|_| invalid())?))
            }
        }
    }
}
