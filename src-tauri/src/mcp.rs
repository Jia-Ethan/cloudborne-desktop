//! Cloudborne MCP entries in Claude Code, Codex and Antigravity.

use std::fs;
use std::io::ErrorKind;
use std::ops::Range;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use toml_edit::{DocumentMut, Item, Table};

use crate::api::{AgentToken, CreateAgentTokenRequest, CreatedAgentToken, UpdateAgentTokenRequest};
use crate::error::{Error, Result};
use crate::fsx;
use crate::lang::tr;
use crate::session::StationSession;
use crate::state::{self, McpChange, McpExpiry, McpMetadata, McpRestore};
use crate::tools::{self, detect, ToolId};

const SERVER: &str = "cloudborne";
const BEGIN: &str = "# >>> cloudborne-mcp";
const END: &str = "# <<< cloudborne-mcp";
static MCP_OPERATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub const READONLY_SCOPES: [&str; 5] = [
    "profile:read",
    "pricing:read",
    "usage:read",
    "billing:read",
    "keys:read",
];

pub fn url(origin: &str) -> String {
    format!("{}/api/v1/mcp", origin.trim_end_matches('/'))
}

pub fn preset_scopes(preset: &str) -> Result<Vec<String>> {
    let mut scopes = READONLY_SCOPES.map(String::from).to_vec();
    match preset {
        "readonly" => (),
        "key_manager" => scopes.extend(["keys:write".into(), "settings:write".into()]),
        _ => {
            return Err(Error::Other(
                tr("不支持的 MCP 权限预设", "Unknown MCP scope preset").into(),
            ))
        }
    }
    Ok(scopes)
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum McpTool {
    Claude,
    Codex,
    Antigravity,
}

impl McpTool {
    pub fn from_id(id: &str) -> Result<Self> {
        match id {
            "claude" => Ok(Self::Claude),
            "codex" => Ok(Self::Codex),
            "antigravity" => Ok(Self::Antigravity),
            _ => Err(Error::Other(
                tr("不支持的 MCP 工具", "Unknown MCP tool").into(),
            )),
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
        }
    }

    fn tool_id(self) -> ToolId {
        match self {
            Self::Claude => ToolId::Claude,
            Self::Codex => ToolId::Codex,
            Self::Antigravity => ToolId::Antigravity,
        }
    }

    pub fn name(self) -> &'static str {
        self.tool_id().display_name()
    }

    fn path(self, home: &Path) -> PathBuf {
        match self {
            Self::Claude => home.join(".claude.json"),
            Self::Codex => tools::codex::config_path(home),
            Self::Antigravity => tools::antigravity::mcp_path(home),
        }
    }

    fn status(self, home: &Path, connected: bool, meta: Option<&McpMetadata>) -> McpToolStatus {
        McpToolStatus {
            id: self,
            name: self.name(),
            installed: detect::locate(self.tool_id(), home).is_some(),
            connected,
            config_path: self.path(home).display().to_string(),
            token_id: meta.map(|m| m.token_id),
            token_prefix: meta.map(|m| m.token_prefix.clone()),
            scopes: meta.map(|m| m.scopes.clone()).unwrap_or_default(),
        }
    }
}

#[derive(Serialize)]
pub struct McpToolStatus {
    id: McpTool,
    name: &'static str,
    installed: bool,
    connected: bool,
    config_path: String,
    token_id: Option<i64>,
    token_prefix: Option<String>,
    scopes: Vec<String>,
}

#[derive(Serialize)]
pub struct McpConnectResult {
    pub tool: McpToolStatus,
    pub token: AgentToken,
    pub previous_token_revoked: Option<bool>,
    pub warning: Option<String>,
}

#[derive(Serialize)]
pub struct McpDisconnectResult {
    pub tool: McpToolStatus,
    pub token_revoked: bool,
    pub revoke_error: Option<String>,
    pub unrevoked_token_id: Option<i64>,
}

fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn server_json(text: &str) -> Result<Map<String, Value>> {
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    let object: Map<String, Value> = serde_json::from_str(text)
        .map_err(|_| Error::Config("MCP config must be a JSON object".into()))?;
    if object
        .get("mcpServers")
        .is_some_and(|servers| !servers.is_object())
    {
        return Err(Error::Config(
            "mcpServers must be an object".into(),
        ));
    }
    Ok(object)
}

fn server_entry(config: &Map<String, Value>) -> Option<&Value> {
    config.get("mcpServers")?.get(SERVER)
}

fn managed_server(tool: McpTool, entry: &Value, origin: &str, authorization_hash: &str) -> bool {
    let correct_endpoint = match tool {
        McpTool::Claude => entry["type"] == "http" && entry["url"] == url(origin),
        McpTool::Antigravity => entry["disabled"] == false && entry["serverUrl"] == url(origin),
        McpTool::Codex => false,
    };
    correct_endpoint && entry.as_object().is_some_and(|entry| entry.len() == 3)
        && entry.get("headers").and_then(Value::as_object).is_some_and(|headers| headers.len() == 1)
        && entry
            .pointer("/headers/Authorization")
            .and_then(Value::as_str)
            .is_some_and(|authorization| hash(authorization) == authorization_hash)
}

fn has_sensitive_keys(value: &Value) -> bool {
    match value {
        Value::Object(object) => object.iter().any(|(key, value)| {
            matches!(key.to_ascii_lowercase().as_str(), "headers" | "env" | "authorization" | "token" | "secret" | "key")
                || has_sensitive_keys(value)
        }),
        Value::Array(array) => array.iter().any(has_sensitive_keys),
        _ => false,
    }
}

fn connect_json(
    tool: McpTool,
    raw: &str,
    origin: &str,
    token: &str,
    metadata: Option<&McpMetadata>,
) -> Result<(String, McpRestore)> {
    let mut config = server_json(raw)?;
    let prior = server_entry(&config);
    let (previous, had_entry, had_servers) = match metadata {
        Some(McpMetadata {
            restore:
                McpRestore::Json {
                    previous,
                    had_entry,
                    had_servers,
                    authorization_hash,
                },
            origin,
            ..
        }) if prior.is_none()
            || prior.is_some_and(|entry| managed_server(tool, entry, origin, authorization_hash)) =>
        {
            (previous.clone(), *had_entry, *had_servers)
        }
        _ => (
            prior.cloned().unwrap_or(Value::Null),
            prior.is_some(),
            config.contains_key("mcpServers"),
        ),
    };
    if has_sensitive_keys(&previous) {
        return Err(Error::Config(tr(
            "已有的 cloudborne MCP 条目包含凭据配置，无法覆盖",
            "The existing cloudborne MCP entry contains credential settings and cannot be overwritten",
        ).into()));
    }
    let auth = format!("Bearer {token}");
    let entry = if matches!(tool, McpTool::Antigravity) {
        json!({"disabled": false, "serverUrl": url(origin), "headers": {"Authorization": auth}})
    } else {
        json!({"type": "http", "url": url(origin), "headers": {"Authorization": auth}})
    };
    config
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .expect("mcpServers validated")
        .insert(SERVER.into(), entry);
    let restore = McpRestore::Json {
        previous,
        had_entry,
        had_servers,
        authorization_hash: hash(&auth),
    };
    Ok((fsx::render_json_like(&Value::Object(config), raw), restore))
}

