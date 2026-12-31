use super::{protocol::scrub_with_key, store};
use crate::{error::{Error, Result}, fsx, tools, workbench};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, io::Read, path::{Path, PathBuf}, sync::{Mutex, MutexGuard}, time::{SystemTime, UNIX_EPOCH}};

pub const LIMIT: usize = 16 * 1024;
const HISTORY_LIMIT: usize = 10;
const DAY: i64 = 86_400;

static MEMORY_IO_LOCK: Mutex<()> = Mutex::new(());

fn lock_io() -> Result<MutexGuard<'static, ()>> {
    MEMORY_IO_LOCK.lock().map_err(|_| Error::Other("Memory lock failed".into()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemorySettings {
    #[serde(default = "default_true")]
    pub dream_enabled: bool,
}
fn default_true() -> bool { true }
impl Default for MemorySettings { fn default() -> Self { Self { dream_enabled: true } } }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryDiaryEntry {
    pub id: String,
    pub kind: String,
    pub timestamp: i64,
    pub scopes: Vec<String>,
    pub summary: String,
    #[serde(default)] pub project_name: Option<String>,
    #[serde(default)] pub revision_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct Meta {
    #[serde(default)] pub(crate) settings: MemorySettings,
    #[serde(default)] pub(crate) last_bootstrap_at: Option<i64>,
    #[serde(default)] pub(crate) last_updated_at: Option<i64>,
    #[serde(default)] pub(crate) last_dream_at: Option<i64>,
    #[serde(default)] pub(crate) watermark: Option<i64>,
    #[serde(default)] pub(crate) diary: Vec<MemoryDiaryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Revision {
    revision_id: String,
    timestamp: i64,
    global: String,
    project: String,
    project_hash: Option<String>,
    project_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemorySnapshot {
    pub global: String,
    pub project: String,
    pub project_name: Option<String>,
    pub has_project: bool,
    pub settings: MemorySettings,
    pub last_bootstrap_at: Option<i64>,
    pub last_updated_at: Option<i64>,
    pub last_dream_at: Option<i64>,
    pub pending_sessions: usize,
    pub dream_due: bool,
    pub diary: Vec<MemoryDiaryEntry>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct LocalProfile {
    pub os: String,
    pub arch: String,
    pub shell: String,
    pub tools: Vec<String>,
    pub git: BTreeMap<String, String>,
    pub claude_snippet: String,
    pub codex_snippet: String,
    pub skills: Vec<String>,
    pub recent_projects: Vec<String>,
    pub project_digest: String,
}

fn now() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64 }
fn hash(value: &str) -> String { format!("{:x}", Sha256::digest(value.as_bytes())) }
fn valid_revision(id: &str) -> bool { uuid::Uuid::parse_str(id).is_ok() && !id.contains("..") && !id.contains('/') && !id.contains('\\') }

pub fn project(root: &Path, work: Option<&str>) -> Result<Option<PathBuf>> {
    if store::is_scratch_workdir(root, work) { return Ok(None); }
    let dir = work.filter(|s| !s.is_empty()).map(workbench::directory).transpose()?;
    if dir.as_deref().is_some_and(workbench::sensitive) { return Err(Error::Other("Restricted project".into())); }
    Ok(dir)
}

pub struct Memory<'a> {
    root: &'a Path,
    owner: &'a store::Owner,
    work: Option<&'a Path>,
    key: &'a str,
}
impl<'a> Memory<'a> {
    pub fn new(root: &'a Path, owner: &'a store::Owner, work: Option<&'a Path>, key: &'a str) -> Self {
        Self { root, owner, work: work.filter(|p| !workbench::sensitive(p)), key }
    }
    fn owner_dir(&self) -> PathBuf { self.root.join("memory").join(hash(&self.owner.origin)).join(self.owner.account_id.to_string()) }
    fn checked_path(&self, path: PathBuf, expect_file: bool) -> Result<PathBuf> {
        for part in path.ancestors().take_while(|p| *p != self.root) {
            match part.symlink_metadata() {
                Ok(meta) if workbench::linked(&meta) => return Err(Error::Other("Invalid memory path".into())),
                Ok(meta) if part == path && expect_file && !meta.is_file() => return Err(Error::Other("Invalid memory path".into())),
                Ok(meta) if part == path && !expect_file && !meta.is_dir() => return Err(Error::Other("Invalid memory path".into())),
                Ok(meta) if part != path && !meta.is_dir() => return Err(Error::Other("Invalid memory path".into())),
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(Error::io(part, e)),
                _ => {}
            }
        }
        Ok(path)
    }
    fn meta_path(&self) -> Result<PathBuf> { self.checked_path(self.owner_dir().join("meta.json"), true) }
    fn history_dir(&self) -> Result<PathBuf> { self.checked_path(self.owner_dir().join("history"), false) }
    fn revision_path(&self, revision_id: &str) -> Result<PathBuf> {
        if !valid_revision(revision_id) { return Err(Error::Other("Invalid revision id".into())); }
        self.checked_path(self.owner_dir().join("history").join(format!("{revision_id}.json")), true)
    }
    fn load_meta(&self) -> Result<Meta> {
        let path = self.meta_path()?;
        match fs::read_to_string(&path) {
            Ok(text) if !text.trim().is_empty() => serde_json::from_str(&text).map_err(|e| Error::Config(format!("{}: {e}", path.display()))),
            Ok(_) => Ok(Meta::default()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Meta::default()),
            Err(e) => Err(Error::io(&path, e)),
        }
    }
    fn save_meta(&self, meta: &Meta) -> Result<()> {
        let path = self.meta_path()?;
        let mut bounded = meta.clone();
        if bounded.diary.len() > 50 {
            let drop_count = bounded.diary.len() - 50;
            bounded.diary.drain(..drop_count);
        }
        fsx::write_atomic(&path, &serde_json::to_string_pretty(&bounded).map_err(|e| Error::Other(e.to_string()))?)
    }
    pub(crate) fn load_for_job(&self) -> Result<Meta> { self.load_meta() }
    pub(crate) fn project_hash(&self) -> Option<String> {
        self.work.and_then(|p| workbench::project_root(p).ok()).map(|p| hash(&p.to_string_lossy()))
    }
    fn project_name(&self) -> Option<String> {
        let root = self.work.and_then(|p| workbench::project_root(p).ok())?;
        let name = root.file_name()?.to_string_lossy().into_owned();
        Some(scrub_with_key(&name, self.key))
    }
    fn path(&self, scope: &str) -> Result<PathBuf> {
        let dir = self.owner_dir();
        let path = match scope {
            "global" => dir.join("global.md"),
            "project" => {
                let project = self.work.ok_or_else(|| Error::Other("Choose a project using set_workspace first".into()))?;
                let canonical = workbench::project_root(project)?;
                dir.join("projects").join(format!("{}.md", hash(&canonical.to_string_lossy())))
            }
            _ => return Err(Error::Other("Use scope global or project".into())),
        };
        self.checked_path(path, true)
    }
    fn read(&self, scope: &str) -> Result<String> {
        let path = self.path(scope)?;
        let mut value = String::new();
        match fs::File::open(&path) {
            Ok(file) => { file.take((LIMIT + 1) as u64).read_to_string(&mut value).map_err(|e| Error::io(&path, e))?; },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if let Some(work) = self.work.filter(|_| scope == "project") {
                    if let Ok(file) = workbench::read_limited(work, ".cloudborne/memory.md", LIMIT) { value = file.content; }
                }
            }
            Err(e) => return Err(Error::io(&path, e)),
        }
        let mut clean = scrub_with_key(&value, self.key);
        clean.truncate(clean.floor_char_boundary(LIMIT));
        Ok(clean)
    }
    fn pending(&self, watermark: Option<i64>) -> (usize, usize) {
        let mut sessions = 0;
        let mut turns = 0;
        for session in store::owner_sessions(self.root, self.owner) {
            if watermark.is_none_or(|stamp| session.updated_at > stamp) && !session.turns.is_empty() {
                sessions += 1;
                turns += session.turns.len();
            }
        }
        (sessions, turns)
    }
    pub fn snapshot(&self) -> Result<MemorySnapshot> {
        let meta = self.load_meta()?;
        let (pending_sessions, turns) = self.pending(meta.watermark);
        let dream_due = meta.settings.dream_enabled
            && now().saturating_sub(meta.last_dream_at.unwrap_or(0)) >= DAY
            && (pending_sessions >= 2 || turns >= 4);
        Ok(MemorySnapshot {
            global: self.read("global")?,
            project: if self.work.is_some() { self.read("project")? } else { String::new() },
            project_name: self.project_name(),
            has_project: self.work.is_some(),
            settings: meta.settings,
            last_bootstrap_at: meta.last_bootstrap_at,
            last_updated_at: meta.last_updated_at,
            last_dream_at: meta.last_dream_at,
            pending_sessions,
            dream_due,
            diary: meta.diary.into_iter().rev().take(20).collect(),
        })
    }
    fn prune_history(&self) {
        let Ok(dir) = self.history_dir() else { return };
        let mut entries = fs::read_dir(dir).ok().into_iter().flat_map(|rd| rd.flatten())
            .filter(|entry| {
                entry.path().extension().is_some_and(|ext| ext == "json")
                    && entry.path().symlink_metadata().is_ok_and(|m| !workbench::linked(&m) && m.is_file())
            })
            .collect::<Vec<_>>();
        entries.sort_by_key(|entry| entry.metadata().and_then(|m| m.modified()).ok());
        while entries.len() > HISTORY_LIMIT {
            if let Some(entry) = entries.first() { let _ = fs::remove_file(entry.path()); }
            entries.remove(0);
        }
    }
    fn save_revision(&self) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let revision = Revision {
            revision_id: id.clone(), timestamp: now(), global: self.read("global")?,
            project: if self.work.is_some() { self.read("project")? } else { String::new() },
            project_hash: self.project_hash(), project_name: self.project_name(),
        };
        let path = self.revision_path(&id)?;
        fsx::write_atomic(&path, &serde_json::to_string(&revision).map_err(|e| Error::Other(e.to_string()))?)?;
        self.prune_history();
        Ok(id)
    }
    pub fn save(&self, scope: &str, content: &str) -> Result<MemorySnapshot> {
        let _io = lock_io()?;
        let clean = scrub_with_key(content, self.key);
        if content.len() > LIMIT || clean.len() > LIMIT { return Err(Error::Other("Memory exceeds 16 KiB".into())); }
        let old = self.read(scope)?;
        let revision_id = if !old.is_empty() && old != clean { Some(self.save_revision()?) } else { None };
        fsx::write_atomic(&self.path(scope)?, &clean)?;
        let mut meta = self.load_meta()?;
        meta.last_updated_at = Some(now());
        if let Some(revision_id) = revision_id {
            meta.diary.push(MemoryDiaryEntry { id: uuid::Uuid::new_v4().to_string(), kind: "manual_edit".into(), timestamp: now(), scopes: vec![scope.into()], summary: "Memory edited manually".into(), project_name: self.project_name(), revision_id: Some(revision_id) });
        }
        self.save_meta(&meta)?;
        self.snapshot()
    }
    pub fn apply_job_update(&self, global: Option<&str>, project: Option<&str>, kind: &str, summary: &str) -> Result<(MemorySnapshot, Option<String>, Vec<String>)> {
        let _io = lock_io()?;
        let next_global = global.map(|v| scrub_with_key(v, self.key));
        let next_project = project.map(|v| scrub_with_key(v, self.key));
        for value in [next_global.as_deref(), next_project.as_deref()].into_iter().flatten() {
            if value.len() > LIMIT { return Err(Error::Other("Memory exceeds 16 KiB".into())); }
        }
        let old_global = self.read("global")?;
        let old_project = if self.work.is_some() { self.read("project")? } else { String::new() };
        let global_changed = next_global.as_ref().is_some_and(|v| *v != old_global);
        let project_changed = next_project.as_ref().is_some_and(|v| *v != old_project) && self.work.is_some();
        if !global_changed && !project_changed {
            let mut meta = self.load_meta()?;
            let t = now(); meta.watermark = Some(t); if kind == "dream" { meta.last_dream_at = Some(t); } meta.last_updated_at = Some(t); self.save_meta(&meta)?;
            return Ok((self.snapshot()?, None, vec![]));
        }
        let revision_id = if (!old_global.is_empty() && global_changed) || (!old_project.is_empty() && project_changed) { Some(self.save_revision()?) } else { None };
        let mut scopes = Vec::new();
        if global_changed { fsx::write_atomic(&self.path("global")?, next_global.as_deref().unwrap_or_default())?; scopes.push("global".into()); }
        if project_changed { fsx::write_atomic(&self.path("project")?, next_project.as_deref().unwrap_or_default())?; scopes.push("project".into()); }
        let t = now(); let mut meta = self.load_meta()?;
            meta.watermark = Some(t);
            meta.last_updated_at = Some(t);
            if kind == "bootstrap" { meta.last_bootstrap_at = Some(t); }
            if kind == "dream" { meta.last_dream_at = Some(t); }
        meta.diary.push(MemoryDiaryEntry { id: uuid::Uuid::new_v4().to_string(), kind: kind.into(), timestamp: t, scopes: scopes.clone(), summary: scrub_with_key(summary, self.key), project_name: self.project_name(), revision_id: revision_id.clone() });
        self.save_meta(&meta)?;
        Ok((self.snapshot()?, revision_id, scopes))
    }
    pub fn set_settings(&self, settings: MemorySettings) -> Result<MemorySnapshot> {
        let _io = lock_io()?;
        let mut meta = self.load_meta()?;
        meta.settings = settings;
        self.save_meta(&meta)?;
        self.snapshot()
    }
    pub fn rollback(&self, revision_id: &str) -> Result<MemorySnapshot> {
        let _io = lock_io()?;
        let path = self.revision_path(revision_id)?;
        let revision: Revision = serde_json::from_str(&fs::read_to_string(&path).map_err(|e| Error::io(&path, e))?).map_err(|e| Error::Config(e.to_string()))?;
        let current_global = self.read("global")?;
        let current_project_hash = self.project_hash();
        let can_restore_project = self.work.is_some()
            && revision.project_hash.is_some()
            && revision.project_hash == current_project_hash;
        if revision.global == current_global
            && revision.project_hash.is_some()
            && revision.project_hash != current_project_hash
        {
            return Err(Error::Other("Revision belongs to another project".into()));
        }
        let backup = if !current_global.is_empty() || (can_restore_project && !self.read("project")?.is_empty()) {
            Some(self.save_revision()?)
        } else {
            None
        };
        let mut restored_scopes = Vec::new();
        let global_path = self.path("global")?;
        if revision.global.is_empty() {
            let _ = fs::remove_file(global_path);
        } else {
            fsx::write_atomic(&global_path, &revision.global)?;
        }
        restored_scopes.push("global".into());
        if can_restore_project {
            let project_path = self.path("project")?;
            if revision.project.is_empty() {
                let _ = fs::remove_file(project_path);
            } else {
                fsx::write_atomic(&project_path, &revision.project)?;
            }
            restored_scopes.push("project".into());
        }
        let mut meta = self.load_meta()?;
        let t = now();
        meta.last_updated_at = Some(t);
        meta.diary.push(MemoryDiaryEntry {
            id: uuid::Uuid::new_v4().to_string(),
            kind: "rollback".into(),
            timestamp: t,
            scopes: restored_scopes,
            summary: "Memory restored from a saved revision".into(),
            project_name: self.project_name(),
            revision_id: backup,
        });
        self.save_meta(&meta)?;
        self.snapshot()
    }
}

