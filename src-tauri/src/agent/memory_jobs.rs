use super::{memory::{self, LocalProfile, Memory, MemorySnapshot}, protocol::{Activity, ToolScope, Wire}, store, Prepared, SendOptions};
use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashMap, HashSet}, path::Path, sync::{Arc, Mutex}, time::{Duration, Instant}};
use tauri::ipc::Channel;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MemoryJobEvent {
    Stage { stage: &'static str, #[serde(skip_serializing_if = "Option::is_none")] detail: Option<String> },
}
#[derive(Debug, Clone, Deserialize)]
pub struct MemoryBootstrapProbeOptions { pub workdir: Option<String>, pub model: Option<String>, pub lang: String }
#[derive(Debug, Clone, Serialize)]
pub struct MemoryBootstrapProbeResult { pub probe_id: String, pub profile_tags: Vec<String>, pub impression: String, pub questions: Vec<Value>, pub has_project: bool, pub project_name: Option<String> }
#[derive(Debug, Clone, Deserialize)]
pub struct MemoryBootstrapCommitOptions { pub probe_id: String, pub answers: BTreeMap<String, Vec<String>>, #[serde(default)] pub skipped: bool, pub workdir: Option<String>, pub model: Option<String>, pub lang: String }
#[derive(Debug, Clone, Deserialize)]
pub struct MemoryRefreshOptions { pub kind: String, pub scope: String, pub workdir: Option<String>, pub model: Option<String>, pub lang: String }
#[derive(Debug, Clone, Serialize)]
pub struct MemoryJobResult { pub snapshot: MemorySnapshot, pub changed_scopes: Vec<String>, pub summary: String, pub revision_id: Option<String>, pub no_changes: bool }

#[derive(Debug, Clone)]
struct CachedProbe { created: Instant, profile: LocalProfile, draft_global: String, draft_project: Option<String>, result: MemoryBootstrapProbeResult }
pub struct MemoryJobs { locks: Mutex<HashSet<store::Owner>>, probes: Mutex<HashMap<(store::Owner, String), CachedProbe>> }
pub type SharedMemoryJobs = Arc<MemoryJobs>;
impl Default for MemoryJobs { fn default() -> Self { Self { locks: Mutex::new(HashSet::new()), probes: Mutex::new(HashMap::new()) } } }
impl MemoryJobs {
    pub fn begin(&self, owner: &store::Owner) -> Result<JobGuard<'_>> {
        let mut locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if !locks.insert(owner.clone()) { return Err(Error::Other("A memory job is already running".into())); }
        Ok(JobGuard { jobs: self, owner: owner.clone() })
    }
    fn put_probe(&self, owner: &store::Owner, probe: CachedProbe) {
        let mut cache = self.probes.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|(cached_owner, _), item| cached_owner != owner || item.created.elapsed() < Duration::from_secs(900));
        cache.insert((owner.clone(), probe.result.probe_id.clone()), probe);
    }
    fn take_probe(&self, owner: &store::Owner, id: &str) -> Option<CachedProbe> {
        self.probes.lock().unwrap_or_else(|e| e.into_inner()).remove(&(owner.clone(), id.to_owned())).filter(|item| item.created.elapsed() < Duration::from_secs(900))
    }
}
pub struct JobGuard<'a> { jobs: &'a MemoryJobs, owner: store::Owner }
impl Drop for JobGuard<'_> { fn drop(&mut self) { self.jobs.locks.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.owner); } }
fn stage(ch: &Channel<MemoryJobEvent>, name: &'static str) { let _ = ch.send(MemoryJobEvent::Stage { stage: name, detail: None }); }

pub fn extract_json(text: &str) -> Option<Value> {
    let text = text.trim();
    let text = text.strip_prefix("```json").or_else(|| text.strip_prefix("```")).unwrap_or(text).trim().trim_end_matches('`').trim();
    serde_json::from_str(text).ok().or_else(|| { let start = text.find('{')?; let end = text.rfind('}')?; serde_json::from_str(&text[start..=end]).ok() })
}
fn language(lang: &str) -> &'static str { if lang.starts_with("zh") { "Simplified Chinese" } else { "English" } }
fn fallback_questions(lang: &str) -> Vec<Value> {
    let recommended = if lang.starts_with("zh") { "（推荐）" } else { "(Recommended)" };
    vec![json!({"id":"style","header":if lang.starts_with("zh"){"工作方式"}else{"Working style"},"question":if lang.starts_with("zh"){"你希望助手平时怎样配合？"}else{"How should the assistant usually work with you?"},"options":[{"label":format!("{}{}",if lang.starts_with("zh"){"先做再汇报"}else{"Act first and report"},recommended),"description":if lang.starts_with("zh"){"直接推进安全的小步骤"}else{"Proceed with safe small steps"}},{"label":if lang.starts_with("zh"){"每一步先说明"}else{"Explain each step first"},"description":if lang.starts_with("zh"){"先给计划再执行"}else{"Give a plan before acting"}}]})]
}
fn scrub_text(text: &str, key: &str) -> String { super::protocol::scrub_with_key(text, key).chars().take(48 * 1024).collect() }
fn send_options(model: &str, lang: &str) -> SendOptions {
    SendOptions { session: format!("memory-{}", uuid::Uuid::new_v4()), prompt: String::new(), images: vec![], attachments: vec![], model: model.into(), harness: Some("builtin".into()), workdir: None, use_worktree: None, effort: "high".into(), lang: lang.into(), clarify: Some(false), permission_mode: Some("workspace".into()) }
}
async fn hidden_llm(prep: &Prepared, model: &str, lang: &str, system: String, prompt: String) -> Result<String> {
    let opts = send_options(model, lang);
    let history = vec![json!({"role":"user","content":prompt})];
    let channel = Channel::new(|_| Ok(()));
    let mut activity = Activity::new(&channel);
    let reply = Wire::for_vendor(&prep.vendor).stream_scoped(prep, &opts, &history, &system, ToolScope::None, &mut activity, |_, _| {}).await?;
    Ok(super::protocol::scrub_with_key(&reply.text, &prep.api_key))
}

pub async fn probe(root: &Path, owner: &store::Owner, prep: &Prepared, model: &str, opts: MemoryBootstrapProbeOptions, jobs: &MemoryJobs, ch: &Channel<MemoryJobEvent>) -> Result<MemoryBootstrapProbeResult> {
    let _guard = jobs.begin(owner)?;
    stage(ch, "scanning_local");
    let root_owned = root.to_owned(); let owner_owned = owner.clone(); let work = memory::project(root, opts.workdir.as_deref())?; let work_owned = work.clone(); let home = crate::tools::home_dir();
    let profile = tokio::task::spawn_blocking(move || memory::collect_local_profile(&home, work_owned.as_deref(), &root_owned, &owner_owned)).await.map_err(|e| Error::Other(e.to_string()))?;
    stage(ch, "analyzing_profile");
    let profile_json = serde_json::to_string(&profile).map_err(|e| Error::Other(e.to_string()))?;
    let lang = language(&opts.lang);
    let system = format!("You are Cloudborne's hidden memory bootstrap analyst. Reply only with strict JSON. Use {lang}. Never include secrets, credentials, tokens, or sensitive paths. Produce {{profile_tags: string[], impression: string, draft_global: string, draft_project: string|null, questions: [{{id,header,question,options:[{{label,description}}]}}]}}. Ask 2-4 plain-language questions only for genuinely uncertain user preferences, reply style, workflow/autonomy, code/review preferences, or main role. Put {recommended} on the first option label of every question.", recommended = if opts.lang.starts_with("zh") { "（推荐）" } else { "(Recommended)" });
    let prompt = format!("Safe local profile and project digest:\n{profile_json}\nReturn the JSON object now.");
    let raw = hidden_llm(prep, model, &opts.lang, system, prompt).await.unwrap_or_default();
    stage(ch, "drafting_questions");
    let parsed = extract_json(&raw);
    let tags = parsed.as_ref().and_then(|v| v["profile_tags"].as_array()).map(|a| a.iter().filter_map(Value::as_str).map(|s| scrub_text(s, &prep.api_key)).collect()).unwrap_or_else(|| vec![profile.os.clone(), profile.arch.clone()]);
    let impression = parsed.as_ref().and_then(|v| v["impression"].as_str()).map(|s| scrub_text(s, &prep.api_key)).filter(|s| !s.is_empty()).unwrap_or_else(|| format!("{} {} computer with {} detected tools", profile.os, profile.arch, profile.tools.len()));
    let draft_global = parsed.as_ref().and_then(|v| v["draft_global"].as_str()).map(|s| scrub_text(s, &prep.api_key)).unwrap_or_default();
    let draft_project = parsed.as_ref().and_then(|v| v["draft_project"].as_str()).map(|s| scrub_text(s, &prep.api_key));
    let questions = parsed.as_ref().and_then(|v| v["questions"].as_array()).map(|a| a.iter().take(4).cloned().collect()).filter(|q: &Vec<Value>| !q.is_empty()).unwrap_or_else(|| fallback_questions(&opts.lang));
    let result = MemoryBootstrapProbeResult { probe_id: uuid::Uuid::new_v4().to_string(), profile_tags: tags, impression, questions, has_project: work.is_some(), project_name: work.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()) };
    jobs.put_probe(owner, CachedProbe { created: Instant::now(), profile, draft_global, draft_project, result: result.clone() });
    Ok(result)
}