fn disconnect_json(tool: McpTool, raw: &str, metadata: Option<&McpMetadata>) -> Result<String> {
    let Some(McpMetadata {
        restore:
            McpRestore::Json {
                previous,
                had_entry,
                had_servers,
                authorization_hash,
            },
        origin,
        ..
    }) = metadata
    else {
        return Ok(raw.into());
    };
    let mut config = server_json(raw)?;
    // A replacement written by Claude Code or the user belongs to them.
    if server_entry(&config)
        .is_some_and(|entry| !managed_server(tool, entry, origin, authorization_hash))
    {
        return Ok(raw.into());
    }
    if *had_entry {
        config
            .entry("mcpServers")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .expect("mcpServers validated")
            .insert(SERVER.into(), previous.clone());
    } else if let Some(servers) = config.get_mut("mcpServers").and_then(Value::as_object_mut) {
        servers.shift_remove(SERVER);
        if servers.is_empty() && !had_servers {
            config.shift_remove("mcpServers");
        }
    } else {
        return Ok(raw.into());
    }
    Ok(fsx::render_json_like(&Value::Object(config), raw))
}

fn codex_toml(text: &str) -> Result<DocumentMut> {
    fsx::parse_toml(text, "~/.codex/config.toml")
}

fn codex_block(text: &str) -> Result<Option<Range<usize>>> {
    let mut start = None;
    let mut block = None;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        match line.trim_end_matches(['\r', '\n']) {
            BEGIN if start.is_none() && block.is_none() => start = Some(offset),
            END if start.is_some() && block.is_none() => {
                block = start.take().map(|s| s..offset + line.len())
            }
            BEGIN | END => {
                return Err(Error::Config(
                    "unexpected Cloudborne MCP marker in ~/.codex/config.toml".into(),
                ))
            }
            _ => (),
        }
        offset += line.len();
    }
    if start.is_some() {
        return Err(Error::Config(
            "missing Cloudborne MCP end marker in ~/.codex/config.toml".into(),
        ));
    }
    Ok(block)
}

fn codex_has_server(doc: &DocumentMut) -> bool {
    doc.get("mcp_servers")
        .and_then(|servers| servers.get(SERVER))
        .is_some()
}

fn is_codex_managed(doc: &DocumentMut, origin: &str, authorization_hash: &str) -> bool {
    let Some(server) = doc
        .get("mcp_servers")
        .and_then(|servers| servers.get(SERVER))
    else {
        return false;
    };
    server.get("url").and_then(toml_edit::Item::as_str) == Some(url(origin).as_str())
        && server
            .get("http_headers")
            .and_then(toml_edit::Item::as_inline_table)
            .and_then(|headers| headers.get("Authorization"))
            .and_then(toml_edit::Value::as_str)
            .is_some_and(|authorization| hash(authorization) == authorization_hash)
}

fn same_table(left: &Table, right: &Table) -> bool {
    left.is_implicit() == right.is_implicit()
        && left.is_dotted() == right.is_dotted()
        && left.len() == right.len()
        && left.iter().all(|(key, item)| {
            right.get(key).is_some_and(|other| match (item, other) {
                (Item::Table(left), Item::Table(right)) => same_table(left, right),
                (Item::ArrayOfTables(left), Item::ArrayOfTables(right)) => {
                    left.len() == right.len() && left.iter().zip(right.iter()).all(|(a, b)| same_table(a, b))
                }
                (Item::Value(left), Item::Value(right)) => {
                    left.to_string().trim() == right.to_string().trim()
                }
                _ => false,
            })
        })
}

fn strip_codex(text: &str, mut block: Range<usize>, added_newline: bool) -> Result<String> {
    let mut complete = codex_toml(text)?;
    let marked = codex_toml(&text[block.clone()])?;
    if !codex_has_server(&complete) || !codex_has_server(&marked) {
        return Err(Error::Config(
            "Cloudborne MCP markers do not enclose the Codex server".into(),
        ));
    }
    if added_newline && block.end == text.len() && text[..block.start].ends_with('\n') {
        block.start -= 1;
    }
    let mut outside = text.to_owned();
    outside.replace_range(block, "");
    let conflict = || Error::Config(tr(
        "移除 Cloudborne MCP 标记块会改变其他 Codex TOML 配置的归属",
        "Removing the Cloudborne MCP block would change other Codex TOML settings or their table ownership",
    ).into());
    let stripped = codex_toml(&outside).map_err(|_| conflict())?;
    if codex_has_server(&stripped) {
        return Err(Error::Config(
            "Codex Cloudborne MCP server is outside the marked block".into(),
        ));
    }
    let servers = complete.get_mut("mcp_servers").and_then(Item::as_table_mut).ok_or_else(conflict)?;
    servers.remove(SERVER);
    if servers.is_empty() && servers.is_implicit() {
        complete.remove("mcp_servers");
    }
    if !same_table(complete.as_table(), stripped.as_table()) {
        return Err(conflict());
    }
    Ok(outside)
}

fn connect_codex(
    raw: &str,
    origin: &str,
    token: &str,
    metadata: Option<&McpMetadata>,
) -> Result<(String, McpRestore)> {
    let block = codex_block(raw)?;
    let endpoint = toml_edit::Value::from(url(origin));
    let auth = format!("Bearer {token}");
    let authorization = toml_edit::Value::from(auth.as_str());
    let body = format!("{BEGIN}\n[mcp_servers.{SERVER}]\nurl = {endpoint}\nhttp_headers = {{ Authorization = {authorization} }}\n{END}\n");
    let (new, added_newline) = if let Some(block) = block {
        let outside = strip_codex(raw, block.clone(), false)?;
        refuse_codex_conflict(&outside)?;
        let mut new = raw.to_owned();
        new.replace_range(block, &body);
        let added_newline = matches!(
            metadata,
            Some(McpMetadata {
                restore: McpRestore::Codex {
                    added_newline: true,
                    ..
                },
                ..
            })
        );
        (new, added_newline)
    } else {
        refuse_codex_conflict(raw)?;
        let added_newline = !raw.is_empty() && !raw.ends_with('\n');
        let separator = if added_newline { "\n" } else { "" };
        (format!("{raw}{separator}{body}"), added_newline)
    };
    codex_toml(&new)?;
    Ok((
        new,
        McpRestore::Codex {
            added_newline,
            authorization_hash: hash(&auth),
        },
    ))
}

fn refuse_codex_conflict(raw: &str) -> Result<()> {
    if codex_has_server(&codex_toml(raw)?) {
        return Err(Error::Config(
            tr(
                "Codex 已有手动配置的 cloudborne MCP，请先调整该条目",
                "Codex already has a manually configured cloudborne MCP entry",
            )
            .into(),
        ));
    }
    Ok(())
}

