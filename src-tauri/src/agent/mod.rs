//! Per-owner coding sessions. Built-in turns stream directly from the relay.
//! CLI turns run with isolated configuration and a session-specific directory.
//! All drivers publish the same transcript and cancellation protocol.

mod appserver;
mod builtin;
mod guardrails;
mod cli;
mod protocol;
mod permissions;
mod search;
use permissions::PermissionMode;
pub mod catalog;
mod instructions;
pub mod skills;
pub mod memory;
pub mod memory_jobs;
mod runtime;
pub mod store;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, Mutex, Notify};

use crate::error::{Error, Result};
use crate::lang::tr;
use crate::tools;

fn default_credential_kind() -> String { "cloudborne".into() }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CustomWireProtocol {
    OpenaiChat,
    OpenaiResponses,
    AnthropicMessages,
    Gemini,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialSelection {
    #[serde(default = "default_credential_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
}

impl Default for CredentialSelection {
    fn default() -> Self { Self { kind: default_credential_kind(), key_id: None } }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomApiKeyProfile {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub wire: CustomWireProtocol,
    pub masked_key: String,
    pub models: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveCustomApiKeyInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub wire: CustomWireProtocol,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
}

pub use store::{Session as StoredSession, Summary};

pub use protocol::Event;

#[derive(Debug, Clone, Deserialize)]
pub struct Attachment {
    /// `data:image/...;base64,...`
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextAttachment {
    pub name: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SteerOptions {
    pub session: String,
    pub id: String,
    pub prompt: String,
    #[serde(default)]
    pub images: Vec<Attachment>,
    #[serde(default)]
    pub attachments: Vec<TextAttachment>,
    #[serde(default)]
    pub interrupt: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SteerResult {
    pub accepted: bool,
}

#[derive(Debug, Deserialize)]
pub struct SendOptions {
    pub session: String,
    pub prompt: String,
    #[serde(default)]
    pub images: Vec<Attachment>,
    #[serde(default)]
    pub attachments: Vec<TextAttachment>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub workdir: Option<String>,
    #[serde(default,alias="useWorktree")]
    pub use_worktree: Option<bool>,
    #[serde(default)]
    pub effort: String,
    #[serde(default)]
    pub lang: String,
    #[serde(default)]
    pub clarify: Option<bool>,
    #[serde(default, alias = "permissionMode")]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub credential: Option<CredentialSelection>,
}

type RunKey = (store::Owner, String);

pub(crate) fn codex_effort(model: &str, effort: &str) -> &'static str {
    match effort {
        "minimal" | "low" => "low", "medium" => "medium", "high" => "high", "xhigh" => "xhigh",
        "max" | "ultra" if model.to_ascii_lowercase().contains("gpt-6") || model.to_ascii_lowercase().contains("astra") => "max",
        "max" | "ultra" => "xhigh", _ => "medium",
    }
}

struct RunningTurn {
    // Deletion waits for the worker to release the checkout, including a
    // worktree that was still being created when the session disappeared.
    deleted: Option<oneshot::Sender<Option<(String, String)>>>,
    stop: Option<oneshot::Sender<()>>,
    answers: mpsc::UnboundedSender<appserver::Answer>,
    builtin_active: bool,
    steers: Vec<SteerOptions>,
    interrupt: Arc<Notify>,
}

impl RunningTurn {
    fn accepts_steers(&self) -> bool {
        self.builtin_active && self.stop.is_some()
    }

    fn close_builtin(&mut self) {
        self.builtin_active = false;
        self.steers.clear();
    }
}

enum Drain {
    Interrupt,
    AfterTools,
    Finish,
}

/// Guard task approvals and turn lifecycle with the same lock so a late
/// answer cannot restore an approval after deletion. Never saved to Session.
#[derive(Default)]
struct RunState {
    turns: HashMap<RunKey, RunningTurn>,
    mutating: HashSet<RunKey>,
    exec_approvals: HashSet<RunKey>,
    file_edit_approvals: HashSet<RunKey>,
    auto_updating: bool,
}

#[derive(Default)]
pub struct Runs {
    state: std::sync::Mutex<RunState>,
    /// Serialises runtime downloads.
    install: Mutex<()>,
}

pub type SharedRuns = Arc<Runs>;

pub struct WorkdirChange<'a> {
    runs: &'a Runs,
    key: RunKey,
}

impl Drop for WorkdirChange<'_> {
    fn drop(&mut self) {
        self.runs.state().mutating.remove(&self.key);
    }
}

pub struct AutoUpdateGuard<'a> {
    runs: &'a Runs,
    committed: bool,
}

impl AutoUpdateGuard<'_> {
    pub fn commit_installed(&mut self) {
        self.committed = true;
    }
}

impl Drop for AutoUpdateGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            self.runs.state().auto_updating = false;
        }
    }
}

impl Runs {
    fn state(&self) -> std::sync::MutexGuard<'_, RunState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn has_active(&self) -> bool {
        let state = self.state();
        !state.turns.is_empty() || !state.mutating.is_empty()
    }

    pub fn try_begin_workdir_change(&self, owner: &store::Owner, id: &str) -> Result<WorkdirChange<'_>> {
        let key = (owner.clone(), id.to_owned());
        let mut state = self.state();
        if state.auto_updating || state.turns.contains_key(&key) || !state.mutating.insert(key.clone()) {
            return Err(Error::Other(tr("该任务正忙", "This task is busy").into()));
        }
        Ok(WorkdirChange { runs: self, key })
    }

    /// Atomically verifies no turn is running and blocks new `reserve()` calls while an automatic update installs.
    pub fn try_begin_auto_update(&self) -> Option<AutoUpdateGuard<'_>> {
        let mut state = self.state();
        if !state.turns.is_empty() || !state.mutating.is_empty() || state.auto_updating {
            return None;
        }
        state.auto_updating = true;
        Some(AutoUpdateGuard { runs: self, committed: false })
    }

    pub fn release_auto_update(&self) {
        self.state().auto_updating = false;
    }

    pub fn clear_owner(&self, owner: &store::Owner) {
        let mut state = self.state();
        state.file_edit_approvals.retain(|(account, _)| account != owner);
        state.exec_approvals.retain(|(account, _)| account != owner);
        // Keep each reservation until its worker exits. Taking the stop sender
        // also prevents a late confirmation from restoring the approval.
        for ((account, _), turn) in &mut state.turns {
            if account == owner {
                signal_stop(Some(turn));
            }
        }
    }
}

// Register before the first catalog request. A dropped IPC future, a failed
// preparation or a finished worker must all release the same reservation.
struct Reservation {
    runs: SharedRuns,
    key: RunKey,
}

impl Reservation {
    fn begin_builtin(&self) {
        if let Some(turn) = self.runs.state().turns.get_mut(&self.key) {
            turn.builtin_active = turn.stop.is_some();
        }
    }

    fn end_builtin(&self) {
        if let Some(turn) = self.runs.state().turns.get_mut(&self.key) {
            turn.close_builtin();
        }
    }

    fn drain(&self, when: Drain) -> Vec<SteerOptions> {
        let mut state = self.runs.state();
        let turn = state.turns.get_mut(&self.key).expect("reserved turn");
        match when {
            Drain::Interrupt if !turn.steers.iter().any(|s| s.interrupt) => return vec![],
            // Checking for the last steer and closing intake must be atomic.
            Drain::Finish if turn.steers.is_empty() => turn.builtin_active = false,
            _ => (),
        }
        std::mem::take(&mut turn.steers)
    }

    async fn interrupted(&self) -> Vec<SteerOptions> {
        let wake = self.runs.state().turns[&self.key].interrupt.clone();
        loop {
            // A notification may belong to a recalled or already consumed
            // steer. Only a successful drain can cancel the current operation.
            let steers = self.drain(Drain::Interrupt);
            if !steers.is_empty() {
                return steers;
            }
            wake.notified().await;
        }
    }

    fn is_stopped(&self) -> bool {
        self.runs.state().turns.get(&self.key).is_none_or(|turn| turn.stop.is_none())
    }

    fn edits_allowed(&self) -> bool {
        self.runs.state().file_edit_approvals.contains(&self.key)
    }

    fn allow_task_edits(&self) -> bool {
        let mut state = self.runs.state();
        if !state.turns.get(&self.key).is_some_and(|t| t.stop.is_some()) {
            return false;
        }
        state.file_edit_approvals.insert(self.key.clone());
        true
    }

    fn exec_allowed(&self) -> bool {
        self.runs.state().exec_approvals.contains(&self.key)
    }

    fn allow_task_exec(&self) -> bool {
        let mut state = self.runs.state();
        if !state.turns.get(&self.key).is_some_and(|t| t.stop.is_some()) {
            return false;
        }
        state.exec_approvals.insert(self.key.clone());
        true
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.runs.state().turns.remove(&self.key);
    }
}

pub struct Registered {
    reservation: Reservation,
    pub stop: oneshot::Receiver<()>,
    answers: mpsc::UnboundedReceiver<appserver::Answer>,
}

pub fn reserve(runs: SharedRuns, owner: &store::Owner, id: &str) -> Result<Registered> {
    let key = (owner.clone(), id.to_owned());
    let (stop_tx, stop) = oneshot::channel();
    let (answer_tx, answers) = mpsc::unbounded_channel();
    {
        let mut state = runs.state();
        if state.auto_updating {
            return Err(Error::Other(
                tr("正在安装更新，应用即将重启", "Installing update; the app is restarting").into(),
            ));
        }
        if state.turns.contains_key(&key) || state.mutating.contains(&key) {
            return Err(Error::Other(tr("该任务仍在运行", "This task is already running").into()));
        }
        state.turns.insert(key.clone(), RunningTurn {
            deleted: None, stop: Some(stop_tx), answers: answer_tx,
            builtin_active: false, steers: vec![], interrupt: Arc::new(Notify::new()),
        });
    }
    Ok(Registered { reservation: Reservation { runs, key }, stop, answers })
}