pub async fn commit(root: &Path, owner: &store::Owner, prep: &Prepared, model: &str, opts: MemoryBootstrapCommitOptions, jobs: &MemoryJobs, ch: &Channel<MemoryJobEvent>) -> Result<MemoryJobResult> {
    let _guard = jobs.begin(owner)?; let cached = jobs.take_probe(owner, &opts.probe_id).ok_or_else(|| Error::Other("Bootstrap probe expired".into()))?; stage(ch, "writing_memory");
    let work = memory::project(root, opts.workdir.as_deref())?; let mem = Memory::new(root, owner, work.as_deref(), &prep.api_key); let lang = language(&opts.lang);
    let system = format!("You are a hidden memory editor. Reply only with strict JSON {{global:string,project:string|null,summary:string}} in {lang}. Produce clean scannable Markdown no longer than 16 KiB per scope. Preserve only durable preferences and project conventions. Never save secrets or transient details.");
    let prompt = format!("Initial profile: {}\nDraft global: {}\nDraft project: {}\nUser answers: {}\nSkipped: {}\nDistill the final memory.", serde_json::to_string(&cached.profile).unwrap_or_default(), cached.draft_global, cached.draft_project.as_deref().unwrap_or_default(), serde_json::to_string(&opts.answers).unwrap_or_default(), opts.skipped);
    let raw = hidden_llm(prep, model, &opts.lang, system, prompt).await.unwrap_or_default(); let value = extract_json(&raw);
    let global = value.as_ref().and_then(|v| v["global"].as_str()).filter(|s| !s.trim().is_empty()).map(str::to_owned).or_else(|| (!cached.draft_global.trim().is_empty()).then_some(cached.draft_global));
    let project = value.as_ref().and_then(|v| v["project"].as_str()).filter(|s| !s.trim().is_empty()).map(str::to_owned).or(cached.draft_project);
    let summary = value.as_ref().and_then(|v| v["summary"].as_str()).unwrap_or("Initial memory prepared");
    let (snapshot, revision_id, changed_scopes) = mem.apply_job_update(global.as_deref(), project.as_deref(), "bootstrap", summary)?;
    Ok(MemoryJobResult { snapshot, changed_scopes, summary: scrub_text(summary, &prep.api_key), revision_id, no_changes: false })
}

