//! Only built-in station IDs can come from IPC. A custom origin is a
//! process-local override and never changes the saved built-in preference.
use serde::Serialize;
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
        Self::builtin(saved.as_deref().unwrap_or("global"))
            .unwrap_or_else(|_| Self::builtin("global").unwrap())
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