fn disconnect_codex(raw: &str, metadata: Option<&McpMetadata>) -> Result<String> {
    let Some(block) = codex_block(raw)? else {
        return Ok(raw.into());
    };
    let added_newline = matches!(
        metadata,
        Some(McpMetadata {
            restore: McpRestore::Codex {
                added_newline: true,
                ..
            },
            ..
        })
    );
    strip_codex(raw, block, added_newline)
}

fn load(home: &Path) -> Result<state::State> {
    let mut state = state::load(home)?;
    if let Some(change) = state.pending_mcp.take() {
        let tool = McpTool::from_id(&change.tool)?;
        // A v1 interrupted edit may have landed at the legacy path.
        let raw = fsx::read_or_empty(&tool.path(home))?;
        let legacy = if matches!(tool, McpTool::Antigravity) {
            Some(fsx::read_or_empty(&tools::antigravity::legacy_mcp_path(home))?)
        } else {
            None
        };
        let landed = change
            .next
            .as_ref()
            .is_some_and(|meta| is_connected(tool, &raw, Some(meta)).unwrap_or(false));
        let legacy_landed = legacy.as_deref().is_some_and(|text| {
            !is_connected(tool, &raw, state.mcp.get(tool.id())).unwrap_or(false)
                && (hash(text) == change.after || is_connected(tool, text, change.next.as_ref()).unwrap_or(false))
        });
        if hash(&raw) == change.after || landed || legacy_landed {
            set_metadata(&mut state, change.tool, change.next);
        }
    }
    Ok(state)
}

fn set_metadata(state: &mut state::State, tool: String, metadata: Option<McpMetadata>) {
    match metadata {
        Some(metadata) => {
            state.mcp.insert(tool, metadata);
        }
        None => {
            state.mcp.remove(&tool);
        }
    }
}

struct Snapshot(Option<String>);

impl Snapshot {
    fn read(path: &Path) -> Result<Self> {
        let bytes = Self::read_bytes(path)?;
        let text = bytes.map(String::from_utf8).transpose().map_err(|error| {
            Error::io(path, std::io::Error::new(ErrorKind::InvalidData, error.utf8_error()))
        })?;
        Ok(Self(text))
    }

    fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>> {
        match fs::read(path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(Error::io(path, error)),
        }
    }

    fn text(&self) -> &str {
        self.0.as_deref().unwrap_or_default().trim_start_matches('\u{feff}')
    }

    fn check(&self, path: &Path) -> Result<()> {
        if Self::read_bytes(path)?.as_deref() != self.0.as_deref().map(str::as_bytes) {
            return Err(Error::Config(tr(
                "MCP 配置在操作期间被修改，请重试",
                "MCP config changed during the operation. Please retry",
            ).into()));
        }
        Ok(())
    }
}

// Only the recorded endpoint and authorization fingerprint establish ownership.
// Never apply a legacy restore payload to an empty or unrelated v2 config.
struct LegacyEntry {
    path: PathBuf,
    snapshot: Snapshot,
}

impl LegacyEntry {
    fn find(home: &Path, tool: McpTool, meta: Option<&McpMetadata>) -> Result<Option<Self>> {
        if !matches!(tool, McpTool::Antigravity) || meta.is_none() {
            return Ok(None);
        }
        let path = tools::antigravity::legacy_mcp_path(home);
        let snapshot = Snapshot::read(&path)?;
        Ok(is_connected(tool, snapshot.text(), meta)?.then_some(Self { path, snapshot }))
    }

    fn clean(&self, meta: &McpMetadata, duplicate: bool) -> Result<String> {
        let mut restore = meta.clone();
        // If both files match, the canonical file owns the saved user entry.
        if duplicate {
            if let McpRestore::Json { had_entry, .. } = &mut restore.restore {
                *had_entry = false;
            }
        }
        let new = disconnect_json(McpTool::Antigravity, self.snapshot.text(), Some(&restore))?;
        self.snapshot.check(&self.path)?;
        fsx::backup(&self.path)?;
        fsx::write_atomic_checked(&self.path, &new, || self.snapshot.check(&self.path))?;
        Ok(new)
    }
}

fn apply_with_legacy(
    home: &Path,
    tool: McpTool,
    state: state::State,
    snapshot: &Snapshot,
    new: &str,
    metadata: Option<McpMetadata>,
    legacy: Option<LegacyEntry>,
) -> Result<()> {
    let Some(legacy) = legacy else {
        return apply(home, tool, state, snapshot, new, metadata);
    };
    snapshot.check(&tool.path(home))?;
    let old = &state.mcp[tool.id()];
    let duplicate = is_connected(tool, snapshot.text(), Some(old))?;
    let cleaned = legacy.clean(old, duplicate)?;
    // Clear legacy before retiring the only metadata that can identify it.
    // Restore it on failure, but never overwrite a concurrent user edit.
    if let Err(error) = apply(home, tool, state, snapshot, new, metadata) {
        fsx::write_atomic_checked(&legacy.path, legacy.snapshot.0.as_deref().unwrap(), || {
            Snapshot(Some(cleaned)).check(&legacy.path)
        })?;
        return Err(error);
    }
    Ok(())
}

fn apply(
    home: &Path,
    tool: McpTool,
    mut state: state::State,
    snapshot: &Snapshot,
    new: &str,
    metadata: Option<McpMetadata>,
) -> Result<()> {
    let id = tool.id().to_owned();
    let path = tool.path(home);
    snapshot.check(&path)?;
    if snapshot.text() == new {
        set_metadata(&mut state, id, metadata);
        return state::save(home, &state);
    }
    // Commit the recovery record first, so interruption between the config
    // rename and the next state save can be resolved from the on-disk config.
    state.pending_mcp = Some(McpChange {
        tool: id,
        after: hash(new),
        next: metadata,
    });
    state::save(home, &state)?;
    let changed = fsx::backup(&path)
        .and_then(|_| fsx::write_atomic_checked(&path, new, || snapshot.check(&path)));
    if let Some(change) = state.pending_mcp.take().filter(|_| changed.is_ok()) {
        set_metadata(&mut state, change.tool, change.next);
    }
    // A failed bookkeeping write can be recovered from the config fingerprint.
    let _ = state::save(home, &state);
    changed
}

fn is_connected(tool: McpTool, raw: &str, metadata: Option<&McpMetadata>) -> Result<bool> {
    let Some(meta) = metadata else {
        return Ok(false);
    };
    match (tool, &meta.restore) {
        (
            McpTool::Claude | McpTool::Antigravity,
            McpRestore::Json {
                authorization_hash, ..
            },
        ) => Ok(server_entry(&server_json(raw)?)
            .is_some_and(|entry| managed_server(tool, entry, &meta.origin, authorization_hash))),
        (
            McpTool::Codex,
            McpRestore::Codex {
                authorization_hash, ..
            },
        ) => {
            let Some(block) = codex_block(raw)? else {
                return Ok(false);
            };
            Ok(
                is_codex_managed(&codex_toml(raw)?, &meta.origin, authorization_hash)
                    && is_codex_managed(
                        &codex_toml(&raw[block])?,
                        &meta.origin,
                        authorization_hash,
                    ),
            )
        }
        _ => Ok(false),
    }
}

