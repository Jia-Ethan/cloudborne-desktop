//! Task history: one JSON file per session under the app's data directory.
//! The UI's view of a session (prompts, items, outcome) lives here; Codex keeps
//! its own transcript in its home so a follow-up can resume the thread.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{Error, Result};
use crate::fsx;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Failure {
    pub kind: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Turn {
    pub prompt: String,
    /// Data URLs of the attached screenshots.
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<super::TextAttachment>,
    /// The selected model for this turn, independent of later session changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    // Older transcripts only recorded the workspace approval question.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_changed: Option<bool>,
    /// Codex items as `codex exec --json` reported them, latest version of each.
    #[serde(default)]
    pub items: Vec<Value>,
    /// running | done | stopped | failed
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<Failure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TurnUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct TurnUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_creation_tokens: u64,
    #[serde(default)]
    pub reasoning_tokens: u64,
    #[serde(default)]
    pub context_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_key_id: Option<String>,
    /// Codex's thread id, once the first turn has started one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub turns: Vec<Turn>,
    /// Sidebar marks: pinned tasks sit on top, archived ones are folded away.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub archived: bool,
    #[serde(default)]
    pub workdir: Option<String>,
    #[serde(default)]
    pub base_workdir: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub workdir_is_scratch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compacted_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compacted_through_turn: Option<usize>,
}

impl Session {
    pub fn saved_harness(&self) -> Option<&str> {
        self.harness.as_deref().or_else(|| self.thread_id.as_ref().map(|_| "codex"))
    }
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct Owner {
    pub account_id: i64,
    pub origin: String,
}

impl Owner {
    fn owns(&self, session: &Session) -> bool {
        session.account_id == Some(self.account_id)
            && session.origin.as_deref() == Some(self.origin.as_str())
    }

    fn can_read(&self, session: &Session) -> bool {
        self.owns(session) || (session.account_id.is_none() && session.origin.is_none())
    }
}

fn task_not_found() -> Error {
    Error::Other(crate::lang::tr("找不到这个任务", "Task not found").into())
}

static WRITES: Mutex<()> = Mutex::new(());

fn lock_writes() -> Result<MutexGuard<'static, ()>> {
    WRITES.lock().map_err(|_| Error::Other("Task history lock failed".into()))
}

#[derive(Debug, Serialize)]
pub struct Summary {
    pub id: String,
    pub title: String,
    pub updated_at: i64,
    pub pinned: bool,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_key_id: Option<String>,
    #[serde(default)]
    pub workdir: Option<String>,
    #[serde(default)]
    pub base_workdir: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub workdir_is_scratch: bool,
}

impl Summary {
    fn of(root: &Path, s: &Session) -> Self {
        Summary { workdir: s.workdir.clone(), base_workdir: s.base_workdir.clone(), worktree_branch: s.worktree_branch.clone(), harness: s.harness.clone(), model: s.model.clone(), credential_kind: s.credential_kind.clone(), credential_key_id: s.credential_key_id.clone(), workdir_is_scratch: is_scratch_workdir(root, s.workdir.as_deref()), id: s.id.clone(), title: s.title.clone(), updated_at: s.updated_at, pinned: s.pinned, archived: s.archived }
    }
}

pub fn summary(root: &Path, session: &Session) -> Summary {
    Summary::of(root, session)
}

/// Returns true only for the generated per-session project directory. Paths
/// are canonicalized before comparison so aliases cannot make a real project
/// look like scratch space.
pub fn is_scratch_workdir(root: &Path, workdir: Option<&str>) -> bool {
    let Some(workdir) = workdir else { return false };
    let Ok(actual) = std::fs::canonicalize(workdir) else { return false };
    let projects = root.join("projects");
    let Ok(projects) = std::fs::canonicalize(&projects) else { return false };
    let Some(name) = actual.file_name().and_then(|n| n.to_str()) else { return false };
    uuid::Uuid::parse_str(name).is_ok() && actual.parent() == Some(projects.as_path())
}

pub fn refresh_scratch(root: &Path, session: &mut Session) {
    session.workdir_is_scratch = is_scratch_workdir(root, session.workdir.as_deref());
}

/// A change from the sidebar; `None` leaves that field alone.
#[derive(Debug, Default, Deserialize)]
pub struct Patch {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
}

const TITLE_MAX: usize = 80;

fn dir(root: &Path) -> PathBuf {
    root.join("sessions")
}

/// Session ids come from the UI; only accept the UUIDs it generates.
fn path(root: &Path, id: &str) -> Result<PathBuf> {
    uuid::Uuid::parse_str(id).map_err(|_| Error::Other(format!("bad session id: {id}")))?;
    Ok(dir(root).join(format!("{id}.json")))
}

fn load(root: &Path, id: &str) -> Result<Option<Session>> {
    let p = path(root, id)?;
    let text = fsx::read_or_empty(&p)?;
    if text.trim().is_empty() {
        return Ok(None);
    }
    let mut session: Session = serde_json::from_str(&text)
        .map_err(|e| Error::Config(format!("{}: {e}", p.display())))?;
    if session.id != id {
        return Err(Error::Config("Session id does not match filename".into()));
    }
    if session.harness.is_none() && session.thread_id.is_some() {
        session.harness = Some("codex".into());
    }
    refresh_scratch(root, &mut session);
    Ok(Some(session))
}

pub fn for_turn(root:&Path,id:&str,owner:&Owner)->Result<Option<Session>>{
    match load(root,id)?{
        Some(s) if !owner.owns(&s)=>Err(task_not_found()),
        other=>Ok(other),
    }
}

pub fn load_visible(root: &Path, id: &str, owner: &Owner) -> Result<Session> {
    let mut session = load(root, id)?.filter(|s| owner.can_read(s)).ok_or_else(task_not_found)?;
    if !owner.owns(&session) {
        session.thread_id = None;
    }
    Ok(session)
}

pub(super) fn save(root: &Path, s: &Session) -> Result<()> {
    let text = serde_json::to_string(s).map_err(|e| Error::Other(e.to_string()))?;
    fsx::write_atomic(&path(root, &s.id)?, &text)
}

pub fn begin_turn(root: &Path, id: &str, title: String, owner: &Owner, turn: Turn) -> Result<Session> {
    let _guard = lock_writes()?;
    let now = chrono::Utc::now().timestamp();
    let mut session = match load(root, id)? {
        Some(session) if owner.owns(&session) => session,
        Some(_) => return Err(task_not_found()),
        None => Session {
            id: id.to_owned(),
            title,
            updated_at: now,
            account_id: Some(owner.account_id),
            origin: Some(owner.origin.clone()),
            credential_kind: None,
            credential_key_id: None,
            thread_id: None,
            turns: vec![],
            pinned: false,
            archived: false,
            workdir: None, base_workdir: None, worktree_branch: None, harness: None, model: None,
            workdir_is_scratch: false,
            compacted_summary: None,
            compacted_through_turn: None,
        },
    };
    settle_interrupted(&mut session);
    session.updated_at = now;
    session.turns.push(turn);
    save(root, &session)?;
    Ok(session)
}

/// Saves unless the session was deleted meanwhile (a running task whose
/// session is deleted must not bring the file back). The title, pin and
/// archive marks belong to the sidebar, so a rename during a run outlives
/// the run's own saves. Returns false if no matching session was written.
pub fn save_if_present(root: &Path, s: &Session) -> Result<bool> {
    let _guard = lock_writes()?;
    match load(root, &s.id)? {
        Some(disk) if disk.account_id == s.account_id && disk.origin == s.origin => {
            let mut s = s.clone();
            s.title = disk.title;
            s.pinned = disk.pinned;
            s.archived = disk.archived;
            save(root, &s)?;
            Ok(true)
        }
        _ => Ok(false),
    }
}

/// Applies a sidebar change. `updated_at` stays, so a rename or pin does not
/// move the task in the list.
pub fn update(root: &Path, id: &str, owner: &Owner, patch: Patch) -> Result<Summary> {
    let _guard = lock_writes()?;
    let mut s = load(root, id)?.filter(|s| owner.owns(s)).ok_or_else(task_not_found)?;
    if let Some(t) = patch.title {
        let t = t.trim();
        if !t.is_empty() {
            s.title = t.chars().take(TITLE_MAX).collect();
        }
    }
    if let Some(p) = patch.pinned {
        s.pinned = p;
    }
    if let Some(a) = patch.archived {
        s.archived = a;
    }
    save(root, &s)?;
    Ok(Summary::of(root, &s))
}

pub(super) fn ensure_switchable(session: &Session) -> Result<()> {
    if session.worktree_branch.is_some() {
        return Err(Error::Other("Cannot switch workspace in a managed worktree session".into()));
    }
    Ok(())
}

pub(super) fn apply_workdir(root: &Path, session: &mut Session, workdir: String) {
    if session.workdir.as_ref() != Some(&workdir) {
        if let Some(turn) = session.turns.last_mut() {
            turn.workspace_changed = Some(true);
        }
    }
    session.workdir = Some(workdir);
    session.thread_id = None;
    session.base_workdir = None;
    refresh_scratch(root, session);
}

pub fn set_workdir(root: &Path, id: &str, owner: &Owner, workdir: String) -> Result<Summary> {
    let _guard = lock_writes()?;
    let mut s = load(root, id)?.filter(|s| owner.owns(s)).ok_or_else(task_not_found)?;
    ensure_switchable(&s)?;
    apply_workdir(root, &mut s, workdir);
    save(root, &s)?;
    Ok(Summary::of(root, &s))
}

pub fn truncate_turns(root: &Path, id: &str, owner: &Owner, keep_turns: usize) -> Result<Session> {
    let _guard = lock_writes()?;
    let mut s = load(root, id)?.filter(|s| owner.owns(s)).ok_or_else(task_not_found)?;
    if keep_turns > s.turns.len() {
        return Err(Error::Other("Invalid turn count".into()));
    }
    s.turns.truncate(keep_turns);
    if s.compacted_through_turn.is_some_and(|through| keep_turns < through) {
        s.compacted_summary = None;
        s.compacted_through_turn = None;
    }
    s.thread_id = None;
    s.updated_at = chrono::Utc::now().timestamp();
    save(root, &s)?;
    Ok(s)
}

pub fn fork_session(root: &Path, id: &str, owner: &Owner, through_turn: usize, title: Option<String>) -> Result<Session> {
    let _guard = lock_writes()?;
    let source = load(root, id)?.filter(|s| owner.owns(s)).ok_or_else(task_not_found)?;
    if through_turn >= source.turns.len() {
        return Err(Error::Other("Invalid turn index".into()));
    }
    let mut fork = source.clone();
    fork.id = uuid::Uuid::new_v4().to_string();
    fork.title = title.filter(|t| !t.trim().is_empty()).unwrap_or_else(|| format!("{} (fork)", source.title));
    fork.title = fork.title.chars().take(TITLE_MAX).collect();
    fork.turns.truncate(through_turn + 1);
    if fork.compacted_through_turn.is_some_and(|through| through_turn + 1 < through) {
        fork.compacted_summary = None;
        fork.compacted_through_turn = None;
    }
    fork.thread_id = None;
    fork.pinned = false;
    fork.archived = false;
    settle_interrupted(&mut fork);
    fork.updated_at = chrono::Utc::now().timestamp();
    let managed = source.worktree_branch.is_some();
    if managed {
        fork.workdir = source.base_workdir.clone();
        fork.base_workdir = None;
        fork.worktree_branch = None;
        if let Some(turn) = fork.turns.last_mut() { turn.workspace_changed = Some(true); }
    } else if is_scratch_workdir(root, source.workdir.as_deref()) {
        fork.workdir = None;
        fork.workdir_is_scratch = false;
    }
    save(root, &fork)?;
    Ok(fork)
}

pub fn detach_worktree(root: &Path, id: &str, owner: &Owner, next_workdir: String) -> Result<Summary> {
    let _guard = lock_writes()?;
    let mut s = load(root, id)?.filter(|s| owner.owns(s)).ok_or_else(task_not_found)?;
    s.workdir = Some(next_workdir);
    s.base_workdir = None;
    s.worktree_branch = None;
    s.thread_id = None;
    s.workdir_is_scratch = false;
    if let Some(turn) = s.turns.last_mut() { turn.workspace_changed = Some(true); }
    save(root, &s)?;
    Ok(Summary::of(root, &s))
}

pub fn delete(root: &Path, id: &str, owner: &Owner) -> Result<Option<Session>> {
    let _guard = lock_writes()?;
    let Some(session) = load(root, id)? else { return Ok(None) };
    if !owner.owns(&session) {
        return Err(task_not_found());
    }
    let p = path(root, id)?;
    match fs::remove_file(&p) {
        Ok(()) => Ok(Some(session)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::io(&p, e)),
    }
}

/// Every readable session; unreadable files are skipped rather than failing.
fn read_all(root: &Path) -> Vec<Session> {
    let Ok(rd) = fs::read_dir(dir(root)) else { return vec![] };
    rd.flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| load(root, e.path().file_stem()?.to_str()?).ok().flatten())
        .collect()
}