/// Whether the given owner's session currently has an active turn in flight.
pub async fn is_running(runs: &Runs, owner: &store::Owner, id: &str) -> bool {
    runs.state().turns.contains_key(&(owner.clone(), id.to_owned()))
}

/// `<app data>/agent`, holding the runtime, Codex's home and our sessions.
pub fn root() -> PathBuf {
    if let Some(home) = std::env::var_os("CLOUDBORNE_HOME") {
        return PathBuf::from(home).join(".cloudborne-desktop/agent");
    }
    let base = dirs::data_dir().unwrap_or_else(|| tools::home_dir().join(".cloudborne-desktop"));
    let name = if cfg!(debug_assertions) { "cn.cloudborne.desktop.dev" } else { "cn.cloudborne.desktop" };
    base.join(name).join("agent")
}

fn codex_home(root: &Path, owner: &store::Owner) -> PathBuf {
    let relay = format!("{:x}", Sha256::digest(owner.origin.as_bytes()));
    root.join("codex-home").join(relay).join(owner.account_id.to_string())
}

const PROVIDER: &str = "cloudborne";
const KEY_ENV: &str = "CLOUDBORNE_AGENT_KEY";
const PAT_ENV: &str = "CLOUDBORNE_AGENT_PAT";

/// Return the API base used by OpenAI-compatible clients.  Provider presets
/// frequently already include their version path, so appending `/v1` blindly
/// creates unusable URLs such as `/v1/v1` and `/v4/v1`.
pub(crate) fn api_v1_base(base: &str) -> String {
    let base = base.trim_end_matches('/');
    if base.ends_with("/v1") || base.ends_with("/v4") || base.ends_with("/v1beta") {
        base.to_owned()
    } else {
        format!("{base}/v1")
    }
}

/// Join an API endpoint while avoiding a duplicated version prefix.  A base
/// ending in `/v1`, `/v4`, or `/v1beta` owns the version segment, therefore a
/// path beginning with one of those segments contributes only its remainder.
pub(crate) fn join_api_url(base: &str, endpoint: &str) -> String {
    let base = base.trim_end_matches('/');
    let endpoint = format!("/{}", endpoint.trim_start_matches('/'));
    let versioned_base = base.ends_with("/v1") || base.ends_with("/v4") || base.ends_with("/v1beta");
    let endpoint = if versioned_base {
        endpoint
            .strip_prefix("/v1beta")
            .or_else(|| endpoint.strip_prefix("/v1"))
            .or_else(|| endpoint.strip_prefix("/v4"))
            .filter(|rest| !rest.is_empty())
            .unwrap_or(endpoint.as_str())
    } else {
        endpoint.as_str()
    };
    format!("{base}{endpoint}")
}

/// Our Codex home's config: the relay as the only provider, nothing that
/// phones home or nags about updates. The model may ask the user questions
/// in any turn, not only in plan mode. Memories stay off: on startup they run
/// a hidden consolidation agent on another model, billed to the user's key.
///
/// Codex trusts the folder it runs in and then layers `<folder>/.codex/config.toml`
/// over this file. Run in the home folder, that is the user's own Codex config
/// (their MCP servers, memories, features), so `work` is marked untrusted.
fn write_config(home: &Path, origin: &str, work: &Path, has_cloudborne_mcp: bool) -> Result<()> {
    let base = toml_string(&api_v1_base(origin));
    let work = toml_string(&work.to_string_lossy());
    let mut text = format!(
        "model_provider = \"{PROVIDER}\"\n\
         check_for_update_on_startup = false\n\
         suppress_unstable_features_warning = true\n\
         \n\
         [model_providers.{PROVIDER}]\n\
         name = \"Cloudborne\"\n\
         base_url = {base}\n\
         wire_api = \"responses\"\n\
         env_key = \"{KEY_ENV}\"\n\
         requires_openai_auth = false\n\
         http_headers = {{ 'x-openai-actor-authorization' = 'local-image-extension' }}\n\
         \n\
         [analytics]\n\
         enabled = false\n\
         \n\
         [feedback]\n\
         enabled = false\n\
         \n\
         [features]\n\
         default_mode_request_user_input = true\n\
         memories = false\n\
         \n\
         [shell_environment_policy]\n\
         exclude = [\"{PAT_ENV}\", \"{KEY_ENV}\"]\n\
         \n\
         [projects.{work}]\n\
         trust_level = \"untrusted\"\n"
    );
    if has_cloudborne_mcp {
        let endpoint = toml_string(&crate::mcp::url(origin));
        text.push_str(&format!("\n[mcp_servers.cloudborne]\nurl = {endpoint}\nbearer_token_env_var = \"{PAT_ENV}\"\n"));
    }
    crate::fsx::write_atomic(&home.join("config.toml"), &text)
}

fn has_symlink_under(path: &Path, root: &Path) -> bool {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if std::fs::symlink_metadata(candidate).is_ok_and(|m| m.file_type().is_symlink()) {
            return true;
        }
        if candidate == root {
            break;
        }
        current = candidate.parent();
    }
    false
}

fn copy_if_present_under(source: &Path, root: &Path, destination: &Path) -> Result<bool> {
    if has_symlink_under(source, root) {
        return Err(Error::Config("Refusing symlinked local Codex credential file".into()));
    }
    let Ok(metadata) = std::fs::symlink_metadata(source) else { return Ok(false) };
    if !metadata.file_type().is_file() || metadata.len() > 256 * 1024 { return Ok(false) };
    let contents = std::fs::read_to_string(source).map_err(|e| Error::io(source, e))?;
    crate::fsx::write_private(destination, &contents)?;
    Ok(true)
}

fn write_local_codex_config(home: &Path, work: &Path) -> Result<()> {
    let user_home = tools::home_dir();
    let auth_source = tools::codex::auth_path(&user_home);
    let source = tools::codex::config_path(&user_home);
    if has_symlink_under(&auth_source, &user_home) || has_symlink_under(&source, &user_home) {
        return Err(Error::Config("Refusing symlinked local Codex configuration".into()));
    }
    let _ = copy_if_present_under(&auth_source, &user_home, &home.join("auth.json"))?;
    let raw = match std::fs::symlink_metadata(&source) {
        Ok(meta) if meta.file_type().is_file() && meta.len() <= 256 * 1024 => crate::fsx::read_or_empty(&source)?,
        _ => String::new(),
    };
    let stripped = crate::fsx::strip_block(&raw)?;
    let mut doc: toml_edit::DocumentMut = if stripped.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        crate::fsx::parse_toml(&stripped, "~/.codex/config.toml")?
    };
    doc.remove("model_provider");
    if let Some(providers) = doc.get_mut("model_providers").and_then(toml_edit::Item::as_table_like_mut) {
        providers.remove("cloudborne");
        if providers.is_empty() {
            doc.remove("model_providers");
        }
    }
    let work_key = work.to_string_lossy().to_string();
    let projects = doc["projects"].or_insert(toml_edit::table());
    let table = projects.as_table_like_mut().ok_or_else(|| Error::Config("Codex projects must be a table".into()))?;
    if table.get(&work_key).is_none() {
        table.insert(&work_key, toml_edit::table());
    }
    table.get_mut(&work_key).and_then(toml_edit::Item::as_table_like_mut)
        .ok_or_else(|| Error::Config("Codex project must be a table".into()))?
        .insert("trust_level", toml_edit::value("untrusted"));
    crate::fsx::write_private(&home.join("config.toml"), &doc.to_string())
}

/// Writes data-URL screenshots to temp files for `--image`.
fn save_images(dir: &Path, images: &[Attachment]) -> Result<Vec<PathBuf>> {
    std::fs::create_dir_all(dir).map_err(|e| Error::io(dir, e))?;
    images
        .iter()
        .enumerate()
        .map(|(i, a)| {
            let (head, b64) = a.data.split_once(',').ok_or_else(|| Error::Other("bad image".into()))?;
            let ext = match head {
                h if h.contains("image/jpeg") => "jpg",
                h if h.contains("image/gif") => "gif",
                h if h.contains("image/webp") => "webp",
                _ => "png",
            };
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| Error::Other(e.to_string()))?;
            let p = dir.join(format!("{i}.{ext}"));
            std::fs::write(&p, bytes).map_err(|e| Error::io(&p, e))?;
            Ok(p)
        })
        .collect()
}

/// Sorts a Codex failure message into what the user can do about it.
pub fn classify(message: &str) -> &'static str {
    let m = message.to_ascii_lowercase();
    if m.starts_with("401 ") || m.contains("http 401") || m.contains("status 401") {
        "auth"
    } else if m.contains(" 402") || m.contains("insufficient balance") || m.contains("quota exceeded") || m.contains("insufficient_quota") {
        "balance"
    } else if m.contains(" 401") || m.contains("unauthorized") || m.contains("invalid api key") {
        "auth"
    } else if m.contains(" 429") || m.contains("rate limit") || m.contains("too many requests") {
        "rate"
    } else if m.contains("connection failed") || m.contains("error sending request") || m.contains("timed out") || m.contains("dns") {
        "network"
    } else {
        "other"
    }
}

/// Codex reports transient retries as top-level `error` events; only the
/// last one before `turn.failed` matters, and that arrives inside it.
fn is_retry_notice(msg: &str) -> bool {
    msg.starts_with("Reconnecting...")
}