pub fn statuses(home: &Path) -> Result<Vec<McpToolStatus>> {
    let _guard = state::lock_config()?;
    let state = load(home)?;
    [McpTool::Claude, McpTool::Codex, McpTool::Antigravity]
        .into_iter()
        .map(|tool| {
            let metadata = state.mcp.get(tool.id());
            let raw = fsx::read_or_empty(&tool.path(home))?;
            let mut status = tool.status(home, is_connected(tool, &raw, metadata)?, metadata);
            if !status.connected {
                if let Some(legacy) = LegacyEntry::find(home, tool, metadata)? {
                    status.connected = true;
                    status.config_path = legacy.path.display().to_string();
                }
            }
            Ok(status)
        })
        .collect()
}

fn can_patch(previous: &McpMetadata, scopes: &[String], expires_in_days: Option<i32>) -> bool {
    let subset = scopes.iter().all(|scope| previous.scopes.contains(scope));
    let same_expiry = previous.expiry.as_ref().is_some_and(|expiry| expiry.requested_days == expires_in_days);
    let narrowing = READONLY_SCOPES.iter().all(|scope| scopes.iter().any(|requested| requested == scope))
        && scopes.len() == READONLY_SCOPES.len()
        && previous.scopes.iter().any(|scope| scope == "keys:write" || scope == "settings:write");
    subset && (same_expiry || narrowing)
}

fn confirms_patch(token: &AgentToken, id: i64, scopes: &[String]) -> bool {
    token.id == id
        && token.status == "active"
        && token.revoked_at.is_none()
        && token.scopes.len() == scopes.len()
        && scopes.iter().all(|scope| token.scopes.contains(scope))
}

fn install(
    home: &Path,
    tool: McpTool,
    user_id: i64,
    origin: &str,
    snapshot: &Snapshot,
    expires_in_days: Option<i32>,
    created: &CreatedAgentToken,
) -> Result<McpToolStatus> {
    let _guard = state::lock_config()?;
    let state = load(home)?;
    let raw = snapshot.text();
    let previous = state.mcp.get(tool.id());
    let legacy = LegacyEntry::find(home, tool, previous)?;
    let previous = if legacy.is_some() && !is_connected(tool, raw, previous)? {
        None
    } else {
        previous
    };
    let (new, restore) = match tool {
        McpTool::Claude | McpTool::Antigravity => connect_json(tool, raw, origin, &created.token, previous)?,
        McpTool::Codex => connect_codex(raw, origin, &created.token, previous)?,
    };
    let token = &created.agent_token;
    let metadata = McpMetadata {
        token_id: token.id,
        token_prefix: token.token_prefix.clone(),
        scopes: token.scopes.clone(),
        user_id,
        origin: origin.trim_end_matches('/').into(),
        expiry: Some(McpExpiry { requested_days: expires_in_days }),
        restore,
    };
    let status = tool.status(home, true, Some(&metadata));
    apply_with_legacy(home, tool, state, snapshot, &new, Some(metadata), legacy)?;
    Ok(status)
}

pub async fn connect_tool(
    session: &StationSession,
    home: &Path,
    tool: McpTool,
    preset: &str,
    expires_in_days: Option<i32>,
) -> Result<McpConnectResult> {
    let req = &CreateAgentTokenRequest {
        name: format!("Cloudborne Desktop · {} MCP", tool.name()),
        scopes: preset_scopes(preset)?,
        expires_in_days,
        allowed_ips: None,
        source: Some("desktop_local_mcp".into()),
    };
    let _operation = MCP_OPERATION.lock().await;
    let (snapshot, previous, connected) = {
        let _guard = state::lock_config()?;
        let snapshot = Snapshot::read(&tool.path(home))?;
        let state = load(home)?;
        // PATCH alone cannot migrate the config or clean a legacy duplicate.
        let meta = state.mcp.get(tool.id());
        let connected = is_connected(tool, snapshot.text(), meta)?
            && LegacyEntry::find(home, tool, meta)?.is_none();
        (snapshot, state.mcp.get(tool.id()).cloned(), connected)
    };
    let user_id = session.active_identified().await?;
    let client = &session.client;
    let origin = client.origin();
    let same_owner = previous.as_ref().filter(|meta| meta.user_id == user_id && meta.origin == origin);
    if let Some(meta) = same_owner.filter(|meta| connected && can_patch(meta, &req.scopes, expires_in_days)) {
        let id = meta.token_id;
        let patch = &UpdateAgentTokenRequest { name: None, allowed_ips: None, scopes: Some(req.scopes.clone()) };
        let updated = session.authed_as(user_id, |a| async move { client.agent_token_update(&a, id, patch).await }).await;
        match updated {
            Err(error @ Error::Coded { .. }) => return Err(error),
            Ok(token) if confirms_patch(&token, id, &req.scopes) => {
                let still_active = session.active().await == Some(user_id);
                let _guard = state::lock_config()?;
                let mut state = load(home)?;
                let mut meta = meta.clone();
                meta.scopes.clone_from(&token.scopes);
                meta.token_prefix.clone_from(&token.token_prefix);
                let status = tool.status(home, true, Some(&meta));
                set_metadata(&mut state, tool.id().into(), Some(meta));
                state::save(home, &state)?;
                snapshot.check(&tool.path(home))?;
                if !still_active {
                    return Err(Error::Unauthorized);
                }
                return Ok(McpConnectResult { tool: status, token, previous_token_revoked: None, warning: None });
            }
            _ => {}
        }
    }

    snapshot.check(&tool.path(home))?;
    if session.active().await != Some(user_id) {
        return Err(Error::Unauthorized);
    }
    let created = session.authed_as(user_id, |a| async move { client.agent_token_create(&a, req).await }).await?;
    let installed = if session.active().await == Some(user_id) {
        install(home, tool, user_id, origin, &snapshot, expires_in_days, &created)
    } else {
        Err(Error::Unauthorized)
    };
    let status = match installed {
        Ok(status) => status,
        Err(error) => {
            let id = created.agent_token.id;
            if let Err(revoke_error) = revoke_token(session, user_id, id).await {
                return Err(Error::Other(format!("{error}. {}", revoke_warning(id, &revoke_error))));
            }
            return Err(error);
        }
    };
    let (previous_token_revoked, warning) = match previous {
        Some(meta) if meta.token_id != created.agent_token.id || meta.user_id != user_id || meta.origin != origin => {
            match revoke_previous(session, Some(user_id), &meta).await {
                Ok(()) => (Some(true), None),
                Err(error) => (Some(false), Some(error)),
            }
        }
        _ => (None, None),
    };
    Ok(McpConnectResult { tool: status, token: created.agent_token, previous_token_revoked, warning })
}