fn harvest(root: &Path, owner: &store::Owner, watermark: Option<i64>, work: Option<&Path>) -> String {
    let mut sessions = store::owner_sessions(root, owner).into_iter().filter(|s| watermark.is_none_or(|w| s.updated_at > w)).collect::<Vec<_>>();
    sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    if sessions.is_empty() { sessions = store::owner_sessions(root, owner).into_iter().collect(); sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at)); }
    let mut out = String::new();
    for session in sessions.into_iter().take(8) {
        out.push_str("\nSession prompt: "); out.push_str(super::protocol::scrub(session.turns.first().map(|t| t.prompt.as_str()).unwrap_or("" )).as_str());
        for turn in session.turns.iter().rev().take(4) { for item in &turn.items { if matches!(item["type"].as_str(), Some("steer_message" | "file_change")) { out.push('\n'); out.push_str(&super::protocol::scrub(&item.to_string())); } } }
    }
    if let Some(work) = work { out.push_str("\nCurrent project digest:\n"); out.push_str(&super::instructions::repo_digest(work).text); }
    out.chars().take(48 * 1024).collect()
}
pub async fn refresh(root: &Path, owner: &store::Owner, prep: &Prepared, model: &str, opts: MemoryRefreshOptions, jobs: &MemoryJobs, runs_active: bool, ch: &Channel<MemoryJobEvent>) -> Result<MemoryJobResult> {
    let _guard = jobs.begin(owner)?; let requested_scope = opts.scope.clone(); let work = memory::project(root, opts.workdir.as_deref())?; let mem = Memory::new(root, owner, work.as_deref(), &prep.api_key); let before = mem.snapshot()?;
    if opts.kind == "dream" && (runs_active || !before.dream_due) { return Ok(MemoryJobResult { snapshot: before, changed_scopes: vec![], summary: if runs_active { "Skipped while coding" } else { "Dream is not due" }.into(), revision_id: None, no_changes: true }); }
    stage(ch, "scanning_sessions"); let meta = mem.load_for_job()?; let sessions = harvest(root, owner, meta.watermark, work.as_deref()); stage(ch, "consolidating");
    let system = format!("You are AutoDream, a hidden memory consolidator. Reply only with strict JSON {{global:string|null,project:string|null,changed_scopes:string[],summary:string,no_changes:boolean}} in {}. Four phases are mandatory: review current memory, extract durable preferences/corrections/conventions, resolve contradictions and convert relative dates to YYYY-MM-DD, prune stale or duplicate entries. Never store secrets.", language(&opts.lang));
    let prompt = format!("Current global:\n{}\nCurrent project:\n{}\nIncremental sessions:\n{}", before.global, before.project, sessions);
    let raw = hidden_llm(prep, model, &opts.lang, system, prompt).await.unwrap_or_default(); let value = extract_json(&raw); stage(ch, "pruning");
    let no_changes = value.as_ref().and_then(|v| v["no_changes"].as_bool()).unwrap_or(value.is_none()); if no_changes { let (snapshot, _, _) = mem.apply_job_update(None, None, &opts.kind, "No durable changes found")?; return Ok(MemoryJobResult { snapshot, changed_scopes: vec![], summary: "No durable changes found".into(), revision_id: None, no_changes: true }); }
    let global = value.as_ref().and_then(|v| v["global"].as_str()); let project = value.as_ref().and_then(|v| v["project"].as_str()); let summary = value.as_ref().and_then(|v| v["summary"].as_str()).unwrap_or("Memory consolidated");
    let (snapshot, revision_id, mut changed_scopes) = mem.apply_job_update(global, project, &opts.kind, summary)?;
    if requested_scope != "all" { changed_scopes.retain(|scope| scope == &requested_scope); }
    Ok(MemoryJobResult { snapshot, changed_scopes, summary: scrub_text(summary, &prep.api_key), revision_id, no_changes: false })
}

#[cfg(test)]
mod tests { use super::*; #[test] fn extracts_fenced_json() { assert_eq!(extract_json("```json\n{\"x\":1}\n```\n").unwrap()["x"], 1); } }