pub async fn compact_session(
    root: &Path,
    runs: &Runs,
    owner: &store::Owner,
    id: &str,
    prep: &Prepared,
    model: Option<&str>,
) -> Result<(String, usize, store::Session)> {
    let _change = runs.try_begin_workdir_change(owner, id)?;
    let mut session = store::for_turn(root, id, owner)?.ok_or_else(|| Error::Other(tr("找不到这个任务", "Task not found").into()))?;
    let compacted_turns = session.turns.len().saturating_sub(2);
    if compacted_turns == 0 || session.compacted_through_turn.is_some_and(|through| through >= compacted_turns) {
        return Ok((session.compacted_summary.clone().unwrap_or_default(), 0, session));
    }

    const SOURCE_LIMIT: usize = 64 * 1024;
    let start = session.compacted_through_turn.unwrap_or(0).min(compacted_turns);
    let mut source = String::new();
    if let Some(prev) = session.compacted_summary.as_deref() {
        source.push_str("Previous summary:\n");
        source.push_str(&protocol::scrub(prev));
        source.push('\n');
    }
    for turn in session.turns.iter().take(compacted_turns).skip(start) {
        if source.len() >= SOURCE_LIMIT { break; }
        source.push_str("Goal: ");
        source.push_str(&protocol::scrub(&turn.prompt));
        source.push('\n');
        for item in &turn.items {
            if source.len() >= SOURCE_LIMIT { break; }
            if let Some(text) = item.get("text").and_then(Value::as_str) {
                source.push_str(&protocol::scrub(text));
                source.push('\n');
            }
            if let Some(path) = item.pointer("/changes/0/path").and_then(Value::as_str) {
                source.push_str("Modified file: ");
                source.push_str(&protocol::scrub(path));
                source.push('\n');
            }
        }
    }
    if source.len() > SOURCE_LIMIT {
        source.truncate(source.floor_char_boundary(SOURCE_LIMIT));
    }
    let fallback = format!(
        "Goal\n{}\nDecisions\nPreserve the completed work recorded above.\nModified Files\nSee the recorded file changes above.\nCurrent State\nEarlier turns were compacted while the latest two remain visible.\nNext Steps\nContinue from the newest turn and verify any pending work.",
        source.lines().find(|line| line.starts_with("Goal: ")).unwrap_or("Goal: continue the task").trim_start_matches("Goal: ")
    );
    let resolved_model = model
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .or_else(|| session.model.as_deref().filter(|m| !m.trim().is_empty()))
        .unwrap_or_default()
        .to_owned();
    let opts = SendOptions {
        session: id.to_owned(), prompt: format!(
            "Summarize these earlier coding turns into exactly five concise sections named Goal, Decisions, Modified Files, Current State, Next Steps. Omit secrets.\n{source}"
        ),
        images: vec![], attachments: vec![], model: resolved_model,
        harness: Some("builtin".into()), workdir: session.workdir.clone(), use_worktree: None,
        effort: "low".into(), lang: "en".into(), clarify: Some(false), permission_mode: Some("workspace".into()), credential: None,
    };
    let summary = if opts.model.is_empty() {
        fallback
    } else {
        let wire = protocol::Wire::for_prepared(prep);
        let channel = Channel::new(|_| Ok(()));
        let mut activity = protocol::Activity::new(&channel);
        let history = vec![serde_json::json!({"role":"user","content":opts.prompt})];
        match wire.stream_scoped(prep, &opts, &history, "Return only the requested five-section summary.", protocol::ToolScope::None, &mut activity, |_, _| {}).await {
            Ok(reply) if !reply.text.trim().is_empty() => protocol::scrub_with_key(&reply.text, &prep.api_key),
            _ => fallback,
        }
    };
    let summary = protocol::scrub_with_key(&summary, &prep.api_key);
    session.compacted_summary = Some(summary.clone());
    session.compacted_through_turn = Some(compacted_turns);
    if let Some(last) = session.turns.last_mut() {
        last.items.push(serde_json::json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "type": "compaction",
            "compacted_turns": compacted_turns,
            "summary": summary,
        }));
    }
    store::save_if_present(root, &session)?;
    Ok((summary, compacted_turns, session))
}

#[derive(Clone)]
pub struct Prepared {
    pub network: crate::station::NetworkConfig,
    pub http: reqwest::Client,
    pub vendor: String,
    pub api_key: String,
    pub owner: store::Owner,
    pub agent_pat: Option<String>,
    pub gateway_session: Option<Arc<crate::session::StationSession>>,
    pub inference_origin: String,
    pub wire_override: Option<CustomWireProtocol>,
    pub credential: CredentialSelection,
}

pub(crate) fn scrub_failure(message: impl AsRef<str>, api_key: &str) -> String {
    protocol::scrub_with_key(message.as_ref(), api_key)
}

pub(super) fn scrub_value(value: &mut Value, api_key: &str) {
    match value {
        Value::String(text) => *text = protocol::scrub_with_key(text, api_key),
        Value::Array(items) => items.iter_mut().for_each(|item| scrub_value(item, api_key)),
        Value::Object(items) => {
            for (key, mut value) in std::mem::take(items) {
                scrub_value(&mut value, api_key);
                items.insert(protocol::scrub_with_key(&key, api_key), value);
            }
        }
        _ => {}
    }
}

async fn prepare_work(root: &Path, opts: &mut SendOptions, session: &mut store::Session) -> Result<()> {
    use crate::workbench;
    if opts.harness.is_none() {
        opts.harness = session.saved_harness().map(str::to_owned);
    }
    let requested_credential = opts.credential.clone().unwrap_or_else(|| CredentialSelection {
        kind: session.credential_kind.clone().unwrap_or_else(default_credential_kind),
        key_id: session.credential_key_id.clone(),
    });
    let previous_credential = (session.credential_kind.clone().unwrap_or_else(default_credential_kind), session.credential_key_id.clone());
    if previous_credential != (requested_credential.kind.clone(), requested_credential.key_id.clone()) {
        session.thread_id = None;
    }
    session.credential_kind = Some(requested_credential.kind);
    session.credential_key_id = requested_credential.key_id;
    opts.credential = Some(CredentialSelection { kind: session.credential_kind.clone().unwrap_or_else(default_credential_kind), key_id: session.credential_key_id.clone() });
    let requested = opts.workdir.as_deref().filter(|s| !s.trim().is_empty());
    let legacy = session.thread_id.is_some() && requested.is_none()
        && session.workdir.is_none() && opts.harness.as_deref() == Some("codex");
    // A queued prompt may carry the folder from before a tool or picker switch.
    // New sessions have no saved workdir yet.
    if session.worktree_branch.is_some() && session.workdir.is_none() {
        return Err(Error::Config("Missing worktree".into()));
    }
    let mut work = match session.workdir.as_deref().or(requested) {
        Some(dir) => workbench::directory(dir)?,
        None if legacy => workbench::directory(&tools::home_dir().to_string_lossy())?,
        None => {
            let dir = root.join("projects").join(&session.id);
            std::fs::create_dir_all(&dir).map_err(|e| Error::io(&dir, e))?;
            workbench::directory(&dir.to_string_lossy())?
        }
    };
    if !legacy && opts.use_worktree == Some(true) && session.worktree_branch.is_none() {
        let created = workbench::create(&work, Some(&session.title)).await?;
        work = PathBuf::from(created.worktree_path);
        session.base_workdir = Some(created.base_workdir);
        session.worktree_branch = Some(created.branch);
    }
    opts.workdir = Some(work.to_string_lossy().into_owned());
    if !legacy && (session.saved_harness() != opts.harness.as_deref() || session.workdir != opts.workdir) {
        session.thread_id = None;
    }
    if opts.harness.as_deref() == Some("codex") && opts.effort.is_empty() {
        opts.effort = "medium".into();
    }
    if !legacy {
        // Creating a worktree can change folders here without going through apply_workdir.
        if session.workdir != opts.workdir {
            if let Some(previous) = session.turns.iter_mut().rev().nth(1) {
                previous.workspace_changed = Some(true);
            }
        }
        session.workdir = opts.workdir.clone();
    }
    session.model = Some(opts.model.clone());
    if let Some(turn) = session.turns.last_mut().filter(|turn| turn.status == "running") {
        turn.model.clone_from(&session.model);
    }
    session.harness = opts.harness.clone();
    store::save_if_present(root, session).map(|_| ())
}

/// Runs one turn to completion, streaming events to `ch` and recording the
/// result in the session file.
pub async fn run_turn(registered: Registered, opts: SendOptions, prep: Prepared, ch: Channel<Event>) -> Result<()> {
    run_turn_at(root(), registered, opts, prep, ch).await
}