async fn revoke_token(session: &StationSession, user_id: i64, id: i64) -> Result<()> {
    let client = &session.client;
    session.authed_as(user_id, |a| async move { client.agent_token_revoke(&a, id).await }).await
}

fn revoke_warning(id: i64, error: &Error) -> String {
    let reason = match error {
        Error::Unauthorized => tr("账号未登录", "Account is signed out"),
        Error::Network(_) => tr("网络错误", "Network error"),
        _ => tr("中转站未确认撤销", "The relay did not confirm revocation"),
    };
    crate::tr_fmt!("令牌 {id} 未确认撤销（{reason}）", "Token {id} was not confirmed revoked ({reason})")
}

async fn revoke_previous(
    session: &StationSession,
    user_id: Option<i64>,
    meta: &McpMetadata,
) -> std::result::Result<(), String> {
    if user_id != Some(meta.user_id) || meta.origin != session.client.origin() {
        let id = meta.token_id;
        return Err(crate::tr_fmt!(
            "令牌 {id} 属于其他账号或中转站，无法撤销",
            "Token {id} belongs to a different account or relay and could not be revoked"
        ));
    }
    revoke_token(session, meta.user_id, meta.token_id).await.map_err(|error| revoke_warning(meta.token_id, &error))
}

pub async fn disconnect_tool(
    session: &StationSession,
    home: &Path,
    tool: McpTool,
    should_revoke: bool,
) -> Result<McpDisconnectResult> {
    let _operation = MCP_OPERATION.lock().await;
    let (tool, removed) = disconnect(home, tool)?;
    let mut result = McpDisconnectResult { tool, token_revoked: false, revoke_error: None, unrevoked_token_id: None };
    if let Some(meta) = removed.filter(|_| should_revoke) {
        match revoke_previous(session, session.active_identified().await.ok(), &meta).await {
            Ok(()) => result.token_revoked = true,
            Err(error) => {
                result.revoke_error = Some(error);
                result.unrevoked_token_id = Some(meta.token_id);
            }
        }
    } else if should_revoke {
        result.revoke_error = Some(tr("没有记录可撤销的令牌", "No tracked token to revoke").into());
    }
    Ok(result)
}

