use super::{
    memory::{self, LocalProfile, Memory, MemorySnapshot},
    protocol::{Activity, ToolScope, Wire},
    store, Prepared, SendOptions,
};
use crate::error::{Error, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::ipc::Channel;
use tokio::sync::Notify;

const MAX_ANSWER_KEYS: usize = 12;
const MAX_ANSWER_KEY_BYTES: usize = 128;
const MAX_ANSWER_VALUES_PER_KEY: usize = 8;
const MAX_ANSWER_VALUE_BYTES: usize = 512;
const MAX_ANSWER_TOTAL_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MemoryJobEvent {
    Stage {
        stage: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct MemoryBootstrapProbeOptions {
    pub workdir: Option<String>,
    pub model: Option<String>,
    pub lang: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryBootstrapProbeResult {
    pub probe_id: String,
    pub profile_tags: Vec<String>,
    pub impression: String,
    pub questions: Vec<Value>,
    pub has_project: bool,
    pub project_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MemoryBootstrapCommitOptions {
    pub probe_id: String,
    pub answers: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub skipped: bool,
    pub workdir: Option<String>,
    pub model: Option<String>,
    pub lang: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MemoryRefreshOptions {
    pub kind: String,
    pub scope: String,
    pub workdir: Option<String>,
    pub model: Option<String>,
    pub lang: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryJobResult {
    pub snapshot: MemorySnapshot,
    pub changed_scopes: Vec<String>,
    pub summary: String,
    pub revision_id: Option<String>,
    pub no_changes: bool,
}

#[derive(Debug, Clone)]
struct CachedProbe {
    created: Instant,
    project_hash: Option<String>,
    profile: LocalProfile,
    draft_global: String,
    draft_project: Option<String>,
    result: MemoryBootstrapProbeResult,
}

#[derive(Clone, Default)]
pub struct CancelHandle {
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelHandle {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    async fn cancelled(&self) {
        loop {
            if self.is_cancelled() {
                return;
            }
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

pub struct MemoryJobs {
    active: Mutex<HashMap<store::Owner, CancelHandle>>,
    probes: Mutex<HashMap<(store::Owner, String), CachedProbe>>,
}

pub type SharedMemoryJobs = Arc<MemoryJobs>;

impl Default for MemoryJobs {
    fn default() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            probes: Mutex::new(HashMap::new()),
        }
    }
}

impl MemoryJobs {
    pub fn begin(&self, owner: &store::Owner) -> Result<JobGuard<'_>> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if active.contains_key(owner) {
            return Err(Error::Other("A memory job is already running".into()));
        }
        let handle = CancelHandle::default();
        active.insert(owner.clone(), handle.clone());
        Ok(JobGuard {
            jobs: self,
            owner: owner.clone(),
            cancel: handle,
        })
    }

    pub fn cancel_owner(&self, owner: &store::Owner) {
        if let Some(handle) = self.active.lock().unwrap_or_else(|e| e.into_inner()).get(owner) {
            handle.cancel();
        }
        self.probes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(o, _), _| o != owner);
    }

    pub fn cancel_all(&self) {
        for handle in self.active.lock().unwrap_or_else(|e| e.into_inner()).values() {
            handle.cancel();
        }
        self.probes.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    fn put_probe(&self, owner: &store::Owner, probe: CachedProbe) {
        let mut cache = self.probes.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|(cached_owner, _), item| {
            cached_owner != owner || item.created.elapsed() < Duration::from_secs(900)
        });
        cache.insert((owner.clone(), probe.result.probe_id.clone()), probe);
    }

    fn take_probe(&self, owner: &store::Owner, id: &str) -> Option<CachedProbe> {
        self.probes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(owner.clone(), id.to_owned()))
            .filter(|item| item.created.elapsed() < Duration::from_secs(900))
    }
}

pub struct JobGuard<'a> {
    jobs: &'a MemoryJobs,
    owner: store::Owner,
    cancel: CancelHandle,
}

impl JobGuard<'_> {
    fn check_active(&self) -> Result<()> {
        if self.cancel.is_cancelled() {
            return Err(Error::Other("Memory job cancelled".into()));
        }
        Ok(())
    }
}

impl Drop for JobGuard<'_> {
    fn drop(&mut self) {
        self.jobs
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.owner);
    }
}

fn stage(ch: &Channel<MemoryJobEvent>, name: &'static str) {
    let _ = ch.send(MemoryJobEvent::Stage {
        stage: name,
        detail: None,
    });
}

/// Aggressive secret/credential redactor applied before any local profile or
/// session text is sent to a hidden memory LLM or written to memory files (H4).
pub fn redact_sensitive_for_memory(text: &str, api_key: &str) -> String {
    static PEM_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----")
            .unwrap()
    });
    static KNOWN_TOKENS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|",
            r"\bgh[pousr]_[A-Za-z0-9_]{20,}\b|",
            r"\bgithub_pat_[A-Za-z0-9_]{20,}\b|",
            r"\bglpat-[A-Za-z0-9_-]{16,}\b|",
            r"\bnpm_[A-Za-z0-9]{20,}\b|",
            r"\bpypi-[A-Za-z0-9_-]{20,}\b|",
            r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b|",
            r"\bAIza[0-9A-Za-z_-]{35}\b|",
            r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"
        ))
        .unwrap()
    });
    static URL_CREDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^:\s/@]+):([^@\s/]+)@").unwrap()
    });
    static ENV_SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET)\b\s*[:=]\s*)(\S+)").unwrap()
    });

    let scrubbed = super::protocol::scrub_with_key(text, api_key);
    let scrubbed = PEM_BLOCK.replace_all(&scrubbed, "[redacted-private-key]");
    let scrubbed = KNOWN_TOKENS.replace_all(&scrubbed, "[redacted-token]");
    let scrubbed = URL_CREDS.replace_all(&scrubbed, "${1}[redacted]@");
    let scrubbed = ENV_SECRET.replace_all(&scrubbed, "${1}[redacted]");
    scrubbed.into_owned()
}