/// Newest first.
pub fn owner_sessions(root: &Path, owner: &Owner) -> Vec<Session> {
    read_all(root).into_iter().filter(|s| owner.owns(s)).collect()
}

pub fn list(root: &Path, owner: &Owner) -> Vec<Summary> {
    let mut out: Vec<Summary> = read_all(root).iter().filter(|s| owner.can_read(s)).map(|s| Summary::of(root, s)).collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    out
}

#[derive(Debug, Serialize)]
pub struct Hit {
    #[serde(flatten)]
    pub task: Summary,
    /// The words around the first match in the conversation, when the title does not match.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
}

/// Tasks whose title, prompts or replies contain `query` (ignoring case):
/// title matches first, then newest first. Archived tasks are included.
pub fn search(root: &Path, owner: &Owner, query: &str, limit: usize) -> Vec<Hit> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return vec![];
    }
    let mut hits: Vec<(bool, Hit)> = read_all(root)
        .into_iter()
        .filter(|s| owner.can_read(s))
        .filter_map(|s| {
            if s.title.to_lowercase().contains(&q) {
                return Some((true, Hit { task: Summary::of(root, &s), snippet: None }));
            }
            let snippet = s.turns.iter().find_map(|t| {
                snippet(&t.prompt, &q).or_else(|| {
                    t.items
                        .iter()
                        .filter(|i| i.get("type").and_then(Value::as_str) == Some("agent_message"))
                        .find_map(|i| snippet(i.get("text").and_then(Value::as_str)?, &q))
                })
            })?;
            Some((false, Hit { task: Summary::of(root, &s), snippet: Some(snippet) }))
        })
        .collect();
    hits.sort_by_key(|(title, h)| (std::cmp::Reverse(*title), std::cmp::Reverse(h.task.updated_at)));
    hits.into_iter().take(limit).map(|(_, h)| h).collect()
}