async fn run_turn_at(root: PathBuf, registered: Registered, mut opts: SendOptions, prep: Prepared, ch: Channel<Event>) -> Result<()> {
    let Registered { reservation, stop: mut stop_rx, answers: answer_rx } = registered;
    opts.attachments = protocol::clean_attachments(&opts.attachments,&prep.api_key)?;
    let turn = store::Turn {
        attachments: opts.attachments.clone(),
        prompt: protocol::scrub_with_key(&opts.prompt, &prep.api_key),
        model: Some(opts.model.clone()),
        images: opts.images.iter().map(|a| a.data.clone()).collect(),
        workspace_changed: Some(false),
        items: vec![],
        status: "running".into(),
        failure: None,
        usage: None,
    };

    let session = {
        // Hold the turn lock through begin_turn so delete cannot race task creation.
        let state = reservation.runs.state();
        if state.turns.get(&reservation.key).is_some_and(|t| t.stop.is_some()) {
            Some(store::begin_turn(&root, &opts.session, title_of(&turn.prompt), &prep.owner, turn)?)
        } else {
            None
        }
    };
    let Some(mut session) = session else {
        drop(reservation);
        let _ = ch.send(Event::Stopped);
        return Ok(());
    };
    let outcome = async {
        // begin_turn already persisted the prompt. Confirm that even if workspace
        // setup failed, while still sending the resolved metadata on success.
        let work = prepare_work(&root, &mut opts, &mut session).await;
        let _ = ch.send(Event::session_at(&root, &session));
        work?;
        if opts.harness.as_deref().is_some_and(|h|h!="builtin") {
            opts.prompt = protocol::with_attachments(&opts.prompt,&opts.attachments);
        }
        match opts.harness.as_deref().unwrap_or("builtin") {
            "builtin" => builtin::drive_at(&root, &opts, &prep, &reservation, &mut session, &ch, stop_rx, answer_rx).await,
            "codex" => {
                let bin = tokio::select! {
                    _ = &mut stop_rx => return Ok(Outcome::Stopped),
                    bin = runtime_bin(&reservation.runs, &root, &ch, &prep.network) => bin?,
                };
                if std::env::var("CLOUDBORNE_AGENT_RUNNER").is_ok_and(|v| v=="exec") {
                    drive_exec(&root,&bin,&opts,&prep,&mut session,&ch,stop_rx).await
                } else {
                    appserver::drive(&root,&bin,&opts,&prep,&mut session,&ch,stop_rx,answer_rx).await
                }
            }
            _ => cli::drive(&root,&opts,&prep,&mut session,&ch,stop_rx).await,
        }
    }.await;
    let turn = session.turns.last_mut().expect("turn just pushed");
    let outcome = outcome.unwrap_or_else(|error| {
        let message = scrub_failure(error.to_string(), &prep.api_key);
        let kind = classify(&message);
        let kind = if kind != "auth" && opts.harness.as_deref() == Some("codex")
            && turn.items.is_empty() && runtime::installed(&root).is_none()
        {
            "runtime"
        } else {
            kind
        };
        Outcome::Failed(kind, message)
    });
    // Builtin handles its own 401 with the exact token used for that loop iteration.
    if matches!(outcome, Outcome::Failed("auth", _)) && opts.harness.as_deref() != Some("builtin") {
        if let Some(station) = &prep.gateway_session {
            station.evict_desktop_gateway_token_if(prep.owner.account_id, &prep.api_key).await;
        }
    }
    let event = finish_turn(turn, outcome, &prep.api_key);
    session.updated_at = chrono::Utc::now().timestamp();
    let saved = store::save_if_present(&root, &session);
    if let Some(tx) = reservation.runs.state().turns.get_mut(&reservation.key).and_then(|t| t.deleted.take()) {
        let _ = tx.send(session.worktree_branch.zip(session.workdir));
    }
    drop(reservation);
    saved?;
    let _ = ch.send(event);
    Ok(())
}

fn finish_turn(turn: &mut store::Turn, outcome: Outcome, api_key: &str) -> Event {
    match outcome {
        Outcome::Done => {
            turn.status = "done".into();
            Event::Done
        }
        Outcome::Stopped => {
            turn.status = "stopped".into();
            Event::Stopped
        }
        Outcome::Failed(kind, message) => {
            let message = scrub_failure(message, api_key);
            turn.status = "failed".into();
            turn.failure = Some(store::Failure { kind: kind.into(), message: message.clone() });
            Event::Failed { kind, message }
        }
    }
}