fn validate_answers(answers: &BTreeMap<String, Vec<String>>) -> Result<()> {
    if answers.len() > MAX_ANSWER_KEYS {
        return Err(Error::Other("Too many bootstrap answers".into()));
    }
    let mut total_bytes = 0usize;
    for (k, vals) in answers {
        if k.len() > MAX_ANSWER_KEY_BYTES {
            return Err(Error::Other("Bootstrap answer key too long".into()));
        }
        if vals.len() > MAX_ANSWER_VALUES_PER_KEY {
            return Err(Error::Other("Too many selections for one question".into()));
        }
        total_bytes = total_bytes.saturating_add(k.len());
        for v in vals {
            if v.len() > MAX_ANSWER_VALUE_BYTES {
                return Err(Error::Other("Bootstrap answer exceeds length limit".into()));
            }
            total_bytes = total_bytes.saturating_add(v.len());
        }
        if total_bytes > MAX_ANSWER_TOTAL_BYTES {
            return Err(Error::Other("Bootstrap answers exceed size limit".into()));
        }
    }
    Ok(())
}

pub fn extract_json(text: &str) -> Option<Value> {
    let text = text.trim();
    let stripped = text
        .strip_prefix("```json")
        .or_else(|| text.strip_prefix("```"))
        .unwrap_or(text)
        .trim()
        .trim_end_matches("```")
        .trim();
    serde_json::from_str(stripped).ok().or_else(|| {
        let start = stripped.find('{')?;
        let end = stripped.rfind('}')?;
        serde_json::from_str(&stripped[start..=end]).ok()
    })
}

fn language(lang: &str) -> &'static str {
    if lang.starts_with("zh") {
        "Simplified Chinese"
    } else {
        "English"
    }
}

fn fallback_questions(lang: &str) -> Vec<Value> {
    if lang.starts_with("zh") {
        vec![
            json!({
                "id": "reply_style",
                "header": "回复风格",
                "question": "平时协作时，你偏爱什么样的回复节奏？",
                "options": [
                    { "label": "简洁直接给结论（推荐）", "description": "少铺垫，先给方案与关键改动" },
                    { "label": "附带思路与原因", "description": "解释取舍和背景，便于顺带了解" }
                ]
            }),
            json!({
                "id": "workflow",
                "header": "协作习惯",
                "question": "遇到有多种做法的需求，你更喜欢我怎么推进？",
                "options": [
                    { "label": "先对齐再动代码（推荐）", "description": "有歧义先用简短选择题确认" },
                    { "label": "按最佳实践直接完成", "description": "减少打断，改完并验证后汇报" }
                ]
            }),
        ]
    } else {
        vec![
            json!({
                "id": "reply_style",
                "header": "Reply style",
                "question": "How concise should responses usually be?",
                "options": [
                    { "label": "Concise & direct (Recommended)", "description": "Lead with the answer and key changes" },
                    { "label": "Explain trade-offs", "description": "Include reasoning and background context" }
                ]
            }),
            json!({
                "id": "workflow",
                "header": "Collaboration",
                "question": "When requirements have multiple valid directions, how should Cloudborne proceed?",
                "options": [
                    { "label": "Align first with quick choices (Recommended)", "description": "Confirm ambiguous product details upfront" },
                    { "label": "Execute with sensible defaults", "description": "Minimize interruptions and verify thoroughly" }
                ]
            }),
        ]
    }
}

fn scrub_text(text: &str, key: &str) -> String {
    redact_sensitive_for_memory(text, key)
        .chars()
        .take(48 * 1024)
        .collect()
}

fn send_options(model: &str, lang: &str) -> SendOptions {
    SendOptions {
        session: format!("memory-{}", uuid::Uuid::new_v4()),
        prompt: String::new(),
        images: vec![],
        attachments: vec![],
        model: model.into(),
        harness: Some("builtin".into()),
        workdir: None,
        use_worktree: None,
        effort: "medium".into(),
        lang: lang.into(),
        clarify: Some(false),
        permission_mode: Some("workspace".into()), credential: None,
    }
}