fn disconnect(home: &Path, tool: McpTool) -> Result<(McpToolStatus, Option<McpMetadata>)> {
    let _guard = state::lock_config()?;
    let state = load(home)?;
    let snapshot = Snapshot::read(&tool.path(home))?;
    let raw = snapshot.text();
    let metadata = state.mcp.get(tool.id());
    let legacy = LegacyEntry::find(home, tool, metadata)?;
    let new = match tool {
        McpTool::Antigravity if !is_connected(tool, raw, metadata)? => raw.to_owned(),
        McpTool::Claude | McpTool::Antigravity => disconnect_json(tool, raw, metadata)?,
        McpTool::Codex => disconnect_codex(raw, metadata)?,
    };
    let removed = metadata.cloned();
    if removed.is_some() || new != raw {
        apply_with_legacy(home, tool, state, &snapshot, &new, None, legacy)?;
    }
    Ok((tool.status(home, false, None), removed))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::api::test_relay;

    const ORIGIN: &str = "https://relay.example";

    fn connect(home: &Path, tool: McpTool, user_id: i64, origin: &str, created: &CreatedAgentToken) -> Result<McpToolStatus> {
        let snapshot = Snapshot::read(&tool.path(home))?;
        install(home, tool, user_id, origin, &snapshot, None, created)
    }

    fn created(id: i64, token: &str) -> CreatedAgentToken {
        let mut meta = test_relay::token();
        meta["id"] = json!(id);
        serde_json::from_value(json!({"token": token, "agent_token": meta})).unwrap()
    }

    fn relay_token(id: i64, preset: &str) -> Value {
        let mut token = test_relay::token();
        token["id"] = json!(id);
        token["scopes"] = json!(preset_scopes(preset).unwrap());
        token
    }

    #[tokio::test]
    async fn reconnect_narrows_in_place_and_persists_scopes() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Claude;
        let wide = relay_token(7, "key_manager");
        let narrow = relay_token(7, "readonly");
        let (origin, relay) = test_relay::serve(vec![
            test_relay::ok(json!({"token": "dummy-pat", "agent_token": wide})),
            test_relay::ok(narrow.clone()),
            test_relay::ok(narrow),
        ]).await;
        let session = crate::session::tests::session(home, &origin);
        crate::session::tests::sign_in(&session, 3).await;
        connect_tool(&session, home, tool, "key_manager", Some(30)).await.unwrap();
        let original = fs::read(tool.path(home)).unwrap();
        for days in [None, Some(30)] {
            let result = connect_tool(&session, home, tool, "readonly", days).await.unwrap();
            assert_eq!(result.token.id, 7);
            assert_eq!(result.previous_token_revoked, None);
            assert!(result.warning.is_none());
            assert_eq!(fs::read(tool.path(home)).unwrap(), original);
            assert_eq!(state::load(home).unwrap().mcp["claude"].scopes, READONLY_SCOPES);
        }
        let requests = relay.await.unwrap();
        assert!(requests[0].starts_with("POST /api/v1/user/agent-tokens "));
        for patch in &requests[1..] {
            assert!(patch.starts_with("PATCH /api/v1/user/agent-tokens/7 "));
            let body: Value = serde_json::from_str(patch.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(body, json!({"scopes": READONLY_SCOPES}));
        }
    }

    #[tokio::test]
    async fn reconnect_rotates_on_expiry_change_or_failed_patch_and_reports_revoke() {
        for (days, patch, revoke_ok) in [(Some(60), false, false), (Some(30), true, true)] {
            let home = tempfile::tempdir().unwrap();
            let home = home.path();
            let tool = McpTool::Claude;
            let mut responses = vec![test_relay::ok(json!({"token": "dummy-old", "agent_token": relay_token(7, "readonly")}))];
            if patch {
                responses.push(("404 Not Found", "{}".into()));
            }
            responses.push(test_relay::ok(json!({"token": "dummy-new", "agent_token": relay_token(8, "readonly")})));
            responses.push(test_relay::ok(json!({"id": 7, "revoked": revoke_ok})));
            let (origin, relay) = test_relay::serve(responses).await;
            let session = crate::session::tests::session(home, &origin);
            crate::session::tests::sign_in(&session, 3).await;
            connect_tool(&session, home, tool, "readonly", Some(30)).await.unwrap();
            let value = serde_json::to_value(connect_tool(&session, home, tool, "readonly", days).await.unwrap()).unwrap();
            assert_eq!(value["tool"]["token_id"], 8);
            assert_eq!(value["token"]["id"], 8);
            assert_eq!(value["previous_token_revoked"], revoke_ok);
            assert_eq!(value["warning"].is_null(), revoke_ok);
            if !revoke_ok {
                assert!(value["warning"].as_str().unwrap().contains('7'));
            }
            let config = fs::read_to_string(tool.path(home)).unwrap();
            assert!(config.contains("dummy-new") && !config.contains("dummy-old"));
            let requests = relay.await.unwrap();
            assert_eq!(requests.len(), if patch { 4 } else { 3 });
            if patch {
                assert!(requests[1].starts_with("PATCH /api/v1/user/agent-tokens/7 "));
            }
            assert!(requests[requests.len() - 2].starts_with("POST /api/v1/user/agent-tokens "));
            assert!(requests.last().unwrap().starts_with("DELETE /api/v1/user/agent-tokens/7 "));
        }
    }

    #[tokio::test]
    async fn connect_preserves_an_external_edit_during_pat_creation() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Claude;
        let path = tool.path(home);
        let external = r#"{"theme":"external edit"}"#;
        fs::write(&path, "{}").unwrap();
        let edit_path = path.clone();
        let (origin, relay) = test_relay::serve_with(
            vec![
                test_relay::ok(json!({"token": "dummy-pat", "agent_token": relay_token(7, "readonly")})),
                test_relay::ok(json!({"id": 7, "revoked": true})),
            ],
            move |request| {
                if request.starts_with("POST ") {
                    fs::write(&edit_path, external).unwrap();
                }
            },
        ).await;
        let session = crate::session::tests::session(home, &origin);
        crate::session::tests::sign_in(&session, 3).await;

        let error = connect_tool(&session, home, tool, "readonly", None).await.err().unwrap().to_string();
        assert!(error.contains("Please retry") || error.contains("请重试"), "{error}");
        assert_eq!(fs::read_to_string(path).unwrap(), external);
        assert!(!state::path(home).exists());
        let requests = relay.await.unwrap();
        assert!(requests[1].starts_with("DELETE /api/v1/user/agent-tokens/7 "));
    }

    #[tokio::test]
    async fn disconnect_serializes_confirmed_failed_and_skipped_revokes() {
        for (owner, matching_origin, should_revoke, confirmed) in [
            (3, true, true, true),
            (3, true, true, false),
            (4, true, true, false),
            (3, false, true, false),
            (3, true, false, false),
        ] {
            let home = tempfile::tempdir().unwrap();
            let home = home.path();
            let tool = McpTool::Claude;
            let sent = should_revoke && owner == 3 && matching_origin;
            let responses = if sent {
                vec![test_relay::ok(json!({"id": 7, "revoked": confirmed}))]
            } else {
                vec![]
            };
            let (origin, relay) = test_relay::serve(responses).await;
            let session = crate::session::tests::session(home, &origin);
            crate::session::tests::sign_in(&session, 3).await;
            crate::session::tests::sign_in(&session, 4).await;
            crate::session::tests::sign_in(&session, 3).await;
            let tracked_origin = if matching_origin { &origin } else { ORIGIN };
            connect(home, tool, owner, tracked_origin, &created(7, "dummy-pat")).unwrap();
            let result = serde_json::to_value(disconnect_tool(&session, home, tool, should_revoke).await.unwrap()).unwrap();
            assert_eq!(result["tool"]["connected"], false);
            assert_eq!(result["token_revoked"], confirmed);
            let failed = should_revoke && !confirmed;
            assert_eq!(result["unrevoked_token_id"], if failed { json!(7) } else { Value::Null });
            assert_eq!(result["revoke_error"].is_string(), failed);
            assert!(!fs::read_to_string(tool.path(home)).unwrap().contains("dummy-pat"));
            let requests = relay.await.unwrap();
            assert_eq!(requests.len(), usize::from(sent));
            if sent {
                assert!(requests[0].starts_with("DELETE /api/v1/user/agent-tokens/7 "));
                assert!(requests[0].contains("Bearer dummy-jwt-3"));
            }
        }
    }

    #[test]
    fn claude_merges_and_restores_prior_entry_after_reconnect() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Claude;
        let path = tool.path(home);
        let previous = json!({"type": "stdio", "command": "example"});
        let original = json!({"theme": "dark", "projects": {"demo": {}}, "mcpServers": {
            "cloudborne": previous, "another": {"type": "stdio", "command": "example2"}
        }});
        fs::write(&path, original.to_string()).unwrap();
        connect(home, tool, 3, ORIGIN, &created(7, "dummy-first")).unwrap();
        let status = connect(home, tool, 3, ORIGIN, &created(8, "dummy-second")).unwrap();
        let mut config: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            config["mcpServers"]["cloudborne"],
            json!({
                "type": "http", "url": "https://relay.example/api/v1/mcp", "headers": {"Authorization": "Bearer dummy-second"}
            })
        );
        assert_eq!(
            config["mcpServers"]["another"],
            original["mcpServers"]["another"]
        );
        assert_eq!(config["projects"], original["projects"]);
        assert_eq!(serde_json::to_value(status).unwrap()["token_id"], 8);
        let persisted = fs::read_to_string(state::path(home)).unwrap();
        assert!(!persisted.contains("dummy-first") && !persisted.contains("dummy-second"));
        assert_eq!(state::load(home).unwrap().mcp["claude"].token_id, 8);
        config["mcpServers"]["added"] = json!({"command": "added-during-install"});
        fs::write(&path, config.to_string()).unwrap();

        let (status, removed) = disconnect(home, tool).unwrap();
        assert!(!status.connected);
        assert_eq!(removed.unwrap().token_id, 8);
        let restored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        let mut expected = original;
        expected["mcpServers"]["added"] = config["mcpServers"]["added"].clone();
        assert_eq!(restored, expected);
        assert!(state::load(home).unwrap().mcp.is_empty());
        assert_eq!(
            fs::read_dir(home)
                .unwrap()
                .filter(|entry| entry
                    .as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".claude.json.cloudborne-backup-"))
                .count(),
            3
        );
    }

    #[test]
    fn claude_distinguishes_an_absent_entry_from_explicit_null() {
        for original in [
            json!({"theme": "light"}),
            json!({"mcpServers": {}}),
            json!({"mcpServers": {"cloudborne": null}}),
        ] {
            let home = tempfile::tempdir().unwrap();
            let home = home.path();
            let tool = McpTool::Claude;
            let path = tool.path(home);
            fs::write(&path, original.to_string()).unwrap();
            connect(home, tool, 3, ORIGIN, &created(7, "dummy-pat")).unwrap();
            disconnect(home, tool).unwrap();
            let restored: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
            assert_eq!(restored, original);
        }
    }

    #[test]
    fn claude_disconnect_keeps_a_user_replacement() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Claude;
        let path = tool.path(home);
        connect(home, tool, 3, ORIGIN, &created(7, "dummy-pat")).unwrap();
        assert!(statuses(home).unwrap()[0].connected);
        let user = r#"{"mcpServers":{"cloudborne":{"command":"manual"}}}"#;
        fs::write(&path, user).unwrap();
        assert!(!statuses(home).unwrap()[0].connected);
        disconnect(home, tool).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), user);
    }

    #[test]
    fn codex_inference_and_mcp_can_install_and_remove_in_either_order() {
        for mcp_first in [false, true] {
            let home = tempfile::tempdir().unwrap();
            let home = home.path();
            let tool = McpTool::Codex;
            let path = tool.path(home);
            let original = "# keep this comment\nmodel_provider = \"personal\"\n\n[mcp_servers.other]\ncommand = \"example\"\n";
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, original).unwrap();
            let inference = || tools::connect(ToolId::Codex, home, &tools::test_conn()).unwrap();
            let mcp = || connect(home, tool, 3, ORIGIN, &created(7, "dummy-pat")).unwrap();
            if mcp_first {
                mcp();
                inference();
            } else {
                inference();
                mcp();
            }
            let connected = fs::read_to_string(&path).unwrap();
            let doc = codex_toml(&connected).unwrap();
            assert!(fsx::has_block(&connected).unwrap());
            assert_eq!(
                doc["mcp_servers"]["other"]["command"].as_str(),
                Some("example")
            );
            let entry = &doc["mcp_servers"]["cloudborne"];
            assert_eq!(
                entry["url"].as_str(),
                Some("https://relay.example/api/v1/mcp")
            );
            let headers = entry["http_headers"].as_inline_table().unwrap();
            assert_eq!(headers["Authorization"].as_str(), Some("Bearer dummy-pat"));

            if mcp_first {
                tools::disconnect(ToolId::Codex, home).unwrap();
                assert!(statuses(home).unwrap()[1].connected);
                disconnect(home, tool).unwrap();
            } else {
                disconnect(home, tool).unwrap();
                assert!(tools::is_connected(ToolId::Codex, home).unwrap());
                assert!(fsx::has_block(&fs::read_to_string(&path).unwrap()).unwrap());
                tools::disconnect(ToolId::Codex, home).unwrap();
            }
            assert_eq!(fs::read_to_string(path).unwrap(), original);
        }
    }

    #[test]
    fn codex_reconnect_keeps_editable_content_outside_the_managed_block() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Codex;
        let path = tool.path(home);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original = "model = \"example\"";
        fs::write(&path, original).unwrap();
        connect(home, tool, 3, ORIGIN, &created(7, "dummy-first")).unwrap();
        connect(home, tool, 3, ORIGIN, &created(8, "dummy-second")).unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        assert_eq!(raw.matches(BEGIN).count(), 1);
        assert!(!raw.contains("dummy-first"));
        disconnect(home, tool).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), original);
    }

    #[test]
    fn codex_disconnect_rejects_a_key_reparented_after_the_marker() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Codex;
        let path = tool.path(home);
        let original = "[mcp_servers.other]\ncommand = \"example\"\n";
        fsx::write_atomic(&path, original).unwrap();
        connect(home, tool, 3, ORIGIN, &created(7, "dummy-pat")).unwrap();
        let edited = format!("{}timeout = 5\n", fs::read_to_string(&path).unwrap());
        fs::write(&path, &edited).unwrap();

        let error = disconnect(home, tool).err().unwrap().to_string();
        assert!(error.contains("table ownership") || error.contains("配置的归属"), "{error}");
        assert_eq!(fs::read_to_string(path).unwrap(), edited);
        assert_eq!(state::load(home).unwrap().mcp["codex"].token_id, 7);
    }

    #[test]
    fn claude_never_snapshots_credentials_from_an_unmanaged_entry() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Claude;
        let path = tool.path(home);
        for key in ["Headers", "eNv", "Authorization", "TOKEN", "Secret", "KEY"] {
            let raw = json!({"mcpServers":{"cloudborne":{"nested":[{(key):"dummy-sensitive"}]}}}).to_string();
            fs::write(&path, &raw).unwrap();
            let error = connect(home, tool, 3, ORIGIN, &created(7, "dummy-pat")).err().unwrap().to_string();
            assert!(error.contains("credential settings") || error.contains("凭据配置"), "{error}");
            assert!(!error.contains("dummy-sensitive"));
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
            assert!(!state::path(home).exists());
        }
    }

    #[test]
    fn stale_snapshot_leaves_external_config_and_metadata_intact() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Claude;
        let path = tool.path(home);
        let absent = Snapshot::read(&path).unwrap();
        fs::write(&path, "").unwrap();
        assert!(absent.check(&path).is_err());

        connect(home, tool, 3, ORIGIN, &created(7, "dummy-pat")).unwrap();
        let snapshot = Snapshot::read(&path).unwrap();
        let original = fs::read_to_string(state::path(home)).unwrap();
        fs::write(&path, b"external edit").unwrap();
        let error = apply(home, tool, load(home).unwrap(), &snapshot, "{}", None).unwrap_err();
        let error = error.to_string();
        assert!(error.contains("Please retry") || error.contains("请重试"), "{error}");
        assert_eq!(fs::read(&path).unwrap(), b"external edit");
        assert_eq!(fs::read_to_string(state::path(home)).unwrap(), original);
    }

    #[test]
    fn invalid_or_conflicting_configs_are_left_untouched() {
        for (tool, original) in [
            (McpTool::Claude, r#"{"mcpServers":[]}"#),
            (
                McpTool::Codex,
                "[mcp_servers.cloudborne]\nurl = \"https://personal.example\"\n",
            ),
            (McpTool::Codex, "# >>> cloudborne-mcp\n"),
            (McpTool::Codex, "model = [\n"),
        ] {
            let home = tempfile::tempdir().unwrap();
            let path = tool.path(home.path());
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, original).unwrap();
            assert!(connect(home.path(), tool, 3, ORIGIN, &created(7, "dummy-pat")).is_err());
            assert_eq!(fs::read_to_string(path).unwrap(), original);
            assert!(!state::path(home.path()).exists());
        }
    }

    #[test]
    fn codex_mcp_parse_error_contains_only_config_location() {
        let raw = "[mcp_servers.cloudborne]\nhttp_headers = { Authorization = \"Bearer dummy-sensitive\"\n";
        let error = codex_toml(raw).unwrap_err();
        let ipc = serde_json::to_string(&error).unwrap();
        assert!(ipc.contains("~/.codex/config.toml (line 2, column "));
        assert!(!ipc.contains("dummy-sensitive"));
        assert!(!ipc.contains("Authorization"));
    }

    #[test]
    fn antigravity_disconnect_handles_legacy_only_duplicates_and_user_replacements() {
        for mode in ["legacy", "duplicate", "replacement"] {
            let tmp = tempfile::tempdir().unwrap();
            let home = tmp.path();
            let tool = McpTool::Antigravity;
            let path = tool.path(home);
            let legacy = tools::antigravity::legacy_mcp_path(home);
            let other = r#"{"mcpServers":{"other":{"command":"keep"}}}"#;
            fsx::write_atomic(&path, other).unwrap();
            connect(home, tool, 3, ORIGIN, &created(7, "dummy")).unwrap();
            fsx::write_atomic(&legacy, &fsx::read_or_empty(&path).unwrap()).unwrap();
            if mode == "legacy" {
                fsx::write_atomic(&path, other).unwrap();
            } else if mode == "replacement" {
                fsx::write_atomic(&legacy, r#"{"mcpServers":{"cloudborne":{"command":"mine"}}}"#).unwrap();
            }
            let status = &statuses(home).unwrap()[2];
            assert!(status.connected);
            assert_eq!(status.config_path, if mode == "legacy" { &legacy } else { &path }.display().to_string());
            disconnect(home, tool).unwrap();
            assert!(!statuses(home).unwrap()[2].connected);
            let old = server_json(&fsx::read_or_empty(&legacy).unwrap()).unwrap();
            if mode == "replacement" {
                assert_eq!(old["mcpServers"]["cloudborne"]["command"], "mine");
            } else {
                assert_eq!(old, server_json(other).unwrap());
            }
            assert_eq!(server_json(&fsx::read_or_empty(&path).unwrap()).unwrap(), server_json(other).unwrap());
        }
    }

    #[test]
    fn antigravity_upgrade_keeps_separate_restore_values_for_each_path() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let tool = McpTool::Antigravity;
        let path = tool.path(home);
        let legacy = tools::antigravity::legacy_mcp_path(home);
        let old = r#"{"mcpServers":{"cloudborne":{"command":"old"}}}"#;
        let new = r#"{"mcpServers":{"cloudborne":{"command":"new"}}}"#;
        fsx::write_atomic(&path, old).unwrap();
        connect(home, tool, 3, ORIGIN, &created(7, "dummy")).unwrap();
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::rename(&path, &legacy).unwrap();
        fsx::write_atomic(&path, new).unwrap();
        connect(home, tool, 3, ORIGIN, &created(8, "rotated")).unwrap();
        let status = &statuses(home).unwrap()[2];
        assert!(status.connected);
        assert_eq!(status.token_id, Some(8));
        assert_eq!(status.config_path, path.display().to_string());
        assert_eq!(server_json(&fsx::read_or_empty(&legacy).unwrap()).unwrap(), server_json(old).unwrap());
        disconnect(home, tool).unwrap();
        assert_eq!(server_json(&fsx::read_or_empty(&path).unwrap()).unwrap(), server_json(new).unwrap());
    }

    #[tokio::test]
    async fn antigravity_reconnect_cleans_duplicates_even_when_patch_is_eligible() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let tool = McpTool::Antigravity;
        let path = tool.path(home);
        let legacy = tools::antigravity::legacy_mcp_path(home);
        let (origin, relay) = test_relay::serve(vec![
            test_relay::ok(json!({"token":"dummy","agent_token":relay_token(7,"readonly")})),
            test_relay::ok(json!({"token":"rotated","agent_token":relay_token(8,"readonly")})),
            test_relay::ok(json!({"id":7,"revoked":true})),
        ]).await;
        let session = crate::session::tests::session(home, &origin);
        crate::session::tests::sign_in(&session, 3).await;
        fsx::write_atomic(&legacy, "{}").unwrap();
        connect_tool(&session, home, tool, "readonly", None).await.unwrap();
        assert!(path.exists());
        fsx::write_atomic(&legacy, &fsx::read_or_empty(&path).unwrap()).unwrap();
        let result = connect_tool(&session, home, tool, "readonly", None).await.unwrap();
        assert_eq!(result.previous_token_revoked, Some(true));
        assert!(server_entry(&server_json(&fsx::read_or_empty(&legacy).unwrap()).unwrap()).is_none());
        assert!(statuses(home).unwrap()[2].connected);
        assert!(relay.await.unwrap()[1].starts_with("POST "));
    }

    #[test]
    fn antigravity_mcp_restores_the_existing_entry() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let tool = McpTool::from_id("antigravity").unwrap();
        let path = tool.path(home);
        let original = json!({"mcpServers":{"cloudborne":{"command":"old"},"other":{}}});
        fsx::write_atomic(&path, &format!("\u{feff}{original}")).unwrap();
        connect(home, tool, 3, ORIGIN, &created(7, "dummy-pat")).unwrap();
        assert!(statuses(home).unwrap()[2].connected);
        let doc = server_json(&fsx::read_or_empty(&path).unwrap()).unwrap();
        assert_eq!(doc["mcpServers"]["cloudborne"]["serverUrl"], url(ORIGIN));
        assert_eq!(doc["mcpServers"]["cloudborne"]["disabled"], false);
        connect(home, tool, 3, ORIGIN, &created(8, "replacement")).unwrap();
        assert!(fs::read_dir(path.parent().unwrap()).unwrap().flatten().any(|p|p.file_name().to_string_lossy().contains(fsx::BACKUP_MARKER)));
        disconnect(home,tool).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&fsx::read_or_empty(&path).unwrap()).unwrap(),original);
        assert!(!statuses(home).unwrap()[2].connected);
    }

    #[test]
    fn inference_state_round_trips_with_mcp_metadata() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let original = json!({"previous": {"pi": {"defaultModel": "example"}}});
        fsx::write_atomic(&state::path(home), &original.to_string()).unwrap();
        assert!(state::load(home).unwrap().mcp.is_empty());
        connect(home, McpTool::Claude, 3, ORIGIN, &created(7, "dummy-pat")).unwrap();
        tools::connect(ToolId::Claude, home, &tools::test_conn()).unwrap();
        assert_eq!(state::load(home).unwrap().mcp["claude"].token_id, 7);
        assert!(statuses(home).unwrap()[0].connected);
        tools::disconnect(ToolId::Claude, home).unwrap();
        assert!(statuses(home).unwrap()[0].connected);
        disconnect(home, McpTool::Claude).unwrap();
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(state::path(home)).unwrap()).unwrap();
        assert_eq!(saved, original);
    }

    #[test]
    fn interrupted_state_write_recovers_on_either_side_of_the_config_rename() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tool = McpTool::Claude;
        let (new, restore) = connect_json(McpTool::Claude, "", ORIGIN, "dummy-pat", None).unwrap();
        let state = state::State {
            pending_mcp: Some(McpChange {
                tool: tool.id().into(),
                after: hash(&new),
                next: Some(McpMetadata {
                    token_id: 7,
                    token_prefix: "dummy".into(),
                    scopes: vec!["profile:read".into()],
                    user_id: 3,
                    origin: ORIGIN.into(),
                    expiry: None,
                    restore,
                }),
            }),
            ..Default::default()
        };
        state::save(home, &state).unwrap();
        assert!(!statuses(home).unwrap()[0].connected);
        fs::write(tool.path(home), new).unwrap();
        let status = &statuses(home).unwrap()[0];
        assert!(status.connected);
        assert_eq!(status.token_id, Some(7));
        disconnect(home, tool).unwrap();
        assert!(state::load(home).unwrap().pending_mcp.is_none());
        assert_eq!(
            server_json(&fs::read_to_string(tool.path(home)).unwrap()).unwrap(),
            Map::new()
        );
    }
}