/// One line of `text` around the first match of the lowercase `q`.
fn snippet(text: &str, q: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let at = lower.find(q)?;
    let chars: Vec<char> = text.chars().collect();
    // Lowercasing can change the length of a few characters; then start from the top.
    let start = if lower.chars().count() == chars.len() { lower[..at].chars().count() } else { 0 };
    let from = start.saturating_sub(20);
    let to = (start + q.chars().count() + 60).min(chars.len());
    let mut out = chars[from..to].iter().collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    if from > 0 {
        out.insert(0, '…');
    }
    if to < chars.len() {
        out.push('…');
    }
    Some(out)
}

/// A turn left `running` means the app quit mid-task.
pub fn settle_interrupted(s: &mut Session) {
    for t in &mut s.turns {
        if t.status == "running" {
            t.status = "stopped".into();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner() -> Owner {
        Owner { account_id: 3, origin: "https://relay.example".into() }
    }

    fn session(id: &str, at: i64) -> Session {
        let owner = owner();
        Session { id: id.into(), title: "t".into(), updated_at: at, account_id: Some(owner.account_id), origin: Some(owner.origin), credential_kind: None, credential_key_id: None, thread_id: None, turns: vec![], pinned: false, archived: false, workdir: None, base_workdir: None, worktree_branch: None, harness: None, model: None, workdir_is_scratch: false, compacted_summary: None, compacted_through_turn: None }
    }

    #[test]
    fn sidebar_marks_survive_a_running_turns_saves() {
        let root = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let running = session(&id, 5);
        save(root.path(), &running).unwrap();
        let sum = update(root.path(), &id, &owner(), Patch { title: Some("  Fix Codex  ".into()), pinned: Some(true), archived: None }).unwrap();
        assert_eq!((sum.title.as_str(), sum.pinned, sum.archived, sum.updated_at), ("Fix Codex", true, false, 5));
        // The turn still holds its stale copy and saves it when it ends.
        save_if_present(root.path(), &running).unwrap();
        let back = load(root.path(), &id).unwrap().unwrap();
        assert_eq!((back.title.as_str(), back.pinned), ("Fix Codex", true));
        update(root.path(), &id, &owner(), Patch { archived: Some(true), title: Some("   ".into()), ..Default::default() }).unwrap();
        let listed = &list(root.path(), &owner())[0];
        assert_eq!((listed.title.as_str(), listed.archived), ("Fix Codex", true));
    }

    #[test]
    fn searches_titles_then_conversations() {
        let root = tempfile::tempdir().unwrap();
        let mut a = session(&uuid::Uuid::new_v4().to_string(), 1);
        a.title = "Fix Codex config".into();
        let mut b = session(&uuid::Uuid::new_v4().to_string(), 2);
        b.title = "Claude Code".into();
        b.turns.push(Turn {
            prompt: "it fails".into(),
            model: None,
            workspace_changed: Some(false),
            images: vec![], attachments: vec![],
            items: vec![serde_json::json!({"type": "agent_message", "text": format!("{} The CODEX provider block was missing.", "x ".repeat(40))})],
            status: "done".into(),
            failure: None,
            usage: None,
        });
        let c = session(&uuid::Uuid::new_v4().to_string(), 3);
        for s in [&a, &b, &c] {
            save(root.path(), s).unwrap();
        }
        let hits = search(root.path(), &owner(), "  codex ", 10);
        assert_eq!(hits.iter().map(|h| h.task.id.as_str()).collect::<Vec<_>>(), vec![a.id.as_str(), b.id.as_str()]);
        assert!(hits[0].snippet.is_none());
        let snip = hits[1].snippet.as_deref().unwrap();
        assert!(snip.starts_with('…') && snip.contains("CODEX provider"), "{snip}");
        assert!(search(root.path(), &owner(), "   ", 10).is_empty());
    }

    #[test]
    fn old_files_without_marks_still_load() {
        let root = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        std::fs::create_dir_all(dir(root.path())).unwrap();
        std::fs::write(path(root.path(), &id).unwrap(), format!(r#"{{"id":"{id}","title":"t","updated_at":1,"turns":[]}}"#)).unwrap();
        let s = &list(root.path(), &owner())[0];
        assert!(!s.pinned && !s.archived);
    }

    #[test]
    fn session_reads_mutations_and_thread_resume_require_the_same_owner() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let owner = owner();
        let id = uuid::Uuid::new_v4().to_string();
        let turn = || Turn { prompt: "private task".into(), images: vec![], attachments: vec![], model: None, workspace_changed: Some(false), items: vec![], status: "running".into(), failure: None, usage: None };
        let mut started = begin_turn(root, &id, "private task".into(), &owner, turn()).unwrap();
        assert_eq!(started.account_id, Some(owner.account_id));
        assert_eq!(started.origin.as_deref(), Some(owner.origin.as_str()));
        started.thread_id = Some("private-thread".into());
        save_if_present(root, &started).unwrap();

        for other in [
            Owner { account_id: 4, ..owner.clone() },
            Owner { origin: "https://other.example".into(), ..owner.clone() },
        ] {
            assert!(list(root, &other).is_empty());
            assert!(search(root, &other, "private", 10).is_empty());
            assert!(load_visible(root, &id, &other).is_err());
            assert!(update(root, &id, &other, Patch::default()).is_err());
            assert!(delete(root, &id, &other).is_err());
            assert!(begin_turn(root, &id, "other task".into(), &other, turn()).is_err());
        }
        let own = begin_turn(root, &id, "follow-up".into(), &owner, turn()).unwrap();
        assert_eq!(own.thread_id.as_deref(), Some("private-thread"));
        assert_eq!(own.saved_harness(), Some("codex"));
        assert_eq!(own.turns.len(), 2);
        assert_eq!(list(root, &owner)[0].id, id);
        assert_eq!(search(root, &owner, "private", 10)[0].task.id, id);

        let legacy_id = uuid::Uuid::new_v4().to_string();
        let mut legacy = session(&legacy_id, 2);
        legacy.account_id = None;
        legacy.origin = None;
        legacy.thread_id = Some("unknown-owner-thread".into());
        save(root, &legacy).unwrap();
        assert!(load_visible(root, &legacy_id, &owner).unwrap().thread_id.is_none());
        assert!(update(root, &legacy_id, &owner, Patch::default()).is_err());
        assert!(delete(root, &legacy_id, &owner).is_err());
        assert!(begin_turn(root, &legacy_id, "new title".into(), &owner, turn()).is_err());
        assert_eq!(load(root, &legacy_id).unwrap().unwrap().thread_id, legacy.thread_id);
    }

    #[test]
    fn saves_lists_newest_first_and_deletes() {
        let root = tempfile::tempdir().unwrap();
        let a = uuid::Uuid::new_v4().to_string();
        let b = uuid::Uuid::new_v4().to_string();
        save(root.path(), &session(&a, 1)).unwrap();
        save(root.path(), &session(&b, 2)).unwrap();
        let ids: Vec<_> = list(root.path(), &owner()).into_iter().map(|s| s.id).collect();
        assert_eq!(ids, vec![b.clone(), a.clone()]);
        delete(root.path(), &b, &owner()).unwrap();
        assert_eq!(list(root.path(), &owner()).len(), 1);
        assert!(load(root.path(), &b).unwrap().is_none());
    }

    #[test]
    fn rejects_mismatched_session_ids_before_selecting_a_project() {
        let root = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let raw = serde_json::to_string(&session("../foreign", 0)).unwrap();
        fsx::write_atomic(&path(root.path(), &id).unwrap(), &raw).unwrap();
        assert!(for_turn(root.path(), &id, &owner()).is_err());
        assert!(list(root.path(), &owner()).is_empty());
    }

    #[test]
    fn rejects_ids_that_are_not_uuids() {
        let root = tempfile::tempdir().unwrap();
        assert!(load(root.path(), "../../etc/passwd").is_err());
    }

    #[test]
    fn truncate_and_fork_validate_indices_and_reset_state() {
        let root = tempfile::tempdir().unwrap();
        let owner = owner();
        let id = uuid::Uuid::new_v4().to_string();
        let mut source = session(&id, 1);
        source.thread_id = Some("thread".into());
        source.pinned = true;
        source.archived = true;
        source.turns = (0..2).map(|i| Turn { prompt: format!("p{i}"), images: vec![], attachments: vec![], model: None, workspace_changed: Some(false), items: vec![], status: if i == 1 { "running".into() } else { "done".into() }, failure: None, usage: None }).collect();
        save(root.path(), &source).unwrap();
        assert!(truncate_turns(root.path(), &id, &owner, 3).unwrap_err().to_string().contains("Invalid turn count"));
        let fork = fork_session(root.path(), &id, &owner, 0, None).unwrap();
        assert_eq!(fork.turns.len(), 1);
        assert_eq!(fork.thread_id, None);
        assert!(!fork.pinned && !fork.archived);
        assert_eq!(fork.turns[0].status, "done");
        assert!(fork_session(root.path(), &id, &owner, 2, None).unwrap_err().to_string().contains("Invalid turn index"));
        let other = Owner { account_id: 99, ..owner.clone() };
        assert!(truncate_turns(root.path(), &id, &other, 1).is_err());
        assert!(fork_session(root.path(), &id, &other, 0, None).is_err());
    }

    #[test]
    fn truncating_or_forking_before_compaction_clears_the_summary() {
        let root = tempfile::tempdir().unwrap();
        let owner = owner();
        let id = uuid::Uuid::new_v4().to_string();
        let mut source = session(&id, 1);
        source.turns = (0..4).map(|i| Turn { prompt: format!("p{i}"), images: vec![], attachments: vec![], model: None, workspace_changed: Some(false), items: vec![], status: "done".into(), failure: None, usage: None }).collect();
        source.compacted_summary = Some("Goal\nprivate sk-example".into());
        source.compacted_through_turn = Some(2);
        save(root.path(), &source).unwrap();

        let truncated = truncate_turns(root.path(), &id, &owner, 1).unwrap();
        assert!(truncated.compacted_summary.is_none());
        assert!(truncated.compacted_through_turn.is_none());
        save(root.path(), &source).unwrap();
        let fork = fork_session(root.path(), &id, &owner, 0, None).unwrap();
        assert!(fork.compacted_summary.is_none());
        assert!(fork.compacted_through_turn.is_none());
    }

    #[test]
    fn fork_handles_managed_and_scratch_workdirs() {
        let root = tempfile::tempdir().unwrap();
        let owner = owner();
        let id = uuid::Uuid::new_v4().to_string();
        let mut source = session(&id, 1);
        source.workdir = Some("/tmp/cloudborne-worktree".into());
        source.base_workdir = Some("/tmp/base".into());
        source.worktree_branch = Some("cloudborne/cloudborne-task".into());
        source.turns = vec![Turn { prompt: "p".into(), images: vec![], attachments: vec![], model: None, workspace_changed: Some(false), items: vec![], status: "running".into(), failure: None, usage: None }];
        save(root.path(), &source).unwrap();
        let fork = fork_session(root.path(), &id, &owner, 0, Some("copy".into())).unwrap();
        assert_eq!(fork.workdir.as_deref(), Some("/tmp/base"));
        assert!(fork.base_workdir.is_none() && fork.worktree_branch.is_none());
        assert_eq!(fork.turns[0].workspace_changed, Some(true));
        assert_eq!(fork.turns[0].status, "stopped");
    }
}