async fn verify_owner_still_active(prep: &Prepared, guard: &JobGuard<'_>) -> Result<()> {
    guard.check_active()?;
    if let Some(station) = &prep.gateway_session {
        if station.active().await != Some(prep.owner.account_id) {
            return Err(Error::Unauthorized);
        }
    }
    Ok(())
}

async fn hidden_llm(
    prep: &Prepared,
    guard: &JobGuard<'_>,
    model: &str,
    lang: &str,
    system: String,
    prompt: String,
) -> Result<String> {
    verify_owner_still_active(prep, guard).await?;
    let opts = send_options(model, lang);
    let history = vec![json!({ "role": "user", "content": prompt })];
    let channel = Channel::new(|_| Ok(()));
    let mut activity = Activity::new(&channel);
    let stream_fut = Wire::for_prepared(prep).stream_scoped(
        prep,
        &opts,
        &history,
        &system,
        ToolScope::None,
        &mut activity,
        |_, _| {},
    );
    let result = tokio::select! {
        biased;
        _ = guard.cancel.cancelled() => return Err(Error::Other("Memory job cancelled".into())),
        res = stream_fut => res,
    };
    match result {
        Ok(reply) => {
            verify_owner_still_active(prep, guard).await?;
            Ok(redact_sensitive_for_memory(&reply.text, &prep.api_key))
        }
        Err(error) => {
            if super::classify(&error.to_string()) == "auth" {
                if let Some(station) = &prep.gateway_session {
                    station
                        .evict_desktop_gateway_token_if(prep.owner.account_id, &prep.api_key)
                        .await;
                }
            }
            Err(error)
        }
    }
}

fn synthesize_fallback_global(cached: &CachedProbe, opts: &MemoryBootstrapCommitOptions) -> String {
    let is_zh = opts.lang.starts_with("zh");
    let mut lines = Vec::new();
    lines.push(
        if is_zh {
            "# 个人偏好与工作环境"
        } else {
            "# Personal Preferences & Environment"
        }
        .to_string(),
    );
    lines.push(format!("- OS / Arch: {} / {}", cached.profile.os, cached.profile.arch));
    if !cached.profile.shell.is_empty() {
        lines.push(format!("- Shell: {}", cached.profile.shell));
    }
    if !cached.profile.recent_projects.is_empty() {
        let label = if is_zh { "近期项目" } else { "Recent projects" };
        lines.push(format!("- {label}: {}", cached.profile.recent_projects.join(", ")));
    }
    if !opts.skipped && !opts.answers.is_empty() {
        lines.push(String::new());
        lines.push(
            if is_zh {
                "## 协作偏好"
            } else {
                "## Collaboration Preferences"
            }
            .to_string(),
        );
        for (k, vals) in &opts.answers {
            let joined = vals
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            if !joined.is_empty() {
                lines.push(format!("- {k}: {joined}"));
            }
        }
    }
    lines.join("\n")
}