enum Outcome {
    Done,
    Stopped,
    Failed(&'static str, String),
}

impl Outcome {
    fn failed(message: &str, api_key: &str) -> Self {
        let message = scrub_failure(message, api_key);
        Self::Failed(classify(&message), message)
    }
}

/// Our Codex binary, downloading it first if this is the first task.
async fn runtime_bin(runs: &Runs, root: &Path, ch: &Channel<Event>, network: &crate::station::NetworkConfig) -> Result<PathBuf> {
    if let Some(b) = tools::detect::locate_cli(tools::ToolId::Codex,&tools::home_dir()).or_else(||runtime::installed(root)) {
        return Ok(b);
    }
    let _guard = runs.install.lock().await;
    let _ = ch.send(Event::Runtime { percent: None });
    let ch2 = ch.clone();
    runtime::ensure(root, network, move |pct| {
        let _ = ch2.send(Event::Runtime { percent: Some(pct) });
    })
    .await
}

/// The Codex process for one turn, before its subcommand: our Codex home
/// (config rewritten each time), the agent's key, the user's usual PATH and
/// piped stdio.
fn codex_command(root: &Path, bin: &Path, prep: &Prepared, work: &Path, session: Option<&store::Session>) -> Result<tokio::process::Command> {
    let mut home = codex_home(root, &prep.owner);
    if let Some(session) = session {
        let isolated = codex_home(&root.join("sessions").join(&session.id), &prep.owner);
        // A thread from the single-agent release lives in the owner's original Codex home.
        if session.thread_id.is_none() || isolated.is_dir() {
            home = isolated;
        }
    }
    let local = prep.credential.kind == "local";
    let api_key = prep.credential.kind == "api_key";
    if local {
        write_local_codex_config(&home, work)?;
    } else {
        let origin = if api_key && !prep.inference_origin.trim().is_empty() { &prep.inference_origin } else { &prep.owner.origin };
        write_config(&home, origin, work, !api_key && prep.agent_pat.is_some())?;
    }
    let mut cmd = tokio::process::Command::new(bin);
    // A GUI app's PATH is minimal; give the agent the user's usual tool dirs,
    // plus the ripgrep that ships with the runtime.
    let mut path: Vec<PathBuf> = tools::detect::search_path(&tools::home_dir());
    if let Some(v) = runtime::vendor(root) {
        path.insert(0, v.join("codex-path"));
    }
    if let Ok(joined) = std::env::join_paths(path) {
        cmd.env("PATH", joined);
    }
    cmd.env_remove("OPENAI_API_KEY").env_remove("OPENAI_BASE_URL");
    cmd.env("CODEX_HOME", &home)
        .current_dir(work)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if !local {
        cmd.env(KEY_ENV, &prep.api_key);
    } else {
        cmd.env_remove(KEY_ENV).env_remove(PAT_ENV);
    }
    if !local && !api_key {
        // Concurrent turns for this account can have different MCP availability.
        let endpoint = toml_string(&crate::mcp::url(&prep.owner.origin));
        let server = match &prep.agent_pat {
            Some(pat) => {
                cmd.env(PAT_ENV, pat);
                format!("{{ url = {endpoint}, enabled = true, bearer_token_env_var = \"{PAT_ENV}\" }}")
            }
            None => {
                cmd.env_remove(PAT_ENV);
                format!("{{ url = {endpoint}, enabled = false }}")
            }
        };
        cmd.arg("-c").arg(format!("mcp_servers.cloudborne={server}"));
    }
    if api_key {
        let wire_api = if prep.wire_override == Some(CustomWireProtocol::OpenaiChat) { "chat" } else { "responses" };
        let cfg = home.join("config.toml");
        let mut doc: toml_edit::DocumentMut = crate::fsx::parse_toml(&crate::fsx::read_or_empty(&cfg)?, "config.toml")?;
        doc["model_providers"][PROVIDER]["base_url"] = toml_edit::value(api_v1_base(&prep.inference_origin));
        doc["model_providers"][PROVIDER]["wire_api"] = toml_edit::value(wire_api);
        crate::fsx::write_private(&cfg, &doc.to_string())?;
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    Ok(cmd)
}

/// The last 20 lines of a stream (Codex's stderr), for failure messages.
async fn tail(r: impl AsyncRead + Unpin) -> String {
    let mut lines = BufReader::new(r).lines();
    let mut tail: Vec<String> = Vec::new();
    while let Ok(Some(l)) = lines.next_line().await {
        tail.push(l);
        if tail.len() > 20 {
            tail.remove(0);
        }
    }
    tail.join("\n")
}

/// The older runner: one `codex exec --json` per turn, kept behind
/// `CLOUDBORNE_AGENT_RUNNER=exec`. It cannot stream text or ask questions.
async fn drive_exec(
    root: &Path,
    bin: &Path,
    opts: &SendOptions,
    prep: &Prepared,
    session: &mut store::Session,
    ch: &Channel<Event>,
    mut stop_rx: oneshot::Receiver<()>,
) -> Result<Outcome> {
    let work = opts.workdir.as_deref().map(PathBuf::from).unwrap_or_else(tools::home_dir);
    let tmp = root.join("tmp").join(&opts.session);
    let images = save_images(&tmp, &opts.images)?;

    let mut cmd = codex_command(root, bin, prep, &work, Some(session))?;
    cmd.arg("exec")
        .arg("--json")
        .arg("--skip-git-repo-check")
        .args(["--sandbox", opts.mode().codex_sandbox()])
        .args(["-c", if opts.mode() == PermissionMode::Ask { "approval_policy=\"on-request\"" } else { "approval_policy=\"never\"" }])
        .arg("--cd")
        .arg(&work)
        .arg("--model")
        .arg(&opts.model)
        .arg("-c")
        .arg(format!("model_reasoning_effort={:?}", codex_effort(&opts.model, &opts.effort)))
        // Codex's catalog asks for no thinking summary unless told to.
        .arg("-c")
        .arg("model_reasoning_summary=\"auto\"")
        .arg("-c")
        .arg(format!(
            "developer_instructions={}",
            toml_string(&instructions::for_codex(opts, &work, prep, session))
        ));
    if let Some(thread) = &session.thread_id {
        cmd.arg("resume");
        for p in &images {
            cmd.arg(format!("--image={}", p.display()));
        }
        cmd.arg(thread);
    } else {
        for p in &images {
            cmd.arg(format!("--image={}", p.display()));
        }
    }
    cmd.arg("-");

    let mut child = cmd.spawn().map_err(|e| Error::io(bin, e))?;
    {
        let mut stdin = child.stdin.take().expect("piped stdin");
        let prompt = opts.prompt.clone();
        tokio::spawn(async move {
            let _ = stdin.write_all(prompt.as_bytes()).await;
        });
    }
    let stderr = child.stderr.take().expect("piped stderr");
    let stderr_tail = tokio::spawn(tail(stderr));
    let mut lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();

    let mut failure: Option<String> = None;
    let mut last_error: Option<String> = None;
    let mut completed = false;
    let mut stopped = false;
    loop {
        tokio::select! {
            _ = &mut stop_rx => {
                stopped = true;
                let _ = child.start_kill();
                break;
            }
            line = lines.next_line() => {
                let Ok(Some(line)) = line else { break };
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                match v.get("type").and_then(Value::as_str).unwrap_or("") {
                    "thread.started" => {
                        if let Some(id) = v.get("thread_id").and_then(Value::as_str) {
                            if protocol::scrub_with_key(id, &prep.api_key) != id {
                                return Err(Error::Other("Invalid Codex thread id".into()));
                            }
                            if session.thread_id.as_deref() != Some(id) {
                                session.thread_id = Some(id.to_string());
                                store::save_if_present(root, session)?;
                            }
                        }
                    }
                    "item.started" | "item.updated" | "item.completed" => {
                        if let Some(item) = v.get("item") {
                            // Codex's own notices (model metadata, resume hints) aren't for the user.
                            if item.get("type").and_then(Value::as_str) == Some("error") {
                                continue;
                            }
                            appserver::emit_with_key(session, ch, item.clone(), &prep.api_key);
                        }
                    }
                    "turn.completed" => completed = true,
                    "turn.failed" => {
                        failure = v.pointer("/error/message").and_then(Value::as_str).map(|m| scrub_failure(m, &prep.api_key));
                    }
                    "error" => {
                        if let Some(m) = v.get("message").and_then(Value::as_str) {
                            if !is_retry_notice(m) {
                                last_error = Some(scrub_failure(m, &prep.api_key));
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    let status = child.wait().await.ok();
    let stderr = stderr_tail.await.unwrap_or_default();
    let _ = std::fs::remove_dir_all(&tmp);

    if stopped {
        return Ok(Outcome::Stopped);
    }
    if let Some(m) = failure.or(last_error) {
        return Ok(Outcome::failed(&m, &prep.api_key));
    }
    if completed {
        return Ok(Outcome::Done);
    }
    let code = status.and_then(|s| s.code()).map(|c| c.to_string()).unwrap_or_else(|| "?".into());
    let message = if stderr.trim().is_empty() { format!("codex exited ({code})") } else { stderr };
    Ok(Outcome::failed(&message, &prep.api_key))
}

/// Codex re-sends an item as it changes; keep the latest by id.
fn upsert(items: &mut Vec<Value>, item: Value) {
    let id = item.get("id").cloned();
    match items.iter_mut().find(|x| id.is_some() && x.get("id") == id.as_ref()) {
        Some(slot) => *slot = item,
        None => items.push(item),
    }
}

fn toml_string(s: &str) -> String {
    toml_edit::value(s).to_string().trim().to_string()
}

pub fn title_of(prompt: &str) -> String {
    let line = prompt.trim().lines().next().unwrap_or("").trim();
    let mut t: String = line.chars().take(40).collect();
    if line.chars().count() > 40 {
        t.push('…');
    }
    t
}

fn signal_stop(turn: Option<&mut RunningTurn>) {
    if let Some(turn) = turn {
        turn.close_builtin();
        if let Some(tx) = turn.stop.take() {
            let _ = tx.send(());
        }
    }
}

pub fn steer(runs: &Runs, owner: store::Owner, mut options: SteerOptions) -> Result<SteerResult> {
    options.attachments = protocol::clean_attachments(&options.attachments,"")?;
    if options.prompt.trim().is_empty() && options.images.is_empty() && options.attachments.is_empty() {
        return Err(Error::Other(tr("请输入消息或添加图片", "Enter a message or attach an image").into()));
    }
    for image in &options.images {
        image.image_parts()?;
    }
    let mut state = runs.state();
    let Some(turn) = state.turns.get_mut(&(owner, options.session.clone())).filter(|t| t.accepts_steers()) else {
        return Ok(SteerResult { accepted: false });
    };
    let interrupt = options.interrupt;
    turn.steers.push(options);
    if interrupt {
        turn.interrupt.notify_one();
    }
    Ok(SteerResult { accepted: true })
}

pub fn cancel_steer(runs: &Runs, owner: store::Owner, session: String, steer_id: &str) -> bool {
    let mut state = runs.state();
    let Some(turn) = state.turns.get_mut(&(owner, session)).filter(|t| t.accepts_steers()) else {
        return false;
    };
    let Some(index) = turn.steers.iter().position(|s| s.id == steer_id) else {
        return false;
    };
    turn.steers.remove(index);
    true
}

pub async fn stop(runs: &Runs, owner: store::Owner, id: String) {
    signal_stop(runs.state().turns.get_mut(&(owner, id)));
}

pub async fn delete(runs: &Runs, owner: store::Owner, id: String) -> Result<()> {
    delete_at(&root(), runs, owner, id).await
}

async fn delete_at(root: &Path, runs: &Runs, owner: store::Owner, id: String) -> Result<()> {
    let (stored, worker) = {
        let mut state = runs.state();
        let removed = store::delete(root, &id, &owner)?;
        let key = (owner, id);
        state.file_edit_approvals.remove(&key);
        state.exec_approvals.remove(&key);
        let worker = state.turns.get_mut(&key).filter(|turn| turn.deleted.is_none()).map(|turn| {
            let (tx, rx) = oneshot::channel();
            turn.deleted = Some(tx);
            signal_stop(Some(turn));
            rx
        });
        (removed.and_then(|s| s.worktree_branch.zip(s.workdir)), worker)
    };
    let current = match worker {
        Some(rx) => rx.await.ok().flatten(),
        None => None,
    };
    let stored = stored.filter(|p| Some(p) != current.as_ref());
    for (branch, path) in current.into_iter().chain(stored) {
        // Session deletion has committed. Keep local changes and branches, and
        // never force removal if the checkout changed hands or Git refuses.
        let _ = crate::workbench::remove_managed(&path, &branch).await;
    }
    Ok(())
}

/// Passes the user's answer to a question to the turn that asked it.
pub async fn answer(runs: &Runs, owner: store::Owner, session: String, request: String, answers: BTreeMap<String, Vec<String>>) -> Result<()> {
    match runs.state().turns.get(&(owner, session)) {
        Some(turn) if turn.stop.is_some() && turn.answers.send((request, answers)).is_ok() => Ok(()),
        _ => Err(Error::Other(tr("这个问题已经失效", "This question is no longer open").into())),
    }
}

#[derive(Serialize)]
pub struct HarnessInfo {
    pub id: &'static str, pub name: &'static str, pub installed: bool, pub location: Option<String>, pub builtin: bool, pub description: &'static str,
    pub supports_local_account: bool,
    pub local_account: Option<LocalAccountStatus>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LocalAccountStatus {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

pub fn harness(id: &str) -> Result<Option<tools::ToolId>> {
    use tools::ToolId::*;
    match id {
        "builtin" => Ok(None), "codex" => Ok(Some(Codex)), "claude" => Ok(Some(Claude)),
        "antigravity" => Ok(Some(Antigravity)), "dsh" => Ok(Some(Dsh)), "pi" => Ok(Some(Pi)),
        "grok" | "kimi" => Ok(Some(Grok)),
        "qwen" | "opencode" => Ok(Some(Pi)),
        "zcode" => Ok(Some(Zcode)),
        _ => Err(Error::Other("Unknown harness".into())),
    }
}

/// Whether this harness can use the user's native OAuth/local account.
/// Keep this list in sync with the frontend capability matrix.
pub fn supports_local_account(harness: &str) -> bool {
    matches!(harness, "claude" | "codex" | "antigravity" | "grok" | "kimi" | "qwen" | "zcode" | "opencode")
}

pub fn harnesses() -> Vec<HarnessInfo> {
    [("builtin","Cloudborne Code","Cloudborne native coding agent"),("claude","Claude Code","Anthropic CLI"),
        ("codex","Codex","Codex app-server"),("antigravity","Antigravity","Google agy CLI"),
        ("dsh","DSH","DeepSeek Harness"),("grok","Grok Build","Grok coding agent"),
        ("kimi","Kimi Code","Kimi coding agent"),("pi","Pi","Pi coding agent"),
        ("qwen","Qwen Code","Qwen coding agent"),("zcode","ZCode","Zhipu coding agent"),
        ("opencode","OpenCode","OpenCode coding agent")].into_iter()
        .map(|(id,name,description)| {
            let tool = harness(id).expect("known harness");
            let builtin = tool.is_none();
            let location = if builtin { None } else { tools::detect::find_binary(&tools::home_dir(), match id { "antigravity" => "agy", _ => id }) }
                .or_else(|| if id=="codex" { runtime::installed(&root()) } else { None })
                .map(|p| p.display().to_string());
            let supports_local = supports_local_account(id);
            let local = supports_local.then(|| local_account(id)).flatten();
            HarnessInfo { id, name, installed: builtin || location.is_some(), location, builtin, description, supports_local_account: supports_local, local_account: local }
        }).collect()
}

fn local_account(id: &str) -> Option<LocalAccountStatus> {
    if !supports_local_account(id) { return None; }
    let home = tools::home_dir();
    let paths: Vec<std::path::PathBuf> = match id {
        "claude" => vec![home.join(".claude.json")],
        "codex" => vec![home.join(".codex/auth.json")],
        "antigravity" => vec![home.join(".gemini/google_accounts.json")],
        "grok" => vec![home.join(".grok/auth.json")],
        "kimi" => vec![home.join(".kimi/kimi.json")],
        "zcode" => vec![home.join(".zcode")],
        "opencode" => vec![home.join(".local/share/opencode/auth.json")],
        "qwen" => vec![home.join(".qwen")],
        "dsh" | "pi" => vec![home.join(format!(".{id}"))],
        _ => vec![],
    };
    let path = paths.into_iter().find(|p| p.exists())?;
    let text = std::fs::read_to_string(&path).unwrap_or_default();
    let email = text.split(|c: char| !c.is_ascii_alphanumeric() && c != '@' && c != '.' && c != '_' && c != '-')
        .find(|s| s.contains('@') && s.contains('.'))
        .map(|s| { let mut chars=s.chars(); format!("{}•••{}", chars.next().unwrap_or('•'), s.rsplit_once('@').map(|(_,d)| format!("@{d}")).unwrap_or_default()) });
    Some(LocalAccountStatus { available: true, label: email.or_else(|| Some("OAuth".into())) })
}

pub fn not_available() -> Error {
    Error::Other(tr("当前执行器没有可用的对话模型", "No chat models available for this harness").into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_account_capability_matrix_is_explicit() {
        for harness in ["claude", "codex", "antigravity", "grok", "kimi", "qwen", "zcode", "opencode"] {
            assert!(supports_local_account(harness));
            let catalog = crate::agent::catalog::local_catalog(harness);
            assert!(!catalog.models.models.is_empty());
            assert!(catalog.models.default.is_some());
        }
        for harness in ["builtin", "dsh", "pi"] { assert!(!supports_local_account(harness)); }
    }

    #[test]
    fn workdir_change_excludes_reserve_and_releases_on_error_per_owner_and_task() {
        let runs = SharedRuns::default();
        let owner = store::Owner { account_id: 1, origin: "https://relay.example".into() };
        let other = store::Owner { account_id: 2, ..owner.clone() };
        let change = || -> Result<()> {
            let _guard = runs.try_begin_workdir_change(&owner, "one")?;
            assert!(runs.has_active());
            assert!(runs.try_begin_auto_update().is_none());
            assert!(reserve(runs.clone(), &owner, "one").is_err());
            assert!(runs.try_begin_workdir_change(&owner, "one").is_err());
            assert!(reserve(runs.clone(), &owner, "two").is_ok());
            assert!(reserve(runs.clone(), &other, "one").is_ok());
            crate::workbench::directory("relative")?;
            Ok(())
        };
        assert!(change().is_err());
        assert!(!runs.has_active());
        let active = reserve(runs.clone(), &owner, "one").unwrap();
        assert!(runs.try_begin_workdir_change(&owner, "one").is_err());
        drop(active);
        assert!(runs.try_begin_workdir_change(&owner, "one").is_ok());
    }

    #[tokio::test]
    async fn queued_followup_keeps_the_persisted_switch_even_if_old_folder_is_gone() {
        use serde_json::json;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let owner = store::Owner { account_id: 3, origin: "test".into() };
        let id = uuid::Uuid::new_v4().to_string();
        let begin = || store::begin_turn(root, &id, "task".into(), &owner,
            serde_json::from_value(json!({"prompt":"test","status":"running"})).unwrap()).unwrap();
        begin();
        let selected = crate::workbench::directory(&root.to_string_lossy()).unwrap().display().to_string();
        store::set_workdir(root, &id, &owner, selected.clone()).unwrap();
        let mut next = begin();
        let mut opts: SendOptions = serde_json::from_value(json!({
            "session":id, "prompt":"continue", "workdir":root.join("old")
        })).unwrap();
        prepare_work(root, &mut opts, &mut next).await.unwrap();
        assert_eq!(opts.workdir.as_ref(), Some(&selected));
        assert_eq!(store::load_visible(root, &id, &owner).unwrap().workdir, opts.workdir);
    }

    #[test]
    fn has_active_until_the_last_reservation_drops() {
        let runs = SharedRuns::default();
        let owner = store::Owner { account_id: 1, origin: "https://relay.example".into() };
        let other = store::Owner { account_id: 2, ..owner.clone() };
        assert!(!runs.has_active());
        let first = reserve(runs.clone(), &owner, "project").unwrap();
        assert!(runs.has_active());
        let second = reserve(runs.clone(), &other, "project").unwrap();
        drop(first);
        runs.clear_owner(&other);
        assert!(runs.has_active());
        drop(second);
        assert!(!runs.has_active());
    }

    #[test]
    fn auto_update_guard_is_mutually_exclusive_with_turn_reservations() {
        let runs = SharedRuns::default();
        let owner = store::Owner { account_id: 1, origin: "https://relay.example".into() };

        // Active turn blocks auto-update acquisition.
        let active = reserve(runs.clone(), &owner, "s1").unwrap();
        assert!(runs.try_begin_auto_update().is_none());
        drop(active);

        // Uncommitted guard blocks new reservations while installing, then releases on failure/drop.
        {
            let _guard = runs.try_begin_auto_update().expect("idle runs should allow auto-update");
            assert!(runs.try_begin_auto_update().is_none());
            assert!(reserve(runs.clone(), &owner, "s1").is_err());
        }
        let resumed = reserve(runs.clone(), &owner, "s1").expect("dropped guard must unblock reserve");
        drop(resumed);

        // Committed guard stays locked until explicit release_auto_update (if relaunch fails).
        {
            let mut guard = runs.try_begin_auto_update().unwrap();
            guard.commit_installed();
        }
        assert!(reserve(runs.clone(), &owner, "s1").is_err());
        runs.release_auto_update();
        assert!(reserve(runs, &owner, "s1").is_ok());
    }

    #[tokio::test]
    async fn workspace_failure_confirms_persistence_before_failed() {
        let tmp = tempfile::tempdir().unwrap();
        let owner = store::Owner { account_id: 1, origin: "https://relay.example".into() };
        let id = uuid::Uuid::new_v4().to_string();
        let opts = serde_json::from_value(serde_json::json!({
            "session": id, "prompt": "start", "model": "model-a", "workdir": tmp.path().join("missing")
        })).unwrap();
        let registered = reserve(SharedRuns::default(), &owner, &id).unwrap();
        let prep = Prepared {
            owner: owner.clone(), network: Default::default(), http: reqwest::Client::new(),
            vendor: String::new(), api_key: String::new(), agent_pat: None,
            gateway_session: None, inference_origin: String::new(), wire_override: None, credential: crate::agent::CredentialSelection::default(),
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let ch = Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Json(raw) = body else { unreachable!() };
            let event: Value = serde_json::from_str(&raw).unwrap();
            tx.send(event["type"].clone()).unwrap();
            Ok(())
        });
        run_turn_at(tmp.path().to_owned(), registered, opts, prep, ch).await.unwrap();
        assert_eq!(rx.try_recv().unwrap(), "session");
        assert_eq!(rx.try_recv().unwrap(), "failed");
        let persisted = store::load_visible(tmp.path(), &id, &owner).unwrap();
        assert_eq!(persisted.turns[0].status, "failed");
        assert_eq!(persisted.turns[0].model.as_deref(), Some("model-a"));
    }

    #[tokio::test]
    async fn steer_and_recall_require_a_live_builtin_in_the_same_account_and_origin() {
        let runs = SharedRuns::default();
        let owner = store::Owner { account_id: 1, origin: "https://relay.example".into() };
        let id = "project";
        let mut active = reserve(runs.clone(), &owner, id).unwrap();
        let mut options: SteerOptions = serde_json::from_value(serde_json::json!({
            "session":id,"id":"update","prompt":"edit"
        })).unwrap();
        let enqueue = |owner: &store::Owner, options: &SteerOptions| {
            steer(&runs, owner.clone(), options.clone()).unwrap().accepted
        };
        let recall = |owner: &store::Owner| cancel_steer(&runs, owner.clone(), id.into(), "update");
        assert!(!enqueue(&owner, &options)); // preparing or external driver
        active.reservation.begin_builtin();
        assert!(enqueue(&owner, &options));
        for other in [
            store::Owner { account_id: 2, ..owner.clone() },
            store::Owner { origin: "https://other.example".into(), ..owner.clone() },
        ] {
            assert!(!enqueue(&other, &options));
            assert!(!recall(&other));
            let other_turn = reserve(runs.clone(), &other, id).unwrap();
            other_turn.reservation.begin_builtin();
            assert!(!recall(&other));
            assert!(enqueue(&other, &options));
            runs.clear_owner(&other);
            assert!(runs.state().turns[&other_turn.reservation.key].steers.is_empty());
            assert!(!recall(&other));
        }
        assert!(recall(&owner));
        assert!(!recall(&owner));
        options.prompt = "  ".into();
        assert!(steer(&runs, owner.clone(), options.clone()).is_err());
        options.images.push(Attachment { data: "data:image/png;base64,!".into() });
        assert!(steer(&runs, owner.clone(), options.clone()).is_err());
        options.images[0].data = "data:image/png;base64,SGk=".into();
        assert!(enqueue(&owner, &options));
        stop(&runs, owner.clone(), id.into()).await;
        assert!(active.stop.try_recv().is_ok());
        assert!(runs.state().turns[&active.reservation.key].steers.is_empty());
        assert!(!recall(&owner));
        assert!(!enqueue(&owner, &options));
    }

    #[test]
    fn recall_and_consumption_are_mutually_exclusive_and_finish_closes_intake() {
        let owner = store::Owner { account_id: 1, origin: "https://relay.example".into() };
        let runs = SharedRuns::default();
        let active = reserve(runs.clone(), &owner, "project").unwrap();
        active.reservation.begin_builtin();
        let options: SteerOptions = serde_json::from_value(serde_json::json!({
            "session":"project","id":"update","prompt":"edit","interrupt":true
        })).unwrap();
        assert!(steer(&runs, owner.clone(), options.clone()).unwrap().accepted);
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let recalled = scope.spawn(|| {
                barrier.wait();
                cancel_steer(&runs, owner.clone(), "project".into(), "update")
            });
            barrier.wait();
            let consumed = active.reservation.drain(Drain::Interrupt);
            assert_eq!(recalled.join().unwrap(), consumed.is_empty());
        });
        assert!(active.reservation.drain(Drain::Finish).is_empty());
        assert!(!steer(&runs, owner, options).unwrap().accepted);
    }

    #[tokio::test]
    async fn signing_out_stops_only_that_owner_and_relogin_inherits_no_approvals() {
        use crate::api::test_relay::{ok, serve};
        use crate::session::tests::{session, sign_in};
        let (origin, seen) = serve(vec![ok(Value::Null), ok(Value::Null)]).await;
        let dir = tempfile::tempdir().unwrap();
        let station = session(dir.path(), &origin);
        sign_in(&station, 4).await;
        sign_in(&station, 3).await;
        let runs = SharedRuns::default();
        let owner = store::Owner { account_id: 3, origin };
        let other = store::Owner { account_id: 4, ..owner.clone() };
        let elsewhere = store::Owner { origin: "https://other.example".into(), ..owner.clone() };
        let start = |account, id| reserve(runs.clone(), account, id).unwrap();
        let mut active = start(&owner, "active");
        let mut pending = start(&owner, "pending");
        let mut unaffected = [start(&other, "active"), start(&elsewhere, "active")];
        assert!(start(&owner, "finished").reservation.allow_task_exec());
        assert!(active.reservation.allow_task_exec());
        assert!(active.reservation.allow_task_edits());
        for turn in &unaffected {
            assert!(turn.reservation.allow_task_exec());
            assert!(turn.reservation.allow_task_edits());
        }

        let clear = |account_id| runs.clear_owner(&store::Owner { account_id, ..owner.clone() });
        assert_eq!(station.logout(clear).await.unwrap(), Some(4));
        for turn in [&mut active, &mut pending] {
            assert!(turn.stop.try_recv().is_ok());
            assert!(!turn.reservation.exec_allowed());
            assert!(!turn.reservation.edits_allowed());
            assert!(!turn.reservation.allow_task_exec());
            assert!(!turn.reservation.allow_task_edits());
        }
        assert!(answer(&runs, owner.clone(), "pending".into(), "late".into(), BTreeMap::new()).await.is_err());
        for turn in &mut unaffected {
            assert!(matches!(turn.stop.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
            assert!(turn.reservation.exec_allowed());
            assert!(turn.reservation.edits_allowed());
        }
        drop((active, pending));
        sign_in(&station, 3).await;
        for id in ["active", "pending", "finished"] {
            assert!(!start(&owner, id).reservation.exec_allowed());
        }
        assert_eq!(station.remove(4, clear).await.unwrap(), Some(3));
        assert!(unaffected[0].stop.try_recv().is_ok());
        assert!(!unaffected[0].reservation.exec_allowed());
        assert!(!unaffected[0].reservation.edits_allowed());
        assert!(unaffected[1].reservation.exec_allowed());
        assert_eq!(seen.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn stop_during_preparation_is_scoped_and_releases_the_reservation() {
        let runs = SharedRuns::default();
        let owner = store::Owner { account_id: 3, origin: "https://relay.example".into() };
        let other = store::Owner { account_id: 4, ..owner.clone() };
        let id = uuid::Uuid::new_v4().to_string();
        let mut active = reserve(runs.clone(), &owner, &id).unwrap();
        assert!(reserve(runs.clone(), &owner, &id).is_err());
        stop(&runs, other, id.clone()).await;
        assert!(matches!(active.stop.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        stop(&runs, owner.clone(), id.clone()).await;
        assert!(active.stop.try_recv().is_ok());
        drop(active);
        assert!(!is_running(&runs, &owner, &id).await);
        let retry = reserve(runs.clone(), &owner, &id).unwrap();
        drop(retry);
        assert!(!is_running(&runs, &owner, &id).await);
    }

    #[test]
    fn codex_project_instructions_do_not_probe_dotfiles() {
        let dir = tempfile::tempdir().unwrap();
        crate::fsx::write_atomic(&dir.path().join(".codex/config.toml"), "bad = [").unwrap();
        let prompt = instructions::for_work("zh", dir.path(), "https://relay.example", false, None);
        assert!(prompt.contains("coding agent") && prompt.contains("Simplified Chinese"));
        assert!(!prompt.contains("config.toml") && !prompt.contains("MCP"));
        assert!(instructions::for_work("zh", dir.path(), "https://relay.example", true, None).contains("Read-only Cloudborne MCP"));
    }

    #[tokio::test]
    async fn legacy_codex_resumes_repeatedly_without_persisting_home() {
        use serde_json::json;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let owner = store::Owner { account_id: 3, origin: "https://relay.example".into() };
        let id = uuid::Uuid::new_v4().to_string();
        let mut session: store::Session = serde_json::from_value(json!({
            "id":id, "updated_at":1, "title":"legacy", "thread_id":"original",
            "origin":owner.origin, "account_id":owner.account_id
        })).unwrap();
        store::save(root, &session).unwrap();
        assert_eq!(store::load_visible(root, &id, &owner).unwrap().harness.as_deref(), Some("codex"));
        assert_eq!(store::list(root, &owner)[0].harness.as_deref(), Some("codex"));
        assert_eq!(store::search(root, &owner, "legacy", 1)[0].task.harness.as_deref(), Some("codex"));
        for harness in [None, Some("codex"), None] {
            let mut opts = serde_json::from_value(json!({
                "session":id, "prompt":"continue", "harness":harness
            })).unwrap();
            prepare_work(root, &mut opts, &mut session).await.unwrap();
            assert_eq!(opts.harness.as_deref(), Some("codex"));
            assert_eq!(opts.workdir.map(PathBuf::from), Some(crate::workbench::directory(&tools::home_dir().to_string_lossy()).unwrap()));
            session = store::for_turn(root, &id, &owner).unwrap().unwrap();
            assert_eq!(session.thread_id.as_deref(), Some("original"));
            assert_eq!(session.workdir, None);
        }
        let mut opts = serde_json::from_value(json!({
            "session":id, "prompt":"move", "workdir":root
        })).unwrap();
        prepare_work(root, &mut opts, &mut session).await.unwrap();
        assert!(session.thread_id.is_none());
        assert!(session.workdir.is_some());
    }

    #[tokio::test]
    async fn worktree_and_model_survive_reopen_and_harness_change() {
        use serde_json::json;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let repo = root.join("repo");
        std::fs::create_dir(&repo).unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec!["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "start"],
        ] {
            let out = std::process::Command::new("git").args(args).current_dir(&repo).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let owner = store::Owner { account_id: 1, origin: "https://example.invalid".into() };
        let begin = || store::begin_turn(root, &id, "work".into(), &owner,
            serde_json::from_value(json!({"prompt":"test","status":"running"})).unwrap()).unwrap();
        let mut first = begin();
        let mut opts: SendOptions = serde_json::from_value(json!({
            "session":id, "prompt":"test", "harness":"codex", "model":"gpt-5.4",
            "workdir":repo, "useWorktree":true
        })).unwrap();
        prepare_work(root, &mut opts, &mut first).await.unwrap();
        assert_eq!(opts.effort, "medium");
        assert_eq!(serde_json::to_value(Event::session(&first)).unwrap(), json!({
            "type":"session", "workdir":first.workdir,
            "workdir_is_scratch":false, "base_workdir":first.base_workdir,
            "worktree_branch":first.worktree_branch, "harness":"codex", "model":"gpt-5.4", "credential_kind":"cloudborne"
        }));
        first.thread_id = Some("saved-thread".into());
        store::save_if_present(root, &first).unwrap();
        assert!(store::set_workdir(root, &id, &owner, repo.display().to_string()).is_err());
        let mut next = begin();
        assert_eq!(next.worktree_branch, first.worktree_branch);
        opts.workdir = Some(repo.join("../repo").display().to_string());
        prepare_work(root, &mut opts, &mut next).await.unwrap();
        assert_eq!(next.workdir, first.workdir);
        assert_eq!(next.thread_id, first.thread_id);
        assert!(next.worktree_branch.is_some());
        let sum = &store::list(root, &owner)[0];
        assert_eq!(sum.workdir, first.workdir);
        assert_eq!(sum.base_workdir, Some(crate::workbench::directory(&repo.to_string_lossy()).unwrap().display().to_string()));
        assert_eq!(sum.worktree_branch, first.worktree_branch);
        assert_eq!(sum.harness.as_deref(), Some("codex"));
        assert_eq!(sum.model.as_deref(), Some("gpt-5.4"));
        opts.harness = Some("builtin".into());
        opts.model = "deepseek-chat".into();
        prepare_work(root, &mut opts, &mut next).await.unwrap();
        let saved = store::load_visible(root, &id, &owner).unwrap();
        assert_eq!(saved.turns[0].model.as_deref(), Some("gpt-5.4"));
        assert_eq!(saved.turns[1].model.as_deref(), Some("deepseek-chat"));
        assert!(next.thread_id.is_none());
        assert_eq!(next.workdir, first.workdir);
        let clean = PathBuf::from(next.workdir.unwrap());
        let runs = Runs::default();
        delete_at(root, &runs, owner.clone(), id.clone()).await.unwrap();
        assert!(!clean.exists());
        // A follow-up can opt into a worktree after images were sent in the base repo.
        let mut base = begin();
        opts.workdir = Some(repo.display().to_string());
        opts.use_worktree = Some(false);
        base.turns[0].images.push("data:image/png;base64,SGk=".into());
        base.turns[0].workspace_changed = Some(false);
        prepare_work(root, &mut opts, &mut base).await.unwrap();
        let mut dirty = begin();
        opts.use_worktree = Some(true);
        prepare_work(root, &mut opts, &mut dirty).await.unwrap();
        assert_ne!(base.workdir, dirty.workdir);
        assert_eq!(dirty.turns[0].workspace_changed, Some(true));
        let history = protocol::Wire::Chat.history(&dirty, &opts).unwrap();
        assert_eq!(history.last().unwrap()["content"], opts.prompt);
        let file = Path::new(dirty.workdir.as_ref().unwrap()).join("pending.txt");
        std::fs::write(&file, "keep").unwrap();
        delete_at(root, &runs, owner.clone(), id.clone()).await.unwrap();
        assert_eq!(std::fs::read_to_string(file).unwrap(), "keep");
        assert!(store::list(root, &owner).is_empty());
    }

    #[test]
    fn classifies_relay_failures() {
        assert_eq!(classify("unexpected status 402 Payment Required: Insufficient balance, url: x"), "balance");
        assert_eq!(classify("Quota exceeded. Check your plan and billing details."), "balance");
        assert_eq!(classify("unexpected status 401 Unauthorized: bad key"), "auth");
        assert_eq!(classify("Relay HTTP 401 Unauthorized: quota exceeded"), "auth");
        assert_eq!(classify("unexpected status 429 Too Many Requests"), "rate");
        assert_eq!(classify("Connection failed: error sending request"), "network");
        assert_eq!(classify("something else"), "other");
    }

    #[test]
    fn upsert_replaces_by_id() {
        let mut items = vec![];
        upsert(&mut items, serde_json::json!({"id": "a", "status": "in_progress"}));
        upsert(&mut items, serde_json::json!({"id": "b"}));
        upsert(&mut items, serde_json::json!({"id": "a", "status": "completed"}));
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["status"], "completed");
    }

    #[test]
    fn config_keeps_the_users_own_codex_config_out() {
        let dir = tempfile::tempdir().unwrap();
        write_config(dir.path(), "https://api.example.com/", Path::new("/Users/a \"b\""), false).unwrap();
        let doc: toml_edit::DocumentMut = std::fs::read_to_string(dir.path().join("config.toml")).unwrap().parse().unwrap();
        assert_eq!(doc["model_providers"]["cloudborne"]["base_url"].as_str(), Some("https://api.example.com/v1"));
        assert_eq!(doc["projects"]["/Users/a \"b\""]["trust_level"].as_str(), Some("untrusted"));
        assert_eq!(doc["features"]["memories"].as_bool(), Some(false));
        assert_eq!(doc["features"]["default_mode_request_user_input"].as_bool(), Some(true));
        assert!(doc.get("mcp_servers").is_none());
    }

    #[test]
    fn api_urls_never_duplicate_version_segments() {
        assert_eq!(api_v1_base("https://api.deepseek.com"), "https://api.deepseek.com/v1");
        assert_eq!(api_v1_base("https://openrouter.ai/api/v1/"), "https://openrouter.ai/api/v1");
        assert_eq!(api_v1_base("https://open.bigmodel.cn/api/paas/v4"), "https://open.bigmodel.cn/api/paas/v4");
        assert_eq!(api_v1_base("https://generativelanguage.googleapis.com/v1beta"), "https://generativelanguage.googleapis.com/v1beta");
        assert_eq!(join_api_url("https://api.deepseek.com", "/v1/chat/completions"), "https://api.deepseek.com/v1/chat/completions");
        assert_eq!(join_api_url("https://openrouter.ai/api/v1", "/v1/models"), "https://openrouter.ai/api/v1/models");
        assert_eq!(join_api_url("https://open.bigmodel.cn/api/paas/v4", "/v1/chat/completions"), "https://open.bigmodel.cn/api/paas/v4/chat/completions");
        assert_eq!(join_api_url("https://generativelanguage.googleapis.com/v1beta", "/v1beta/openai/chat/completions"), "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
        let conn = tools::Connection { origin: "https://openrouter.ai/api/v1".into(), api_key: "k".into(), models: vec![], platform: "openai".into() };
        assert_eq!(conn.v1(), "https://openrouter.ai/api/v1");
    }

    #[test]
    fn codex_local_and_byok_avoid_relay_owner_and_mcp_injection() {
        let root = tempfile::tempdir().unwrap();
        let work = root.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let mut prep = Prepared {
            network: Default::default(), http: reqwest::Client::new(), vendor: "openai".into(),
            api_key: "user-secret".into(), owner: store::Owner { account_id: 1, origin: "https://relay.invalid".into() },
            agent_pat: Some("pat-secret".into()), gateway_session: None,
            inference_origin: "https://third-party.example/v1".into(), wire_override: Some(CustomWireProtocol::OpenaiChat),
            credential: CredentialSelection { kind: "api_key".into(), key_id: Some("key".into()) },
        };
        let cmd = codex_command(root.path(), Path::new("codex"), &prep, &work, None).unwrap();
        let text = std::fs::read_to_string(codex_home(root.path(), &prep.owner).join("config.toml")).unwrap();
        assert!(text.contains("https://third-party.example/v1"));
        assert!(text.contains("wire_api = \"chat\""));
        assert!(!text.contains("relay.invalid"));
        assert!(!cmd.as_std().get_args().any(|a| a.to_string_lossy().contains("mcp_servers.cloudborne")));

        prep.credential = CredentialSelection { kind: "local".into(), key_id: None };
        prep.inference_origin = "https://third-party.example/v1".into();
        let cmd = codex_command(root.path(), Path::new("codex"), &prep, &work, None).unwrap();
        let home = codex_home(root.path(), &prep.owner);
        let text = std::fs::read_to_string(home.join("config.toml")).unwrap();
        assert!(!text.contains("third-party.example"));
        assert!(!text.contains("relay.invalid"));
        assert!(!cmd.as_std().get_args().any(|a| a.to_string_lossy().contains("mcp_servers.cloudborne")));
        assert!(cmd.as_std().get_envs().any(|(k, v)| k == KEY_ENV && v.is_none()));
    }

    #[test]
    fn codex_history_has_a_separate_home_for_each_account_and_origin() {
        let root = Path::new("test-agent-root");
        let owner = store::Owner { account_id: 3, origin: "https://relay.example".into() };
        let own = codex_home(root, &owner);
        let other_account = store::Owner { account_id: 4, ..owner.clone() };
        let other_relay = store::Owner { origin: "https://other.example".into(), ..owner.clone() };
        assert_ne!(own, codex_home(root, &other_account));
        assert_ne!(own, codex_home(root, &other_relay));
        assert_eq!(own, codex_home(root, &owner));
    }

    #[test]
    fn codex_command_mounts_mcp_with_an_environment_reference_and_clears_it_on_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let work = root.join("work");
        let mut prep = Prepared {
            network: Default::default(), http: reqwest::Client::new(), vendor: "openai".into(),
            api_key: "dummy-key".into(),
            owner: store::Owner { account_id: 3, origin: "https://relay.example/".into() },
            agent_pat: Some("dummy-pat".into()),
            gateway_session: None, inference_origin: String::new(), wire_override: None, credential: crate::agent::CredentialSelection::default(),
        };
        let cfg = codex_home(root, &prep.owner).join("config.toml");
        let cmd = codex_command(root, Path::new("codex"), &prep, &work, None).unwrap();
        let env = cmd.as_std().get_envs().find(|(k, _)| *k == PAT_ENV).unwrap().1;
        assert_eq!(env.and_then(|v| v.to_str()), Some("dummy-pat"));
        assert!(cmd.as_std().get_args().all(|arg| !arg.to_string_lossy().contains("dummy-pat")));
        let text = std::fs::read_to_string(&cfg).unwrap();
        assert!(!text.contains("dummy-pat"));
        let doc: toml_edit::DocumentMut = text.parse().unwrap();
        let server = &doc["mcp_servers"]["cloudborne"];
        assert_eq!(server["url"].as_str(), Some("https://relay.example/api/v1/mcp"));
        assert_eq!(server["bearer_token_env_var"].as_str(), Some(PAT_ENV));
        let exclude = doc["shell_environment_policy"]["exclude"].as_array().unwrap();
        assert_eq!(exclude.get(0).and_then(toml_edit::Value::as_str), Some(PAT_ENV));

        prep.agent_pat = None;
        let cmd = codex_command(root, Path::new("codex"), &prep, &work, None).unwrap();
        assert!(matches!(cmd.as_std().get_envs().find(|(k, _)| *k == PAT_ENV), Some((_, None))));
        let doc: toml_edit::DocumentMut = std::fs::read_to_string(&cfg).unwrap().parse().unwrap();
        assert!(doc.get("mcp_servers").is_none());
    }

    #[test]
    fn instructions_are_a_valid_toml_string() {
        let s = toml_string("line one\n\"quoted\" \\ back");
        let doc: toml_edit::DocumentMut = format!("x = {s}").parse().unwrap();
        assert_eq!(doc["x"].as_str(), Some("line one\n\"quoted\" \\ back"));
    }

    #[test]
    fn titles_are_first_line_and_short() {
        assert_eq!(title_of("  fix it\nmore"), "fix it");
        assert_eq!(title_of(&"字".repeat(50)).chars().count(), 41);
    }

    #[tokio::test]
    async fn compact_session_checks_owner_busy_state_and_redacts_fallback() {
        let root = tempfile::tempdir().unwrap();
        let owner = store::Owner { account_id: 7, origin: "https://relay.example".into() };
        let other = store::Owner { account_id: 8, ..owner.clone() };
        let id = uuid::Uuid::new_v4().to_string();
        let turn = |prompt: &str| store::Turn {
            prompt: prompt.into(), images: vec![], attachments: vec![], model: None,
            workspace_changed: Some(false),
            items: vec![serde_json::json!({"type":"agent_message","text":"changed sk-secret"})],
            status: "done".into(), failure: None, usage: None,
        };
        let mut session = store::begin_turn(root.path(), &id, "compact".into(), &owner, turn("first")).unwrap();
        session.turns.push(turn("second"));
        session.turns.push(turn("current"));
        store::save_if_present(root.path(), &session).unwrap();
        let prep = Prepared { network: Default::default(), http: reqwest::Client::new(), vendor: "openai".into(), api_key: "sk-secret".into(), owner: owner.clone(), agent_pat: None, gateway_session: None, inference_origin: String::new(), wire_override: None, credential: crate::agent::CredentialSelection::default() };
        let runs = Runs::default();
        assert!(compact_session(root.path(), &runs, &other, &id, &prep, None).await.is_err());
        let active = reserve(Arc::new(runs), &owner, &id).unwrap();
        assert!(compact_session(root.path(), active.reservation.runs.as_ref(), &owner, &id, &prep, None).await.is_err());
        drop(active);
        let runs = Runs::default();
        let (summary, count, compacted) = compact_session(root.path(), &runs, &owner, &id, &prep, None).await.unwrap();
        assert_eq!(count, 1);
        assert!(summary.contains("Goal") && summary.contains("Next Steps"));
        assert!(!summary.contains("sk-secret") && !summary.contains("sk-["));
        assert_eq!(compacted.turns.len(), 3);
        assert_eq!(compacted.compacted_through_turn, Some(1));
    }
}
