//! Our own bookkeeping under `~/.cloudborne-desktop/state.json`: for JSON
//! configs that cannot hold a marker comment, the values we overwrote, so
//! disconnect can restore them exactly.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{Error, Result};
use crate::fsx;

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct State {
    /// tool id -> key -> previous value (`null` means the key did not exist).
    #[serde(default)]
    pub previous: BTreeMap<String, BTreeMap<String, Value>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tool_keys: BTreeMap<String, ToolKey>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp: BTreeMap<String, McpMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_mcp: Option<McpChange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolKey {
    pub origin: String,
    pub user_id: i64,
    pub id: i64,
    pub managed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpMetadata {
    pub token_id: i64,
    pub token_prefix: String,
    pub scopes: Vec<String>,
    pub user_id: i64,
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiry: Option<McpExpiry>,
    pub restore: McpRestore,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpExpiry {
    pub requested_days: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "tool", rename_all = "lowercase")]
pub enum McpRestore {
    // Older releases serialized this restore shape as "claude".
    #[serde(rename = "claude")]
    Json {
        previous: Value,
        had_entry: bool,
        had_servers: bool,
        authorization_hash: String,
    },
    Codex {
        added_newline: bool,
        authorization_hash: String,
    },
}

/// Records both sides of a config edit until its atomic replacement lands.
/// The config fingerprint lets the next invocation finish an interrupted edit.
#[derive(Debug, Serialize, Deserialize)]
pub struct McpChange {
    pub tool: String,
    pub after: String,
    pub next: Option<McpMetadata>,
}

static CONFIG_LOCK: Mutex<()> = Mutex::new(());

pub fn lock_config() -> Result<MutexGuard<'static, ()>> {
    CONFIG_LOCK
        .lock()
        .map_err(|_| Error::Config("tool config lock failed".into()))
}

pub fn path(home: &Path) -> PathBuf {
    home.join(".cloudborne-desktop").join("state.json")
}

pub fn load(home: &Path) -> Result<State> {
    let text = fsx::read_or_empty(&path(home))?;
    if text.trim().is_empty() {
        return Ok(State::default());
    }
    serde_json::from_str(&text).map_err(|e| Error::Config(format!("state.json: {e}")))
}

pub fn save(home: &Path, state: &State) -> Result<()> {
    let text = serde_json::to_string_pretty(state).map_err(|e| Error::Other(e.to_string()))?;
    fsx::write_private(&path(home), &text)
}