pub async fn probe(
    root: &Path,
    owner: &store::Owner,
    prep: &Prepared,
    model: &str,
    opts: MemoryBootstrapProbeOptions,
    jobs: &MemoryJobs,
    ch: &Channel<MemoryJobEvent>,
) -> Result<MemoryBootstrapProbeResult> {
    let guard = jobs.begin(owner)?;
    stage(ch, "scanning_local");
    let root_owned = root.to_owned();
    let owner_owned = owner.clone();
    let work = memory::project(root, opts.workdir.as_deref())?;
    let project_hash = Memory::new(root, owner, work.as_deref(), &prep.api_key).project_hash();
    let work_owned = work.clone();
    let home = crate::tools::home_dir();
    let profile = tokio::task::spawn_blocking(move || {
        memory::collect_local_profile(&home, work_owned.as_deref(), &root_owned, &owner_owned)
    })
    .await
    .map_err(|e| Error::Other(e.to_string()))?;

    stage(ch, "analyzing_profile");
    let profile_json = redact_sensitive_for_memory(
        &serde_json::to_string(&profile).map_err(|e| Error::Other(e.to_string()))?,
        &prep.api_key,
    );
    let lang = language(&opts.lang);
    let recommended = if opts.lang.starts_with("zh") {
        "（推荐）"
    } else {
        "(Recommended)"
    };
    let system = format!(
        "You are Cloudborne's hidden memory bootstrap analyst. Reply ONLY with strict JSON in {lang}. \
Never include secrets, credentials, tokens, or sensitive paths. \
Produce {{\"profile_tags\": string[], \"impression\": string, \"draft_global\": string, \"draft_project\": string|null, \"questions\": [{{\"id\": string, \"header\": string, \"question\": string, \"options\": [{{\"label\": string, \"description\": string}}]}}]}}. \
Keep impression warm and concise (1-2 sentences). Ask 2-4 short, plain-language questions ONLY for genuinely uncertain user preferences (reply tone/length, autonomy vs asking first, coding/testing conventions, primary focus). Put {recommended} at the end of the first option label of each question."
    );
    let prompt = format!("Safe local profile and project digest:\n{profile_json}\nReturn the JSON object now.");
    let raw = hidden_llm(prep, &guard, model, &opts.lang, system, prompt).await?;
    stage(ch, "drafting_questions");

    let parsed = extract_json(&raw);
    let tags = parsed
        .as_ref()
        .and_then(|v| v["profile_tags"].as_array())
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(|s| scrub_text(s, &prep.api_key))
                .filter(|s| !s.is_empty())
                .take(8)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| vec![format!("{} · {}", profile.os, profile.arch)]);
    let impression = parsed
        .as_ref()
        .and_then(|v| v["impression"].as_str())
        .map(|s| scrub_text(s, &prep.api_key))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if opts.lang.starts_with("zh") {
                format!(
                    "已探访你的 {} ({}) 环境，发现了 {} 项已安装工具。",
                    profile.os,
                    profile.arch,
                    profile.tools.len()
                )
            } else {
                format!(
                    "Explored your {} ({}) environment with {} tool entries.",
                    profile.os,
                    profile.arch,
                    profile.tools.len()
                )
            }
        });
    let draft_global = parsed
        .as_ref()
        .and_then(|v| v["draft_global"].as_str())
        .map(|s| scrub_text(s, &prep.api_key))
        .unwrap_or_default();
    let draft_project = parsed
        .as_ref()
        .and_then(|v| v["draft_project"].as_str())
        .map(|s| scrub_text(s, &prep.api_key))
        .filter(|s| !s.trim().is_empty());
    let questions = parsed
        .as_ref()
        .and_then(|v| v["questions"].as_array())
        .map(|a| {
            a.iter()
                .filter(|q| q["id"].is_string() && q["question"].is_string())
                .take(4)
                .cloned()
                .collect::<Vec<_>>()
        })
        .filter(|q| !q.is_empty())
        .unwrap_or_else(|| fallback_questions(&opts.lang));

    let result = MemoryBootstrapProbeResult {
        probe_id: uuid::Uuid::new_v4().to_string(),
        profile_tags: tags,
        impression,
        questions,
        has_project: work.is_some(),
        project_name: work
            .as_ref()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().into_owned()),
    };
    verify_owner_still_active(prep, &guard).await?;
    jobs.put_probe(
        owner,
        CachedProbe {
            created: Instant::now(),
            project_hash,
            profile,
            draft_global,
            draft_project,
            result: result.clone(),
        },
    );
    Ok(result)
}