pub fn collect_local_profile(home: &Path, work: Option<&Path>, root: &Path, owner: &store::Owner) -> LocalProfile {
    let mut profile = LocalProfile { os: std::env::consts::OS.into(), arch: std::env::consts::ARCH.into(), shell: std::env::var("SHELL").unwrap_or_default(), ..Default::default() };
    for id in tools::ToolId::ALL {
        let installed = tools::detect::locate(id, home).map(|p| p.display().to_string()).unwrap_or_else(|| "not found".into());
        let connected = tools::is_connected(id, home).unwrap_or(false);
        profile.tools.push(format!("{}: {installed}; {}", id.display_name(), if connected { "connected" } else { "not connected" }));
    }
    if let Ok(output) = std::process::Command::new("git").args(["config", "--get-regexp", r"^(user\.name|init\.defaultBranch|core\.editor)$"]).current_dir(work.unwrap_or(home)).output() {
        for line in String::from_utf8_lossy(&output.stdout).lines() { if let Some((key, value)) = line.split_once(' ') { profile.git.insert(key.into(), scrub_with_key(value, "")); } }
    }
    for (relative, target) in [(".claude/CLAUDE.md", true), (".codex/AGENTS.md", false)] {
        if let Ok(file) = workbench::read_limited(home, relative, 2048) {
            let clean = scrub_with_key(&file.content, "");
            if target { profile.claude_snippet = clean; } else { profile.codex_snippet = clean; }
        }
    }
    profile.skills = super::skills::list(work).into_iter().map(|skill| skill.id).take(100).collect();
    profile.recent_projects = store::owner_sessions(root, owner).into_iter().filter_map(|s| s.workdir.and_then(|w| Path::new(&w).file_name().map(|n| n.to_string_lossy().into_owned()))).take(20).collect();
    if let Some(work) = work { profile.project_digest = super::instructions::repo_digest(work).text.chars().take(4096).collect(); }
    profile
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn default_dream_is_enabled() { assert!(MemorySettings::default().dream_enabled); }
    #[test] fn revision_ids_reject_traversal() { assert!(!valid_revision("../../x")); assert!(valid_revision(&uuid::Uuid::new_v4().to_string())); }
    #[test]
    fn isolated_by_station_user_and_canonical_project() {
        let tmp = tempfile::tempdir().unwrap(); let root = workbench::directory(&tmp.path().to_string_lossy()).unwrap();
        let a = root.join("one"); let b = root.join("two"); fs::create_dir_all(a.join(".cloudborne")).unwrap(); fs::create_dir(&b).unwrap();
        fs::write(a.join(".cloudborne/memory.md"), "shared notes").unwrap();
        let owner = store::Owner { origin: "a".into(), account_id: 3 }; let mem = Memory::new(&root, &owner, Some(&a), "specific");
        assert_eq!(mem.snapshot().unwrap().project, "shared notes"); let saved = mem.save("global", "猫sk-example cb_dt_example specific task-list").unwrap();
        assert_eq!(saved.global, "猫[redacted] [redacted] [redacted] task-list"); mem.save("project", "private").unwrap();
        assert_eq!(Memory::new(&root, &owner, Some(&a.join(".")), "").snapshot().unwrap().project, "private");
        assert!(Memory::new(&root, &store::Owner { origin: "b".into(), account_id: 3 }, Some(&a), "").snapshot().unwrap().global.is_empty());
        assert!(mem.save("global", &"界".repeat(6000)).is_err()); assert!(mem.save("system", "").is_err());
    }
    #[test]
    fn save_does_not_advance_watermark() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let owner = store::Owner { origin: "o".into(), account_id: 1 };
        let m = Memory::new(root, &owner, None, "");
        m.save("global", "a").unwrap();
        let meta = m.load_meta().unwrap();
        assert!(meta.watermark.is_none());
    }

    #[test]
    fn rollback_restores_global_safely_and_protects_other_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let root = workbench::directory(&tmp.path().to_string_lossy()).unwrap();
        let a = root.join("alpha");
        let b = root.join("beta");
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        let owner = store::Owner { origin: "https://relay.example".into(), account_id: 7 };
        let mem_a = Memory::new(&root, &owner, Some(&a), "");
        let mem_b = Memory::new(&root, &owner, Some(&b), "");

        mem_a.save("global", "global-v1").unwrap();
        mem_a.save("project", "alpha-v1").unwrap();
        mem_b.save("project", "beta-v1").unwrap();
        let (after_job, rev_id, scopes) = mem_a
            .apply_job_update(Some("global-v2"), Some("alpha-v2"), "manual", "updated both")
            .unwrap();
        assert_eq!(scopes, vec!["global", "project"]);
        assert_eq!(after_job.global, "global-v2");
        assert_eq!(after_job.project, "alpha-v2");
        let rev_id = rev_id.expect("pre-write revision should exist");

        // Rolling back from project B restores global without touching project B's notes.
        let rolled_from_b = mem_b.rollback(&rev_id).unwrap();
        assert_eq!(rolled_from_b.global, "global-v1");
        assert_eq!(rolled_from_b.project, "beta-v1");

        // Rolling back from project A restores both global and project A.
        mem_a.save("global", "global-v3").unwrap();
        let rolled_from_a = mem_a.rollback(&rev_id).unwrap();
        assert_eq!(rolled_from_a.global, "global-v1");
        assert_eq!(rolled_from_a.project, "alpha-v1");

        // Path traversal revision ids are rejected.
        assert!(mem_a.rollback("../meta").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rollback_and_local_profile_reject_symlinks_and_sensitive_files() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = workbench::directory(&tmp.path().to_string_lossy()).unwrap();
        let home = root.join("home");
        fs::create_dir_all(home.join(".claude")).unwrap();
        fs::create_dir_all(home.join(".ssh")).unwrap();
        fs::write(home.join(".ssh/id_ed25519"), "PRIVATE_KEY_SECRET").unwrap();
        fs::write(home.join("outside.txt"), "OUTSIDE_SECRET").unwrap();
        symlink(home.join("outside.txt"), home.join(".claude/CLAUDE.md")).unwrap();

        let owner = store::Owner { origin: "https://relay.example".into(), account_id: 9 };
        let profile = collect_local_profile(&home, None, &root, &owner);
        assert!(profile.claude_snippet.is_empty());
        let json = serde_json::to_string(&profile).unwrap();
        assert!(!json.contains("PRIVATE_KEY_SECRET") && !json.contains("OUTSIDE_SECRET"));

        // Symlinked history file must be refused by rollback.
        let mem = Memory::new(&root, &owner, None, "");
        let fake_id = uuid::Uuid::new_v4().to_string();
        let hist_dir = mem.owner_dir().join("history");
        fs::create_dir_all(&hist_dir).unwrap();
        symlink(home.join("outside.txt"), hist_dir.join(format!("{fake_id}.json"))).unwrap();
        assert!(mem.rollback(&fake_id).is_err());

        // Symlinked owner_dir must be refused for meta.json and settings writes (H1).
        let evil_owner = store::Owner { origin: "https://relay.example".into(), account_id: 99 };
        let evil_mem = Memory::new(&root, &evil_owner, None, "");
        let outside_dir = root.join("outside_dir");
        fs::create_dir_all(&outside_dir).unwrap();
        fs::create_dir_all(evil_mem.owner_dir().parent().unwrap()).unwrap();
        symlink(&outside_dir, evil_mem.owner_dir()).unwrap();
        assert!(evil_mem.set_settings(MemorySettings { dream_enabled: false }).is_err());
        assert!(evil_mem.save("global", "escaped").is_err());
        assert!(!outside_dir.join("meta.json").exists());
        assert!(!outside_dir.join("global.md").exists());
    }

    #[test]
    fn pending_sessions_and_dream_due_respect_thresholds_and_watermark() {
        let tmp = tempfile::tempdir().unwrap();
        let root = workbench::directory(&tmp.path().to_string_lossy()).unwrap();
        let owner = store::Owner { origin: "https://relay.example".into(), account_id: 5 };
        let make_turn = |prompt: &str| store::Turn {
            prompt: prompt.into(), images: vec![], attachments: vec![], model: None,
            workspace_changed: Some(false), items: vec![], status: "done".into(), failure: None, usage: None,
        };
        let s1 = uuid::Uuid::new_v4().to_string();
        store::begin_turn(&root, &s1, "one".into(), &owner, make_turn("prefer concise chinese")).unwrap();
        let mem = Memory::new(&root, &owner, None, "");
        let snap1 = mem.snapshot().unwrap();
        assert_eq!(snap1.pending_sessions, 1);
        assert!(!snap1.dream_due);

        let s2 = uuid::Uuid::new_v4().to_string();
        store::begin_turn(&root, &s2, "two".into(), &owner, make_turn("use vitest")).unwrap();
        let snap2 = mem.snapshot().unwrap();
        assert_eq!(snap2.pending_sessions, 2);
        assert!(snap2.dream_due);

        // Disabling dream_enabled turns dream_due off immediately.
        let disabled = mem.set_settings(MemorySettings { dream_enabled: false }).unwrap();
        assert!(!disabled.dream_due);
        let enabled = mem.set_settings(MemorySettings { dream_enabled: true }).unwrap();
        assert!(enabled.dream_due);

        // Running a dream job updates last_dream_at and watermark so dream_due becomes false.
        let (after_dream, _, _) = mem.apply_job_update(Some("# Prefs\n- concise"), None, "dream", "consolidated").unwrap();
        assert!(!after_dream.dream_due);
        assert_eq!(after_dream.pending_sessions, 0);
        assert!(after_dream.last_dream_at.is_some());
    }
}