pub async fn commit(
    root: &Path,
    owner: &store::Owner,
    prep: &Prepared,
    model: &str,
    opts: MemoryBootstrapCommitOptions,
    jobs: &MemoryJobs,
    ch: &Channel<MemoryJobEvent>,
) -> Result<MemoryJobResult> {
    validate_answers(&opts.answers)?;
    let guard = jobs.begin(owner)?;
    let work = memory::project(root, opts.workdir.as_deref())?;
    let mem = Memory::new(root, owner, work.as_deref(), &prep.api_key);
    let current_project_hash = mem.project_hash();
    let cached = jobs
        .take_probe(owner, &opts.probe_id)
        .ok_or_else(|| Error::Other("Bootstrap probe expired".into()))?;
    if cached.project_hash != current_project_hash {
        return Err(Error::Other(
            "Workspace changed since discovery started; please run discovery again".into(),
        ));
    }
    stage(ch, "writing_memory");

    let lang = language(&opts.lang);
    let system = format!(
        "You are Cloudborne's hidden memory curator. Reply ONLY with strict JSON {{\"global\": string, \"project\": string|null, \"summary\": string}} in {lang}. \
Produce clean, scannable Markdown under 16 KiB per scope containing durable personal preferences, workflow habits, and (if a project digest is present) repository conventions. Never include secrets, tokens, or transient details."
    );
    let answers_json = redact_sensitive_for_memory(
        &serde_json::to_string(&opts.answers).unwrap_or_default(),
        &prep.api_key,
    );
    let profile_json = redact_sensitive_for_memory(
        &serde_json::to_string(&cached.profile).unwrap_or_default(),
        &prep.api_key,
    );
    let prompt = format!(
        "Initial profile: {profile_json}\nDraft global:\n{}\nDraft project:\n{}\nUser answers: {answers_json}\nSkipped questions: {}\nDistill the final memory now.",
        cached.draft_global,
        cached.draft_project.as_deref().unwrap_or_default(),
        opts.skipped,
    );
    let raw = hidden_llm(prep, &guard, model, &opts.lang, system, prompt).await?;
    let value = extract_json(&raw);

    let global = value
        .as_ref()
        .and_then(|v| v["global"].as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| redact_sensitive_for_memory(s, &prep.api_key))
        .or_else(|| (!cached.draft_global.trim().is_empty()).then(|| cached.draft_global.clone()))
        .unwrap_or_else(|| synthesize_fallback_global(&cached, &opts));
    let project = if work.is_some() {
        value
            .as_ref()
            .and_then(|v| v["project"].as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| redact_sensitive_for_memory(s, &prep.api_key))
            .or(cached.draft_project)
    } else {
        None
    };
    let default_summary = if opts.lang.starts_with("zh") {
        "初识记忆已落笔"
    } else {
        "Initial memory crafted"
    };
    let summary = value
        .as_ref()
        .and_then(|v| v["summary"].as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(default_summary);

    verify_owner_still_active(prep, &guard).await?;
    let (snapshot, revision_id, changed_scopes) =
        mem.apply_job_update(Some(&global), project.as_deref(), "bootstrap", summary)?;
    Ok(MemoryJobResult {
        snapshot,
        no_changes: changed_scopes.is_empty(),
        changed_scopes,
        summary: scrub_text(summary, &prep.api_key),
        revision_id,
    })
}

fn harvest(
    root: &Path,
    owner: &store::Owner,
    watermark: Option<i64>,
    work: Option<&Path>,
    api_key: &str,
) -> String {
    let mut sessions = store::owner_sessions(root, owner)
        .into_iter()
        .filter(|s| !s.turns.is_empty() && watermark.is_none_or(|w| s.updated_at > w))
        .collect::<Vec<_>>();
    sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    if sessions.is_empty() {
        sessions = store::owner_sessions(root, owner)
            .into_iter()
            .filter(|s| !s.turns.is_empty())
            .collect();
        sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    }
    let mut out = String::new();
    for session in sessions.into_iter().take(8) {
        if out.len() >= 40 * 1024 {
            break;
        }
        let project_label = session
            .workdir
            .as_deref()
            .and_then(|w| Path::new(w).file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        out.push_str(&format!(
            "\n--- Session (updated_at={}, project={}) ---\n",
            session.updated_at,
            redact_sensitive_for_memory(&project_label, api_key)
        ));
        for turn in session.turns.iter().rev().take(6).rev() {
            if out.len() >= 40 * 1024 {
                break;
            }
            let prompt: String = redact_sensitive_for_memory(&turn.prompt, api_key)
                .chars()
                .take(600)
                .collect();
            if !prompt.trim().is_empty() {
                out.push_str("User: ");
                out.push_str(&prompt);
                out.push('\n');
            }
            for item in &turn.items {
                match item["type"].as_str() {
                    Some("steer_message") => {
                        if let Some(text) = item["text"].as_str() {
                            let clean: String = redact_sensitive_for_memory(text, api_key)
                                .chars()
                                .take(400)
                                .collect();
                            out.push_str("User steer/correction: ");
                            out.push_str(&clean);
                            out.push('\n');
                        }
                    }
                    Some("file_change") => {
                        if let Some(changes) = item["changes"].as_array() {
                            let paths = changes
                                .iter()
                                .filter_map(|c| c["path"].as_str())
                                .filter(|p| !crate::workbench::sensitive(Path::new(p)))
                                .take(5)
                                .collect::<Vec<_>>()
                                .join(", ");
                            if !paths.is_empty() {
                                out.push_str("Changed files: ");
                                out.push_str(&redact_sensitive_for_memory(&paths, api_key));
                                out.push('\n');
                            }
                        }
                    }
                    Some("agent_message") => {
                        if let Some(text) = item["text"].as_str() {
                            let clean: String = redact_sensitive_for_memory(text, api_key)
                                .chars()
                                .take(240)
                                .collect();
                            if !clean.trim().is_empty() {
                                out.push_str("Assistant note: ");
                                out.push_str(&clean);
                                out.push('\n');
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    if let Some(work) = work {
        out.push_str("\nCurrent project digest:\n");
        out.push_str(&redact_sensitive_for_memory(
            &super::instructions::repo_digest(work).text,
            api_key,
        ));
    }
    out.chars().take(48 * 1024).collect()
}

pub async fn refresh(
    root: &Path,
    owner: &store::Owner,
    prep: &Prepared,
    model: &str,
    opts: MemoryRefreshOptions,
    jobs: &MemoryJobs,
    runs_active: bool,
    ch: &Channel<MemoryJobEvent>,
) -> Result<MemoryJobResult> {
    let guard = jobs.begin(owner)?;
    let requested_scope = opts.scope.clone();
    let work = memory::project(root, opts.workdir.as_deref())?;
    let mem = Memory::new(root, owner, work.as_deref(), &prep.api_key);
    let before = mem.snapshot()?;
    if opts.kind == "dream" && (runs_active || !before.dream_due) {
        return Ok(MemoryJobResult {
            snapshot: before,
            changed_scopes: vec![],
            summary: if runs_active {
                "Skipped while coding"
            } else {
                "Dream is not due"
            }
            .into(),
            revision_id: None,
            no_changes: true,
        });
    }

    stage(ch, "scanning_sessions");
    let meta = mem.load_for_job()?;
    let root_owned = root.to_owned();
    let owner_owned = owner.clone();
    let work_owned = work.clone();
    let api_key_owned = prep.api_key.clone();
    let watermark = meta.watermark;
    let sessions = tokio::task::spawn_blocking(move || {
        harvest(
            &root_owned,
            &owner_owned,
            watermark,
            work_owned.as_deref(),
            &api_key_owned,
        )
    })
    .await
    .map_err(|e| Error::Other(e.to_string()))?;

    stage(ch, "consolidating");
    let today = chrono::Local::now().format("%Y-%m-%d");
    let system = format!(
        "You are AutoDream, Cloudborne's hidden memory consolidator. Today is {today}. Reply ONLY with strict JSON \
{{\"global\": string|null, \"project\": string|null, \"changed_scopes\": string[], \"summary\": string, \"no_changes\": boolean}} in {}. \
Follow four mandatory phases: (1) review existing global & project memory; (2) extract durable user preferences, explicit corrections, and stable project conventions from recent sessions; (3) resolve contradictions and convert relative dates ('yesterday', 'last week') into absolute YYYY-MM-DD dates; (4) prune stale, completed, or duplicate entries to keep each scope crisp and well under 16 KiB. Never store secrets, credentials, or one-off task logs.",
        language(&opts.lang)
    );
    let prompt = format!(
        "Requested scope: {requested_scope}\nCurrent global memory:\n{}\n\nCurrent project memory:\n{}\n\nRecent session signals:\n{}",
        redact_sensitive_for_memory(&before.global, &prep.api_key),
        redact_sensitive_for_memory(&before.project, &prep.api_key),
        sessions
    );
    let raw = hidden_llm(prep, &guard, model, &opts.lang, system, prompt).await?;
    let value = extract_json(&raw).ok_or_else(|| {
        Error::Other(
            if opts.lang.starts_with("zh") {
                "记忆整理返回格式异常，本次未改动记忆，可稍后重试"
            } else {
                "Could not parse memory consolidation response; memory left unchanged"
            }
            .into(),
        )
    })?;
    stage(ch, "pruning");

    verify_owner_still_active(prep, &guard).await?;
    let no_changes = value["no_changes"].as_bool().unwrap_or(false);
    let no_change_summary = if opts.lang.starts_with("zh") {
        "记忆已是最新状态，无需调整"
    } else {
        "No durable changes found"
    };
    if no_changes {
        let (snapshot, _, _) = mem.apply_job_update(None, None, &opts.kind, no_change_summary)?;
        return Ok(MemoryJobResult {
            snapshot,
            changed_scopes: vec![],
            summary: no_change_summary.into(),
            revision_id: None,
            no_changes: true,
        });
    }

    let raw_global = value["global"].as_str().map(|s| redact_sensitive_for_memory(s, &prep.api_key));
    let raw_project = value["project"].as_str().map(|s| redact_sensitive_for_memory(s, &prep.api_key));
    let next_global = if requested_scope == "project" {
        None
    } else {
        raw_global
    };
    let next_project = if requested_scope == "global" {
        None
    } else {
        raw_project
    };
    let default_summary = if opts.lang.starts_with("zh") {
        "记忆已整理更新"
    } else {
        "Memory consolidated"
    };
    let summary = value["summary"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(default_summary);
    let (snapshot, revision_id, changed_scopes) =
        mem.apply_job_update(next_global.as_deref(), next_project.as_deref(), &opts.kind, summary)?;
    Ok(MemoryJobResult {
        snapshot,
        no_changes: changed_scopes.is_empty(),
        changed_scopes,
        summary: scrub_text(summary, &prep.api_key),
        revision_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::test_relay::serve;

    fn chat_sse(text: &str) -> (&'static str, String) {
        (
            "200 OK",
            format!(
                "data: {}\r\n\r\ndata: [DONE]\r\n\r\n",
                json!({"choices":[{"delta":{"content":text},"finish_reason":"stop"}]})
            ),
        )
    }

    fn prep_for(owner: store::Owner) -> Prepared {
        Prepared {
            network: Default::default(),
            http: reqwest::Client::new(),
            vendor: "deepseek".into(),
            api_key: "cb_dt_test_secret".into(),
            owner,
            agent_pat: None,
            gateway_session: None, inference_origin: String::new(), wire_override: None, credential: crate::agent::CredentialSelection::default(),
        }
    }

    #[test]
    fn extracts_fenced_json_and_redacts_secrets_for_memory() {
        assert_eq!(extract_json("```json\n{\"x\":1}\n```\n").unwrap()["x"], 1);
        assert_eq!(extract_json("prefix {\"y\":true} tail").unwrap()["y"], true);

        let aws = format!("{}IOSFODNN7EXAMPLE", "AKIA");
        let gh = format!("{}_{}", "ghp", "a".repeat(36));
        let jwt = format!(
            "{}.{}.{}",
            "eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9",
            "eyJzdWIiOiJ0ZXN0dXNlciJ9",
            "signaturepayload12345"
        );
        let raw = format!(
            "AWS_ACCESS_KEY_ID={aws} \
DATABASE_URL=postgres://admin:supersecret@db.internal:5432/prod \
token={gh} \
jwt={jwt} \
-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\n-----END PRIVATE KEY-----"
        );
        let clean = redact_sensitive_for_memory(&raw, "cb_dt_test_secret");
        for leak in [aws.as_str(), "supersecret", &gh[..14], "signaturepayload12345", "MIIEvQIBADAN"] {
            assert!(!clean.contains(leak), "leaked {leak} in {clean}");
        }
    }

    #[test]
    fn rejects_oversized_bootstrap_answers() {
        let mut oversized = BTreeMap::new();
        oversized.insert("k".into(), vec!["x".repeat(MAX_ANSWER_VALUE_BYTES + 1)]);
        assert!(validate_answers(&oversized).is_err());

        let mut too_many = BTreeMap::new();
        for i in 0..=MAX_ANSWER_KEYS {
            too_many.insert(format!("q{i}"), vec!["ok".into()]);
        }
        assert!(validate_answers(&too_many).is_err());
    }

    #[tokio::test]
    async fn bootstrap_probe_and_commit_distill_answers_isolate_owners_and_bind_project() {
        let probe_json = json!({
            "profile_tags": ["macOS · arm64", "Rust & TS"],
            "impression": "你习惯使用 Rust 与 TypeScript 构建桌面端工具。",
            "draft_global": "# 偏好\n- 使用中文",
            "draft_project": "# 项目\n- Tauri 桌面端",
            "questions": [{
                "id": "tone",
                "header": "回复风格",
                "question": "平时怎么回复最顺手？",
                "options": [
                    {"label": "简洁结论（推荐）", "description": "先给结果"},
                    {"label": "详细展开", "description": "附带原理"}
                ]
            }]
        })
        .to_string();
        let commit_json = json!({
            "global": "# 个人偏好\n- 默认用中文简洁回复\n- 忽略 cb_dt_test_secret",
            "project": "# 项目约定\n- 运行 cargo test 与 npm test",
            "summary": "已生成全局偏好与项目约定"
        })
        .to_string();

        let (origin, seen) = serve(vec![chat_sse(&probe_json), chat_sse(&probe_json), chat_sse(&commit_json)]).await;
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::workbench::directory(&tmp.path().to_string_lossy()).unwrap();
        let project_a = root.join("repo-a");
        let project_b = root.join("repo-b");
        std::fs::create_dir(&project_a).unwrap();
        std::fs::create_dir(&project_b).unwrap();
        let owner = store::Owner { origin: origin.clone(), account_id: 11 };
        let stranger = store::Owner { origin: origin.clone(), account_id: 12 };
        let prep = prep_for(owner.clone());
        let jobs = MemoryJobs::default();
        let ch = Channel::new(|_| Ok(()));

        // Probe on project A, attempt commit on project B -> MUST fail (H3).
        let probe_a = probe(
            &root,
            &owner,
            &prep,
            "deepseek-v4.1-flash",
            MemoryBootstrapProbeOptions {
                workdir: Some(project_a.to_string_lossy().into_owned()),
                model: Some("deepseek-v4.1-flash".into()),
                lang: "zh-CN".into(),
            },
            &jobs,
            &ch,
        )
        .await
        .unwrap();
        let wrong_project = commit(
            &root,
            &owner,
            &prep,
            "deepseek-v4.1-flash",
            MemoryBootstrapCommitOptions {
                probe_id: probe_a.probe_id,
                answers: BTreeMap::new(),
                skipped: true,
                workdir: Some(project_b.to_string_lossy().into_owned()),
                model: None,
                lang: "zh-CN".into(),
            },
            &jobs,
            &ch,
        )
        .await;
        assert!(wrong_project.is_err());

        // Probe again on project A, verify stranger cannot redeem, then commit on project A.
        let probed = probe(
            &root,
            &owner,
            &prep,
            "deepseek-v4.1-flash",
            MemoryBootstrapProbeOptions {
                workdir: Some(project_a.to_string_lossy().into_owned()),
                model: Some("deepseek-v4.1-flash".into()),
                lang: "zh-CN".into(),
            },
            &jobs,
            &ch,
        )
        .await
        .unwrap();
        assert_eq!(probed.profile_tags, vec!["macOS · arm64", "Rust & TS"]);
        assert_eq!(probed.questions.len(), 1);
        assert!(probed.has_project);

        let stolen = commit(
            &root,
            &stranger,
            &prep,
            "deepseek-v4.1-flash",
            MemoryBootstrapCommitOptions {
                probe_id: probed.probe_id.clone(),
                answers: BTreeMap::new(),
                skipped: false,
                workdir: Some(project_a.to_string_lossy().into_owned()),
                model: None,
                lang: "zh-CN".into(),
            },
            &jobs,
            &ch,
        )
        .await;
        assert!(stolen.is_err());

        let mut answers = BTreeMap::new();
        answers.insert("tone".into(), vec!["简洁结论（推荐）".into()]);
        let committed = commit(
            &root,
            &owner,
            &prep,
            "deepseek-v4.1-flash",
            MemoryBootstrapCommitOptions {
                probe_id: probed.probe_id,
                answers,
                skipped: false,
                workdir: Some(project_a.to_string_lossy().into_owned()),
                model: None,
                lang: "zh-CN".into(),
            },
            &jobs,
            &ch,
        )
        .await
        .unwrap();
        assert!(!committed.no_changes);
        assert_eq!(committed.changed_scopes, vec!["global", "project"]);
        assert!(committed.snapshot.global.contains("默认用中文简洁回复"));
        assert!(!committed.snapshot.global.contains("cb_dt_test_secret"));
        assert!(committed.snapshot.project.contains("cargo test"));
        assert!(committed.snapshot.last_bootstrap_at.is_some());
        assert_eq!(committed.snapshot.diary[0].kind, "bootstrap");

        let reqs = seen.await.unwrap();
        assert_eq!(reqs.len(), 3);
        assert!(reqs[2].contains("简洁结论"));
    }

    #[tokio::test]
    async fn refresh_respects_dream_gates_scope_filter_redaction_and_malformed_json_preserves_watermark() {
        let manual_json = json!({
            "global": "# Global\n- Prefer Vitest",
            "project": "# Project\n- Should NOT be written when scope=global",
            "changed_scopes": ["global", "project"],
            "summary": "Added Vitest preference",
            "no_changes": false
        })
        .to_string();
        let (origin, seen) = serve(vec![chat_sse(&manual_json), chat_sse("not json at all")]).await;
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::workbench::directory(&tmp.path().to_string_lossy()).unwrap();
        let project = root.join("repo");
        std::fs::create_dir(&project).unwrap();
        let owner = store::Owner { origin: origin.clone(), account_id: 21 };
        let prep = prep_for(owner.clone());
        let jobs = MemoryJobs::default();
        let ch = Channel::new(|_| Ok(()));

        // Seed 2 sessions including an AWS key and DB credential (must be scrubbed before relay!).
        let mk = |p: &str| store::Turn {
            prompt: p.into(), images: vec![], attachments: vec![], model: None,
            workspace_changed: Some(false), items: vec![], status: "done".into(), failure: None, usage: None,
        };
        let aws_sample = format!("{}IOSFODNN7EXAMPLE", "AKIA");
        store::begin_turn(
            &root,
            &uuid::Uuid::new_v4().to_string(),
            "t1".into(),
            &owner,
            mk(&format!("always use vitest; AWS_ACCESS_KEY_ID={aws_sample}")),
        )
        .unwrap();
        store::begin_turn(
            &root,
            &uuid::Uuid::new_v4().to_string(),
            "t2".into(),
            &owner,
            mk("keep css clean; postgres://user:mysecretpass@host/db"),
        )
        .unwrap();

        // Dream while busy skips without touching the relay.
        let skipped = refresh(
            &root,
            &owner,
            &prep,
            "deepseek-v4.1-flash",
            MemoryRefreshOptions {
                kind: "dream".into(),
                scope: "all".into(),
                workdir: Some(project.to_string_lossy().into_owned()),
                model: None,
                lang: "en".into(),
            },
            &jobs,
            true,
            &ch,
        )
        .await
        .unwrap();
        assert!(skipped.no_changes);

        // Manual refresh scoped to "global" must NOT write project memory.
        let manual = refresh(
            &root,
            &owner,
            &prep,
            "deepseek-v4.1-flash",
            MemoryRefreshOptions {
                kind: "manual".into(),
                scope: "global".into(),
                workdir: Some(project.to_string_lossy().into_owned()),
                model: None,
                lang: "en".into(),
            },
            &jobs,
            false,
            &ch,
        )
        .await
        .unwrap();
        assert_eq!(manual.changed_scopes, vec!["global"]);
        assert!(manual.snapshot.global.contains("Prefer Vitest"));
        assert!(manual.snapshot.project.is_empty());

        // Add another session after watermark, then feed malformed JSON: must return Err AND keep pending_sessions=1 (M1).
        let later_id = uuid::Uuid::new_v4().to_string();
        let mut later = store::begin_turn(&root, &later_id, "t3".into(), &owner, mk("prefer terse diffs")).unwrap();
        later.updated_at += 10;
        store::save_if_present(&root, &later).unwrap();
        let before_malformed = Memory::new(&root, &owner, Some(&project), "").snapshot().unwrap();
        assert_eq!(before_malformed.pending_sessions, 1);

        let malformed = refresh(
            &root,
            &owner,
            &prep,
            "deepseek-v4.1-flash",
            MemoryRefreshOptions {
                kind: "manual".into(),
                scope: "all".into(),
                workdir: Some(project.to_string_lossy().into_owned()),
                model: None,
                lang: "en".into(),
            },
            &jobs,
            false,
            &ch,
        )
        .await;
        assert!(malformed.is_err());
        let after_malformed = Memory::new(&root, &owner, Some(&project), "").snapshot().unwrap();
        assert_eq!(after_malformed.pending_sessions, 1);
        assert!(after_malformed.global.contains("Prefer Vitest"));

        let reqs = seen.await.unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].contains("always use vitest"));
        assert!(!reqs[0].contains(&aws_sample));
        assert!(!reqs[0].contains("mysecretpass"));
    }
}
