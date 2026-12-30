//! Project inspector. File operations accept relative names only. The terminal
//! command is a user shell, not a sandbox for model-generated commands.
use crate::{
    error::{Error, Result},
    fsx,
};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};
use regex::{Regex, RegexBuilder};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use futures_util::StreamExt;
use crate::station::{NetworkConfig, NetworkMode};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};
use tokio::sync::OnceCell;

const FILE_LIMIT: usize = 512 * 1024;
pub(crate) const OUTPUT_LIMIT: usize = 128 * 1024;
const TRUNCATED: &str = "\n[truncated]";
const STREAM_LIMIT: usize = OUTPUT_LIMIT - TRUNCATED.len() - 128; // Also reserve a terminal diagnostic.
const DIFF_LIMIT: usize = 2 * 1024 * 1024;
fn fail(msg: &str) -> Error {
    Error::Other(msg.into())
}
fn string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

// Use the same IPC spelling for directory entries and reads. Splitting
// native components preserves literal backslashes in Unix filenames.
fn relative_path(root: &Path, path: &Path) -> String {
    let root = strip_windows_verbatim(root.to_owned());
    let path = strip_windows_verbatim(path.to_owned());
    path.strip_prefix(&root).expect("resolved project path")
        .iter().map(|part| part.to_string_lossy()).collect::<Vec<_>>().join("/")
}

pub(crate) fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    if let Some(s) = path.to_str() {
        if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(drive) = s.strip_prefix(r"\\?\") {
            if drive.as_bytes().get(1) == Some(&b':') {
                return PathBuf::from(drive);
            }
        }
    }
    path
}

fn canonical(p: &Path) -> Result<PathBuf> {
    p.canonicalize()
        .map(strip_windows_verbatim)
        .map_err(|e| Error::io(p, e))
}

pub fn directory(dir: &str) -> Result<PathBuf> {
    let p = Path::new(dir.trim());
    let stripped = strip_windows_verbatim(p.to_path_buf());
    if !stripped.is_absolute() {
        return Err(fail("Choose an absolute project directory"));
    }
    let path = canonical(&stripped)?;
    if !path.is_dir() {
        return Err(fail("Project directory does not exist"));
    }
    Ok(path)
}

pub(crate) fn sensitive(path: &Path) -> bool {
    path.components().any(|part| {
        let name = part.as_os_str().to_string_lossy().to_lowercase();
        name.starts_with(".env") || name.starts_with("credentials")
            || matches!(
                name.as_str(),
                ".ssh"
                    | ".aws"
                    | ".gnupg"
                    | ".cloudborne-desktop"
                    | "keys"
                    | "auth.json"
                    | "credentials"
                    | "credentials.json"
                    | ".netrc"
                    | ".npmrc"
                    | ".git"
            )
    })
}

pub(crate) fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

pub(crate) fn project_root(path: &Path) -> Result<PathBuf> {
    if path.components().any(|p| p == Component::ParentDir) {
        return Err(fail("Path outside project"));
    }
    let meta = path.symlink_metadata().map_err(|e| Error::io(path, e))?;
    if !meta.is_dir() || linked(&meta) {
        return Err(fail("Expected a project directory without links"));
    }
    canonical(path)
}

fn resolve(root: &Path, rel: &str, create: bool) -> Result<PathBuf> {
    let root = strip_windows_verbatim(root.to_owned());
    let mut p = root.clone();
    for part in Path::new(rel).components() {
        let name = match part {
            Component::CurDir => continue,
            Component::Normal(name) => name,
            _ => return Err(fail("Path outside project")),
        };
        if name.eq_ignore_ascii_case(".git")
            || (cfg!(windows) && (name.to_string_lossy().contains(':')
                || name.to_string_lossy().ends_with(['.', ' '])))
        {
            return Err(fail("Reserved project path"));
        }
        p.push(name);
        match p.symlink_metadata() {
            Ok(meta) => {
                if linked(&meta) {
                    return Err(fail("Linked path outside project"));
                }
                let resolved = canonical(&p)?;
                if !resolved.starts_with(&root) {
                    return Err(fail("Linked path outside project"));
                }
                // Use the canonical existing prefix even for a new write target.
                if create {
                    p = resolved;
                }
            }
            Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let near = p.parent().and_then(|dir| fs::read_dir(dir).ok()).into_iter().flatten()
                    .take(64).flatten().filter(|e| e.file_type().is_ok_and(|t| !t.is_symlink()))
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| !sensitive(Path::new(n)) && !skipped(n)).take(6).collect::<Vec<_>>();
                return Err(fail(&format!("File not found: {}. Try glob or list_files. Nearby: {}",p.display(),near.join(", "))));
            }
            Err(e) => return Err(Error::io(&p, e)),
        }
    }
    Ok(p)
}

#[derive(Serialize, Debug)]
pub struct WorkbenchFileEntry {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub size: u64,
}
#[derive(Serialize, Debug)]
pub struct WorkbenchFileContent {
    pub rel_path: String,
    pub content: String,
    pub truncated: bool,
}

pub fn list(root: &Path, rel: &str) -> Result<Vec<WorkbenchFileEntry>> {
    list_cancellable(root, rel, &|| false)
}

fn check_cancelled(cancelled: &dyn Fn() -> bool) -> Result<()> {
    if cancelled() { Err(fail("File operation cancelled")) } else { Ok(()) }
}

pub(crate) fn list_cancellable(root: &Path, rel: &str, cancelled: &dyn Fn() -> bool) -> Result<Vec<WorkbenchFileEntry>> {
    check_cancelled(cancelled)?;
    check_agent_path(rel)?;
    let path = resolve(root, rel, false)?;
    let mut entries = vec![];
    for e in fs::read_dir(&path).map_err(|e| Error::io(&path, e))? {
        check_cancelled(cancelled)?;
        let e = e.map_err(|e| Error::io(&path, e))?;
        let p = e.path();
        let meta = fs::symlink_metadata(&p).map_err(|e| Error::io(&p, e))?;
        let name = e.file_name().to_string_lossy().into_owned();
        if linked(&meta)
            || sensitive(Path::new(&name))
            || name.eq_ignore_ascii_case(".git")
            || !(meta.is_file() || meta.is_dir())
        {
            continue;
        }
        entries.push(WorkbenchFileEntry {
            name,
            rel_path: relative_path(root, &p),
            is_dir: meta.is_dir(),
            size: meta.len(),
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    Ok(entries)
}
pub fn read(root: &Path, rel: &str) -> Result<WorkbenchFileContent> {
    read_limited(root, rel, FILE_LIMIT)
}

pub(crate) fn read_limited(root: &Path, rel: &str, limit: usize) -> Result<WorkbenchFileContent> {
    check_agent_path(rel)?;
    let p = resolve(root, rel, false)?;
    if !p.is_file() {
        return Err(fail("Expected a regular file"));
    }
    let mut bytes = vec![];
    fs::File::open(&p)
        .and_then(|f| f.take((limit + 1) as u64).read_to_end(&mut bytes))
        .map_err(|e| Error::io(&p, e))?;
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    if bytes.contains(&0) {
        return Err(fail("Binary file"));
    }
    Ok(WorkbenchFileContent {
        rel_path: relative_path(root, &p),
        content: utf8_text(bytes, truncated)?,
        truncated,
    })
}

/// Builds a small, dependency-free unified diff for a text edit. The agent
/// transcript only needs the changed window, so common leading and trailing
/// lines are trimmed and two context lines are retained around the change.
pub(crate) fn compact_diff(path: &str, before: Option<&str>, after: &str) -> Option<(String, usize, usize)> {
    const MAX_FILE: usize = 512 * 1024;
    const MAX_DIFF: usize = 16 * 1024;
    let old = before.unwrap_or("");
    if old.len() > MAX_FILE || after.len() > MAX_FILE || old.as_bytes().contains(&0) || after.as_bytes().contains(&0)
        || std::str::from_utf8(old.as_bytes()).is_err() || std::str::from_utf8(after.as_bytes()).is_err() {
        return None;
    }
    if old == after { return None; }
    let old_lines: Vec<&str> = old.lines().collect();
    let new_lines: Vec<&str> = after.lines().collect();
    let (old_lines, new_lines) = if old_lines.is_empty() && !old.is_empty() {
        (vec![old], new_lines)
    } else if new_lines.is_empty() && !after.is_empty() {
        (old_lines, vec![after])
    } else {
        (old_lines, new_lines)
    };
    let mut prefix = 0;
    while prefix < old_lines.len() && prefix < new_lines.len() && old_lines[prefix] == new_lines[prefix] { prefix += 1; }
    let mut suffix = 0;
    while suffix < old_lines.len().saturating_sub(prefix)
        && suffix < new_lines.len().saturating_sub(prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix] { suffix += 1; }
    let start = prefix.saturating_sub(2);
    let old_end = old_lines.len().saturating_sub(suffix).saturating_add(2).min(old_lines.len());
    let new_end = new_lines.len().saturating_sub(suffix).saturating_add(2).min(new_lines.len());
    let mut diff = format!("--- a/{path}\n+++ b/{path}\n@@ -{},{} +{},{} @@\n", start + 1, old_end - start, start + 1, new_end - start);
    for line in &old_lines[start..prefix] { diff.push(' '); diff.push_str(line); diff.push('\n'); }
    let removed = old_lines.len().saturating_sub(prefix + suffix);
    let added = new_lines.len().saturating_sub(prefix + suffix);
    for line in &old_lines[prefix..old_lines.len().saturating_sub(suffix)] { diff.push('-'); diff.push_str(line); diff.push('\n'); }
    for line in &new_lines[prefix..new_lines.len().saturating_sub(suffix)] { diff.push('+'); diff.push_str(line); diff.push('\n'); }
    let old_tail = old_lines.len().saturating_sub(suffix);
    for line in &old_lines[old_tail..old_end] { diff.push(' '); diff.push_str(line); diff.push('\n'); }
    if diff.len() > MAX_DIFF { return None; }
    Some((diff, added, removed))
}

#[cfg(test)]
mod compact_diff_tests {
    use super::compact_diff;
    #[test]
    fn compact_diff_has_context_counts_and_cap() {
        let (diff, additions, deletions) = compact_diff("a.txt", Some("one\ntwo\nthree\n"), "one\nnew\nthree\n").unwrap();
        assert!(diff.contains("@@") && diff.contains("-two") && diff.contains("+new"));
        assert_eq!((additions, deletions), (1, 1));
        assert!(compact_diff("a.txt", Some(&"x".repeat(512 * 1024 + 1)), "new").is_none());
    }
}

fn utf8_text(mut bytes: Vec<u8>, truncated: bool) -> Result<String> {
    if let Err(e) = std::str::from_utf8(&bytes) {
        if truncated && e.error_len().is_none() {
            bytes.truncate(e.valid_up_to());
        } else {
            return Err(fail("Expected UTF-8 text"));
        }
    }
    Ok(String::from_utf8(bytes).unwrap())
}
pub fn write(root: &Path, rel: &str, content: &str) -> Result<()> {
    write_with_kind(root, rel, content, &|| false).map(|_| ())
}

fn target_lock(root: &Path, rel: &str, create: bool) -> Result<(PathBuf, Arc<Mutex<()>>)> {
    static LOCKS: LazyLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = LazyLock::new(Mutex::default);
    let key = resolve(root, rel, create)?;
    let lock = {
        let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        locks.retain(|_, lock| lock.strong_count() > 0);
        locks.get(&key).and_then(Weak::upgrade).unwrap_or_else(|| {
            let lock = Arc::new(Mutex::new(()));
            locks.insert(key.clone(), Arc::downgrade(&lock));
            lock
        })
    };
    Ok((key, lock))
}

fn with_target_lock<T>(root: &Path, rel: &str, op: impl FnOnce() -> Result<T>) -> Result<T> {
    let (_, lock) = target_lock(root, rel, true)?;
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    op()
}

fn with_two_target_locks<T>(root: &Path, from: &str, dest_root: &Path, to: &str, op: impl FnOnce() -> Result<T>) -> Result<T> {
    let (from_key, from_lock) = target_lock(root, from, false)?;
    let (to_key, to_lock) = target_lock(dest_root, to, true)?;
    if from_key == to_key { return Err(fail("Source and destination are the same file")); }
    if from_key < to_key {
        let _first = from_lock.lock().unwrap_or_else(|e| e.into_inner());
        let _second = to_lock.lock().unwrap_or_else(|e| e.into_inner());
        op()
    } else {
        let _first = to_lock.lock().unwrap_or_else(|e| e.into_inner());
        let _second = from_lock.lock().unwrap_or_else(|e| e.into_inner());
        op()
    }
}

pub(crate) fn write_with_kind(
    root: &Path, rel: &str, content: &str, cancelled: &dyn Fn() -> bool,
) -> Result<&'static str> {
    check_agent_path(rel)?;
    with_target_lock(root, rel, || write_locked(root, rel, content, cancelled))
}

fn write_locked(root: &Path, rel: &str, content: &str, cancelled: &dyn Fn() -> bool) -> Result<&'static str> {
    check_cancelled(cancelled)?;
    let p = resolve(root, rel, true)?;
    let exists = p.exists();
    if p == root || (exists && !p.is_file()) {
        return Err(fail("Expected a regular file"));
    }
    fsx::write_atomic_checked(&p, content, || check_cancelled(cancelled))?;
    Ok(if exists { "update" } else { "add" })
}

fn check_agent_path(rel: &str) -> Result<()> {
    if sensitive(Path::new(rel)) {
        return Err(fail("Restricted project path"));
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub(crate) struct LineWindow {
    pub rel_path: String,
    pub content: String,
    pub truncated: bool,
    pub total_lines: usize,
    pub start_line: usize,
    pub end_line: usize,
}

// Count the entire file even for windows beyond the inspector's preview.
// Bound retained bytes even for a single very long line.
#[cfg(test)]
fn read_lines(root: &Path, rel: &str, start: Option<usize>, end: Option<usize>) -> Result<LineWindow> {
    read_lines_cancellable(root, rel, start, end, &|| false)
}

pub(crate) fn read_lines_cancellable(
    root: &Path,
    rel: &str,
    start: Option<usize>,
    end: Option<usize>,
    cancelled: &dyn Fn() -> bool,
) -> Result<LineWindow> {
    let first = start.unwrap_or(1);
    let last = end.unwrap_or(usize::MAX);
    if first == 0 || last < first {
        return Err(fail("Expected a 1-based inclusive line range"));
    }
    check_agent_path(rel)?;
    let path = resolve(root, rel, false)?;
    if !path.is_file() {
        return Err(fail("Expected a regular file"));
    }
    let mut file = fs::File::open(&path).map_err(|e| Error::io(&path, e))?;
    let mut buffer = [0; 16384];
    let mut bytes = Vec::new();
    let mut complete = 0;
    let mut partial = false;
    let mut end_line = 0;
    let mut truncated = false;
    loop {
        check_cancelled(cancelled)?;
        let n = file.read(&mut buffer).map_err(|e| Error::io(&path, e))?;
        if n == 0 {
            break;
        }
        if buffer[..n].contains(&0) {
            return Err(fail("Binary file"));
        }
        for part in buffer[..n].split_inclusive(|b| *b == b'\n') {
            let line = complete + 1;
            if (first..=last).contains(&line) {
                let take = part.len().min(FILE_LIMIT - bytes.len());
                if take > 0 {
                    bytes.extend_from_slice(&part[..take]);
                    end_line = line;
                }
                truncated |= take < part.len();
            }
            partial = !part.ends_with(b"\n");
            complete += usize::from(!partial);
        }
    }
    let total_lines = complete + usize::from(partial);
    if first > total_lines && (start.is_some() || total_lines != 0) {
        return Err(fail("start_line is past the end of the file"));
    }
    let mut content = utf8_text(bytes, truncated)?;
    if (start.is_some() || end.is_some()) && content.ends_with('\n') {
        content.pop();
        if content.ends_with('\r') {
            content.pop();
        }
    }
    Ok(LineWindow {
        rel_path: relative_path(root, &path),
        content,
        truncated,
        total_lines,
        start_line: first,
        end_line,
    })
}

#[cfg(test)]
fn edit(
    root: &Path,
    rel: &str,
    old: &str,
    new: &str,
    replace_all: bool,
) -> Result<()> {
    edit_ex(root, rel, &[EditSpec { old_string: old.to_owned(), new_string: new.to_owned(), replace_all }])
}

fn skipped(name: &str) -> bool {
    ["node_modules", "target", "dist", ".next", ".venv", "build", "out", "vendor", "__pycache__", ".turbo", ".git"]
        .iter()
        .any(|skip| name.eq_ignore_ascii_case(skip))
}

#[derive(Clone)]
struct IgnoreRules(Vec<Regex>);

fn load_gitignore(root: &Path) -> IgnoreRules {
    let Ok(file) = read_limited(root, ".gitignore", 64 * 1024) else {
        return IgnoreRules(vec![]);
    };
    let text = if file.truncated {
        file.content.rsplit_once('\n').map_or("", |(complete, _)| complete)
    } else {
        &file.content
    };
    IgnoreRules(text.lines().map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with(['#', '!']))
        .take(256).filter_map(|pattern| {
        let pattern = pattern.trim_start_matches('/').trim_end_matches('/');
        if pattern.is_empty() { return None; }
        let expression = if pattern.contains('*') {
            format!("^{}(?:/.*)?$", regex::escape(pattern).replace(r"\*", ".*"))
        } else {
            format!("^(?:{}|.*/{})/?(?:/.*)?$", regex::escape(pattern), regex::escape(pattern))
        };
        Regex::new(&expression).ok()
    }).collect())
}

fn ignored_by_gitignore(rules: &IgnoreRules, rel: &str) -> bool {
    let path = rel.replace('\\', "/");
    rules.0.iter().any(|rule| rule.is_match(&path))
}

pub(crate) fn digest_tree(root: &Path, deadline: Instant) -> Vec<String> {
    let rules = load_gitignore(root);
    let mut tree = vec![];
    let mut dirs = vec![String::new()];
    let cancelled = || Instant::now() >= deadline;
    while let Some(dir) = dirs.pop() {
        if cancelled() { break; }
        let Ok(entries) = list_cancellable(root,&dir,&cancelled) else { continue };
        for entry in entries {
            if skipped(&entry.name) || ignored_by_gitignore(&rules,&entry.rel_path) { continue; }
            if dir.is_empty() && entry.is_dir { dirs.push(entry.rel_path.clone()); }
            tree.push(format!("{}{}",entry.rel_path,if entry.is_dir { "/" } else { "" }));
            if tree.len() == 80 { return tree; }
        }
    }
    tree
}

// list resolves every directory (including an explicit search base) and
// excludes links and special files. Re-resolve each grep file before opening.
fn visit_files(
    root: &Path,
    rel: &str,
    cancelled: &dyn Fn() -> bool,
    mut visit: impl FnMut(&WorkbenchFileEntry) -> bool,
) -> Result<()> {
    check_agent_path(rel)?;
    if Path::new(rel).iter().any(|part| skipped(&part.to_string_lossy())) {
        return Err(fail("Excluded search directory"));
    }
    check_cancelled(cancelled)?;
    let rules = load_gitignore(root);
    let mut pending = list_cancellable(root, rel, cancelled)?;
    pending.reverse();
    while let Some(entry) = pending.pop() {
        check_cancelled(cancelled)?;
        if sensitive(Path::new(&entry.name)) || skipped(&entry.name) {
            continue;
        }
        if ignored_by_gitignore(&rules, &entry.rel_path) {
            continue;
        }
        if entry.is_dir {
            if let Ok(children) = list_cancellable(root, &entry.rel_path, cancelled) {
                pending.extend(children.into_iter().rev());
            }
        } else if !visit(&entry) {
            break;
        }
    }
    check_cancelled(cancelled)
}

// Match '*' within a component, or '**' across whole components. Only
// backtrack to the last wildcard, even for patterns with many stars.
fn wildcard<T: PartialEq>(
    pattern: &[T],
    input: &[T],
    star: T,
    matches: impl Fn(&T, &T) -> bool,
) -> bool {
    let (mut p, mut i) = (0, 0);
    let mut retry = None;
    while i < input.len() {
        if pattern.get(p) == Some(&star) {
            p += 1;
            retry = Some((p, i));
        } else if pattern.get(p).is_some_and(|part| matches(part, &input[i])) {
            p += 1;
            i += 1;
        } else if let Some((next, consumed)) = retry {
            p = next;
            i = consumed + 1;
            retry = Some((p, i));
        } else {
            return false;
        }
    }
    pattern[p..].iter().all(|part| part == &star)
}

#[cfg(test)]
fn glob(root: &Path, rel: &str, pattern: &str) -> Result<Vec<String>> {
    glob_cancellable(root, rel, pattern, &|| false)
}

pub(crate) fn glob_cancellable(root: &Path, rel: &str, pattern: &str, cancelled: &dyn Fn() -> bool) -> Result<Vec<String>> {
    if pattern.is_empty() || pattern.starts_with('/') || pattern.contains(['\\', ':'])
        || pattern.split('/').any(|part| part == "..") || sensitive(Path::new(pattern))
    {
        return Err(fail("Expected a relative project glob"));
    }
    let parts: Vec<_> = pattern.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    check_agent_path(rel)?;
    let base = resolve(root, rel, false)?;
    let mut found = std::collections::BTreeSet::new();
    visit_files(root, rel, cancelled, |entry| {
        let relative = relative_path(&base, &root.join(&entry.rel_path));
        let path = if parts.len() == 1 {
            vec![entry.name.as_str()]
        } else {
            relative.split('/').collect()
        };
        if wildcard(&parts, &path, "**", |pat, name| {
            if !pat.contains(['*', '?']) {
                return pat == name;
            }
            let pat: Vec<_> = pat.chars().collect();
            let name: Vec<_> = name.chars().collect();
            wildcard(&pat, &name, '*', |p, c| *p == '?' || p == c)
        }) {
            found.insert(entry.rel_path.clone());
            if found.len() > 200 {
                found.pop_last();
            }
        }
        true
    })?;
    Ok(found.into_iter().collect())
}

#[derive(Debug, Serialize)]
pub(crate) struct SearchHit {
    path: String,
    line: usize,
    text: String,
}

#[cfg(test)]
pub(crate) fn grep(root: &Path, rel: &str, query: &str, case_sensitive: bool) -> Result<Vec<SearchHit>> {
    if query.is_empty() {
        return Err(fail("Expected a non-empty search query"));
    }
    let needle = if case_sensitive { query.to_owned() } else { query.to_lowercase() };
    let mut hits = Vec::new();
    visit_files(root, rel, &|| false, |entry| {
        if entry.size > FILE_LIMIT as u64 {
            return true;
        }
        let Ok(file) = read(root, &entry.rel_path) else { return true };
        if file.truncated {
            return true;
        }
        for (index, line) in file.content.lines().enumerate() {
            let matches = if case_sensitive {
                line.contains(&needle)
            } else {
                line.to_lowercase().contains(&needle)
            };
            if matches {
                hits.push(SearchHit {
                    path: entry.rel_path.clone(),
                    line: index + 1,
                    text: line.chars().take(240).collect(),
                });
                if hits.len() == 100 {
                    return false;
                }
            }
        }
        true
    })?;
    Ok(hits)
}

#[derive(Debug, Clone, Default)]
pub struct GrepOptions {
    pub case_sensitive: bool,
    pub regex: Option<bool>,
    pub fixed_strings: bool,
    pub glob: Option<String>,
    pub context_lines: usize,
}

#[cfg(test)]
fn grep_ex(root: &Path, rel: &str, query: &str, options: &GrepOptions) -> Result<Vec<SearchHit>> {
    grep_cancellable(root, rel, query, options, &|| false)
}

pub(crate) fn grep_cancellable(
    root: &Path, rel: &str, query: &str, options: &GrepOptions, cancelled: &dyn Fn() -> bool,
) -> Result<Vec<SearchHit>> {
    if query.is_empty() { return Err(fail("Expected a non-empty search query")); }
    let context = options.context_lines.min(5);
    let pattern = if options.regex.unwrap_or(true) && !options.fixed_strings {
        Some(RegexBuilder::new(query).case_insensitive(!options.case_sensitive).build()
            .map_err(|e| Error::Other(format!("Invalid regular expression: {e}")))?)
    } else { None };
    let needle = if options.case_sensitive { query.to_owned() } else { query.to_lowercase() };
    let mut hits = Vec::new();
    visit_files(root, rel, cancelled, |entry| {
        if entry.size > FILE_LIMIT as u64 || options.glob.as_deref().is_some_and(|g| !wildcard(&g.chars().collect::<Vec<_>>(), &entry.rel_path.chars().collect::<Vec<_>>(), '*', |a,b| *a=='?' || a==b)) { return true; }
        let Ok(file) = read(root, &entry.rel_path) else { return true };
        let lines: Vec<_> = file.content.lines().collect();
        for (index, line) in lines.iter().enumerate() {
            if index % 256 == 0 && cancelled() { return false; }
            let matched = if let Some(re) = &pattern {
                re.is_match(line)
            } else if options.case_sensitive { line.contains(&needle) } else { line.to_lowercase().contains(&needle) };
            if matched {
                let start = index.saturating_sub(context);
                let end = (index + context + 1).min(lines.len());
                for n in start..end {
                    hits.push(SearchHit { path: entry.rel_path.clone(), line: n + 1, text: lines[n].chars().take(240).collect() });
                    if hits.len() >= 100 { return false; }
                }
            }
        }
        true
    })?;
    Ok(hits)
}

pub fn search_files(root: &Path, query: &str, limit: usize) -> Result<Vec<String>> {
    let q = query.trim().to_lowercase();
    let mut found = Vec::<(usize, String)>::new();
    visit_files(root, "", &|| false, |entry| {
        let path = entry.rel_path.to_lowercase();
        let name = entry.name.to_lowercase();
        if q.is_empty() || name.contains(&q) || path.contains(&q) {
            let score = if name == q { 0 } else if name.starts_with(&q) { 1 } else if name.contains(&q) { 2 } else { 3 };
            found.push((score, entry.rel_path.clone()));
        }
        true
    })?;
    found.sort_by(|a,b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    Ok(found.into_iter().take(limit.clamp(1, 50)).map(|(_, p)| p).collect())
}

fn blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified() || v4.is_multicast()
            || (Ipv4Addr::new(100, 64, 0, 0)..=Ipv4Addr::new(100, 127, 255, 255)).contains(&v4)
            || v4.octets()[0] == 0,
        IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() || (v6.segments()[0] & 0xfe00) == 0xfc00
            || (v6.segments()[0] & 0xffc0) == 0xfe80
            || v6.to_ipv4().is_some_and(|v4| blocked_ip(IpAddr::V4(v4))),
    }
}

static SCRIPT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<script[^>]*>.*?</script>").expect("static script regex"));
static STYLE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<style[^>]*>.*?</style>").expect("static style regex"));
static NOSCRIPT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<noscript[^>]*>.*?</noscript>").expect("static noscript regex"));
static HTML_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<[^>]+>").expect("static html regex"));

fn check_fetch_route(mode: NetworkMode, url: &reqwest::Url, snapshot: &crate::proxy::ProxySnapshot) -> Result<()> {
    if mode == NetworkMode::Custom || (mode == NetworkMode::System && snapshot.proxy_for(url).is_some()) {
        return Err(fail("Cannot fetch this URL through a proxy"));
    }
    Ok(())
}

fn redirect_target(base:&reqwest::Url, location:&str, hops:usize)->Result<reqwest::Url>{
    if hops>=3 {return Err(fail("Too many redirects"));}
    let next=base.join(location).map_err(|_|fail("Invalid redirect URL"))?;
    if next.scheme()!="https" {return Err(fail("Only HTTPS redirects are allowed"));}
    Ok(next)
}

pub async fn web_fetch(url: &str, network: &NetworkConfig) -> Result<String> {
    let mut parsed = reqwest::Url::parse(url).map_err(|_| fail("Invalid URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") { return Err(fail("Only HTTP and HTTPS URLs are allowed")); }
    let mut redirects = 0;
    let response = loop {
        if !parsed.username().is_empty() || parsed.password().is_some() {return Err(fail("URL credentials are not allowed"));}
        check_fetch_route(network.mode, &parsed, &crate::proxy::current())?;
        let host = parsed.host_str().ok_or_else(|| fail("URL has no host"))?.to_owned();
        let port = parsed.port_or_known_default().ok_or_else(|| fail("URL has no port"))?;
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.trim_matches(['[', ']']), port)).await.map_err(|_| fail("Could not resolve URL host"))?.collect();
        if addrs.is_empty() || addrs.iter().any(|addr| blocked_ip(addr.ip())) { return Err(fail("URL resolves to a private or local address")); }
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(&host, &addrs)
            .timeout(Duration::from_secs(15))
            .build().map_err(Error::from_reqwest)?;
        let response = client.get(parsed.clone()).send().await.map_err(|_| fail("Web request failed"))?;
        if !response.status().is_redirection() {break response;}
        let location=response.headers().get(reqwest::header::LOCATION).and_then(|v|v.to_str().ok())
            .ok_or_else(||fail("Missing redirect location"))?;
        parsed=redirect_target(&parsed,location,redirects)?;
        redirects+=1;
    };
    if !response.status().is_success() { return Err(fail(&format!("HTTP {}", response.status()))); }
    if response.content_length().is_some_and(|n| n > 512 * 1024) { return Err(fail("Response body exceeds 512 KiB")); }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| fail(&e.to_string()))?;
        if bytes.len() + chunk.len() > 512 * 1024 { return Err(fail("Response body exceeds 512 KiB")); }
        bytes.extend_from_slice(&chunk);
    }
    let text = String::from_utf8_lossy(&bytes);
    let text = SCRIPT_RE.replace_all(&text, "");
    let text = STYLE_RE.replace_all(&text, "");
    let text = NOSCRIPT_RE.replace_all(&text, "");
    let text = HTML_RE.replace_all(&text, " ");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    Ok(text.chars().take(24 * 1024).collect())
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct EditSpec { pub old_string: String, pub new_string: String, #[serde(default)] pub replace_all: bool }

#[cfg(test)]
fn edit_ex(root: &Path, rel: &str, edits: &[EditSpec]) -> Result<()> {
    edit_ex_cancellable(root, rel, edits, &|| false)
}

fn edit_hint(content: &str, old: &str) -> String {
    // Match informative lines and tokens, including later lines of the hunk.
    let mut tokens = HashMap::new();
    for (i, line) in old.lines().take(64).enumerate() {
        for word in line.split_whitespace().take(32) {
            tokens.entry(word).or_insert(i);
        }
    }
    let mut best = (0usize, 0usize);
    for (i, line) in content.lines().enumerate() {
        let mut score = 0;
        let mut offset = 0;
        for word in line.split_whitespace().take(128) {
            if let Some(index) = tokens.get(word) {
                score += word.len();
                offset = *index;
            }
        }
        score += line.trim().chars().zip(old.trim().chars()).take_while(|(x,y)| x==y).take(80).count();
        if score > best.0 { best = (score, i.saturating_sub(offset)); }
    }
    let start = best.1.saturating_sub(8);
    let mut hint = format!("Closest line {}:\n", best.1 + 1);
    for (i, line) in content.lines().enumerate().skip(start).take(best.1 + 9 - start) {
        hint.push_str(&format!("{}: {}\n", i + 1, line.chars().take(240).collect::<String>()));
    }
    hint
}

fn indent(line: &str) -> &str {
    &line[..line.len() - line.trim_start_matches([' ', '\t']).len()]
}

// Whole lines only. A relaxed edit must still identify exactly one span.
fn relaxed_edit(content: &str, edit: &EditSpec) -> Result<(std::ops::Range<usize>, String)> {
    let old = &edit.old_string;
    if !old.trim().is_empty() {
        for reindent in [false, true] {
            let normalize = |text: &str| {
                let mut out = String::from("\n");
                for line in text.lines() {
                    out.push_str(if reindent { line.trim() } else { line.trim_end() });
                    out.push('\n');
                }
                out
            };
            let haystack = normalize(content);
            let needle = normalize(old);
            let Some(pos) = haystack.find(&needle) else { continue };
            if haystack[pos+1..].contains(&needle) {
                return Err(fail(&format!("Multiple matches. Supply more context. {}",edit_hint(content,old))));
            }
            let first = haystack[..pos].bytes().filter(|b| *b == b'\n').count();
            let start: usize = content.split_inclusive('\n').take(first).map(str::len).sum();
            let len: usize = content[start..].split_inclusive('\n').take(old.lines().count()).map(str::len).sum();
            let span = &content[start..start+len];
            let eol = if span.contains("\r\n") { "\r\n" } else { "\n" };
            if old.ends_with('\n') && !span.ends_with('\n') { continue; }
            let end = if old.ends_with('\n') { start+len } else { start + span.strip_suffix('\n').unwrap_or(span).trim_end_matches('\r').len() };
            let base = |text: &str| text.lines().find(|l| !l.trim().is_empty()).map(indent).unwrap_or("").to_owned();
            let (from,to) = (base(old),base(span));
            let mut new = String::new();
            for (i, line) in edit.new_string.lines().enumerate() {
                if i > 0 { new.push_str(eol); }
                if reindent && !line.trim().is_empty() {
                    new.push_str(&to);
                    new.push_str(line.strip_prefix(&from).unwrap_or(line));
                } else {
                    new.push_str(line);
                }
                if new.len() > 4*1024*1024 { return Err(fail("Edited file exceeds 4 MiB")); }
            }
            if edit.new_string.ends_with('\n') { new.push_str(eol); }
            return Ok((start..end, new));
        }
    }
    Err(fail(&format!("old_string was not found. {}",edit_hint(content,old))))
}

pub(crate) fn edit_ex_cancellable(
    root: &Path, rel: &str, edits: &[EditSpec], cancelled: &dyn Fn() -> bool,
) -> Result<()> {
    const EDIT_LIMIT: usize = 4 * 1024 * 1024;
    check_agent_path(rel)?;
    if edits.is_empty() { return Err(fail("At least one edit is required")); }
    with_target_lock(root, rel, || {
        check_cancelled(cancelled)?;
        let file = read_limited(root, rel, EDIT_LIMIT)?;
        if file.truncated { return Err(fail("Cannot safely edit a file larger than 4 MiB")); }
        let mut content = file.content;
        for edit in edits {
            check_cancelled(cancelled)?;
            if edit.old_string.is_empty() { return Err(fail("old_string must not be empty")); }
            // replace() skips overlapping matches. A single edit must also
            // reject ambiguous overlapping occurrences (e.g. aa in aaa).
            let count = if edit.replace_all {
                content.matches(&edit.old_string).count()
            } else {
                content.char_indices().filter(|(i, _)| content[*i..].starts_with(&edit.old_string)).take(2).count()
            };
            if count == 0 {
                let (span, new) = relaxed_edit(&content, edit)?;
                if content.len() - span.len() + new.len() > EDIT_LIMIT {
                    return Err(fail("Edited file exceeds 4 MiB"));
                }
                content.replace_range(span, &new);
                continue;
            }
            if count > 1 && !edit.replace_all {
                return Err(fail(&format!("Multiple matches. Supply more context or set replace_all. {}", edit_hint(&content,&edit.old_string))));
            }
            let size = count.checked_mul(edit.old_string.len())
                .and_then(|removed| content.len().checked_sub(removed))
                .and_then(|rest| rest.checked_add(count.checked_mul(edit.new_string.len())?));
            if size.is_none_or(|n| n > EDIT_LIMIT) {
                return Err(fail("Edited file exceeds 4 MiB"));
            }
            content = content.replace(&edit.old_string, &edit.new_string);
        }
        write_locked(root, rel, &content, cancelled).map(|_| ())
    })
}

pub fn delete_file(root: &Path, rel: &str, cancelled: &dyn Fn() -> bool) -> Result<()> {
    check_agent_path(rel)?;
    with_target_lock(root, rel, || {
        check_cancelled(cancelled)?;
        let p = resolve(root, rel, false)?;
        let meta = fs::symlink_metadata(&p).map_err(|e| Error::io(&p, e))?;
        if linked(&meta) || !meta.is_file() { return Err(fail("Expected a regular file")); }
        check_cancelled(cancelled)?;
        fs::remove_file(&p).map_err(|e| Error::io(&p, e))
    })
}

pub fn move_file(root: &Path, from: &str, to: &str, cancelled: &dyn Fn() -> bool) -> Result<()> {
    move_between(root, from, root, to, cancelled)
}

pub(crate) fn move_between(root: &Path, from: &str, dest_root: &Path, to: &str, cancelled: &dyn Fn() -> bool) -> Result<()> {
    check_agent_path(from)?; check_agent_path(to)?;
    with_two_target_locks(root, from, dest_root, to, || {
        check_cancelled(cancelled)?;
        let src = resolve(root, from, false)?;
        let dst = resolve(dest_root, to, true)?;
        let meta = fs::symlink_metadata(&src).map_err(|e| Error::io(&src, e))?;
        if linked(&meta) || !meta.is_file() || dst == dest_root { return Err(fail("Expected regular files")); }
        if let Some(parent) = dst.parent() { fs::create_dir_all(parent).map_err(|e| Error::io(parent, e))?; }
        check_cancelled(cancelled)?;
        match move_exclusive(&src, &dst) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => copy_exclusive(&src, &dst, cancelled),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(fail("Destination already exists")),
            Err(e) => Err(Error::io(&dst, e)),
        }
    })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn move_exclusive(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let from = CString::new(src.as_os_str().as_bytes())?;
    let to = CString::new(dst.as_os_str().as_bytes())?;
    // SAFETY: both paths are NUL-terminated and live through the syscall.
    #[cfg(target_os = "macos")]
    let rc = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let rc = unsafe {
        libc::syscall(
            libc::SYS_renameat2, libc::AT_FDCWD, from.as_ptr(),
            libc::AT_FDCWD, to.as_ptr(), libc::RENAME_NOREPLACE,
        )
    };
    if rc == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn move_exclusive(_: &Path, _: &Path) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

#[cfg(windows)]
fn move_exclusive(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    }
    let wide = |p: &Path| p.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<_>>();
    let (from, to) = (wide(src), wide(dst));
    // SAFETY: both buffers are NUL terminated and live through the call.
    // Zero flags disallow replacement and implicit cross-volume copies.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
fn file_id(file: &fs::File) -> std::io::Result<[u64; 3]> {
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            handle: std::os::windows::io::RawHandle, class: i32, buffer: *mut u8, size: u32,
        ) -> i32;
    }
    const FILE_ID_INFO: i32 = 18;
    // FILE_ID_INFO contains an eight-byte volume serial and a 128-bit file ID.
    let mut id = [0u64; 3];
    // SAFETY: the handle stays open and the aligned buffer holds the entire result.
    let ok = unsafe {
        GetFileInformationByHandleEx(file.as_raw_handle(), FILE_ID_INFO,
            id.as_mut_ptr().cast(), std::mem::size_of_val(&id) as u32)
    };
    if ok == 0 { Err(std::io::Error::last_os_error()) } else { Ok(id) }
}

fn matches_copy(file: &fs::File, before: &fs::Metadata, path: &Path) -> std::io::Result<bool> {
    let open = file.metadata()?;
    let current = fs::symlink_metadata(path)?;
    if !current.is_file() || linked(&current) || open.len() != before.len()
        || open.modified()? != before.modified()? || current.len() != open.len()
        || current.modified()? != open.modified()? {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(open.dev() == current.dev() && open.ino() == current.ino())
    }
    #[cfg(windows)]
    {
        Ok(file_id(file)? == file_id(&fs::File::open(path)?)?)
    }
}

// A path can be replaced even after a successful stat. Claim it on the source
// volume, then check what the rename actually took before unlinking anything.
fn remove_copied_source(src: &Path, input: &fs::File, before: &fs::Metadata) -> Result<()> {
    let held = src.with_file_name(format!(".cloudborne-move-{}.tmp", uuid::Uuid::new_v4()));
    move_exclusive(src, &held).map_err(|e| Error::io(src, e))?;
    let result = if matches_copy(input, before, &held).unwrap_or(false) {
        fs::remove_file(&held).map_err(|e| Error::io(&held, e))
    } else {
        Err(fail("Move conflict: source changed during copy"))
    };
    if result.is_err() {
        // Never overwrite another file that arrived at src during rollback.
        move_exclusive(&held, src).map_err(|e| fail(&format!(
            "Move conflict: could not restore source ({e}). File preserved at {}", held.display()
        )))?;
    }
    result
}

fn hash_file(file: &mut fs::File) -> std::io::Result<([u8; 32], u64)> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Seek, SeekFrom};
    file.seek(SeekFrom::Start(0))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 { break; }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    let digest: [u8; 32] = hasher.finalize().into();
    Ok((digest, total))
}

fn copy_and_hash(input: &mut fs::File, output: &mut fs::File) -> std::io::Result<([u8; 32], u64)> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    let mut total = 0u64;
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 { break; }
        hasher.update(&buf[..n]);
        output.write_all(&buf[..n])?;
        total += n as u64;
    }
    let digest: [u8; 32] = hasher.finalize().into();
    Ok((digest, total))
}

fn same_file_identity(file: &fs::File, path: &Path) -> std::io::Result<bool> {
    let open = file.metadata()?;
    let current = fs::symlink_metadata(path)?;
    if !current.is_file() || linked(&current) {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(open.dev() == current.dev() && open.ino() == current.ino())
    }
    #[cfg(windows)]
    {
        Ok(file_id(file)? == file_id(&fs::File::open(path)?)?)
    }
}

fn remove_owned_staged(staged: &Path, output: &fs::File) -> Result<()> {
    let held = staged.with_file_name(format!(".cloudborne-rb-{}.tmp", uuid::Uuid::new_v4()));
    if let Err(e) = move_exclusive(staged, &held) {
        return if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(Error::io(staged, e)) };
    }
    if same_file_identity(output, &held).unwrap_or(false) {
        fs::remove_file(&held).map_err(|e| Error::io(&held, e))
    } else {
        move_exclusive(&held, staged).map_err(|e| fail(&format!(
            "Move cleanup conflict: could not restore replaced staged path ({e}). File preserved at {}", held.display()
        )))
    }
}

fn rollback_published_destination(dst: &Path, output: &fs::File, published: &fs::Metadata) -> Result<()> {
    let held = dst.with_file_name(format!(".cloudborne-rb-{}.tmp", uuid::Uuid::new_v4()));
    if let Err(e) = move_exclusive(dst, &held) {
        return if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(Error::io(dst, e)) };
    }
    if matches_copy(output, published, &held).unwrap_or(false) {
        fs::remove_file(&held).map_err(|e| Error::io(&held, e))
    } else {
        // External file replaced dst after publication; restore it cleanly or report its preserved path.
        move_exclusive(&held, dst).map_err(|e| fail(&format!(
            "Move rollback conflict: could not restore destination ({e}). File preserved at {}", held.display()
        )))
    }
}

fn copy_exclusive(src: &Path, dst: &Path, cancelled: &dyn Fn() -> bool) -> Result<()> {
    let mut source = fs::OpenOptions::new();
    source.read(true);
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut source, libc::O_NOFOLLOW);
    let mut input = source.open(src).map_err(|e| Error::io(src, e))?;
    let before = input.metadata().map_err(|e| Error::io(src, e))?;
    if !before.is_file() { return Err(fail("Expected a regular file")); }
    check_cancelled(cancelled)?;
    // Copy, sync, hash-verify, and apply permissions into a private temp file on the destination volume,
    // then publish atomically with move_exclusive so an external writer cannot corrupt dst or delete src (H06-R1).
    let staged = dst.with_file_name(format!(".cloudborne-dst-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut output = options.open(&staged).map_err(|e| Error::io(&staged, e))?;
    let mut published: Option<fs::Metadata> = None;
    let result = (|| {
        let (expected_hash, copied_bytes) = copy_and_hash(&mut input, &mut output).map_err(|e| Error::io(&staged, e))?;
        output.sync_all().map_err(|e| Error::io(&staged, e))?;
        check_cancelled(cancelled)?;
        output.set_permissions(before.permissions()).map_err(|e| Error::io(&staged, e))?;
        if copied_bytes != before.len() || !matches_copy(&input, &before, src).unwrap_or(false) {
            return Err(fail("Move conflict: source changed during copy"));
        }
        let staged_meta = output.metadata().map_err(|e| Error::io(&staged, e))?;
        let (verified_hash, verified_bytes) = hash_file(&mut output).map_err(|e| Error::io(&staged, e))?;
        if verified_bytes != before.len()
            || verified_hash != expected_hash
            || !matches_copy(&output, &staged_meta, &staged).unwrap_or(false)
        {
            return Err(fail("Move conflict: destination changed during copy"));
        }
        move_exclusive(&staged, dst).map_err(|e| Error::io(dst, e))?;
        published = Some(staged_meta);
        remove_copied_source(src, &input, &before)
    })();
    if let Err(err) = result {
        if let Some(meta) = &published {
            if let Err(rb_err) = rollback_published_destination(dst, &output, meta) {
                return Err(fail(&format!("{err}; {rb_err}")));
            }
        } else if let Err(rb_err) = remove_owned_staged(&staged, &output) {
            return Err(fail(&format!("{err}; {rb_err}")));
        }
        return Err(err);
    }
    Ok(())
}

#[derive(Serialize, Debug)]
pub struct WorkbenchExecResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
}

#[derive(Default)]
struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    fn decode(&mut self, chunk: &[u8]) -> String {
        self.pending.extend_from_slice(chunk);
        let mut text = String::new();
        let mut rest = self.pending.as_slice();
        while !rest.is_empty() {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    text.push_str(valid);
                    rest = &[];
                }
                Err(error) => {
                    let (valid, tail) = rest.split_at(error.valid_up_to());
                    text.push_str(std::str::from_utf8(valid).expect("valid prefix"));
                    rest = tail;
                    match error.error_len() {
                        Some(len) => rest = &tail[len..],
                        None if !chunk.is_empty() => break,
                        None => rest = &[],
                    }
                    text.push('\u{fffd}');
                }
            }
        }
        self.pending.drain(..self.pending.len() - rest.len());
        text
    }
}

// Record the stream of each run so the workbench IPC can still return separate
// stdout/stderr. Live events and the agent transcript use the exact read order.
#[derive(Default)]
struct StreamOutput {
    text: String,
    runs: Vec<(bool, usize)>,
    full: bool,
}

impl StreamOutput {
    fn append(&mut self, stderr: bool, mut chunk: String, emit: &mut impl FnMut(String)) {
        if self.full { return; }
        let remaining = STREAM_LIMIT.saturating_sub(self.text.len());
        if chunk.len() > remaining {
            chunk.truncate(chunk.floor_char_boundary(remaining));
            chunk.push_str(TRUNCATED);
            self.full = true;
        }
        self.record(stderr, chunk, emit);
    }

    fn record(&mut self, stderr: bool, chunk: String, emit: &mut impl FnMut(String)) {
        if chunk.is_empty() { return; }
        debug_assert!(self.text.len() + chunk.len() <= OUTPUT_LIMIT);
        if self.runs.last().is_none_or(|&(prev, _)| prev != stderr) {
            self.runs.push((stderr, self.text.len()));
        }
        self.text.push_str(&chunk);
        emit(chunk);
    }

    fn split(self) -> (String, String) {
        let (mut stdout, mut stderr) = (String::new(), String::new());
        for (i, &(is_err, start)) in self.runs.iter().enumerate() {
            let end = self.runs.get(i + 1).map_or(self.text.len(), |&(_, offset)| offset);
            let dest = if is_err { &mut stderr } else { &mut stdout };
            dest.push_str(&self.text[start..end]);
        }
        (stdout, stderr)
    }
}

pub(crate) fn exec_directory(root: &Path, cwd: Option<&str>) -> Result<PathBuf> {
    let root = project_root(root)?;
    let dir = project_root(&resolve(&root, cwd.unwrap_or_default(), false)?)?;
    if !dir.starts_with(&root) {
        return Err(fail("Path outside project"));
    }
    Ok(dir)
}

pub async fn exec_streaming(
    root: &Path,
    command: &str,
    timeout_secs: Option<u64>,
    cwd: Option<&str>,
    on_output: impl FnMut(String) + Send,
) -> Result<WorkbenchExecResult> {
    let dir = exec_directory(root, cwd)?;
    exec_streaming_in_dir(&dir, command, timeout_secs, on_output).await
}

#[cfg(windows)]
fn powershell_command(command: &str) -> Command {
    // Suppress Windows PowerShell 5.1 `#< CLIXML` progress noise (e.g.
    // "Preparing modules for first use.") when stderr is piped with -EncodedCommand.
    let script = format!("$ProgressPreference = 'SilentlyContinue'\n{command}");
    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-OutputFormat",
        "Text",
        "-EncodedCommand",
        &crate::install::encoded(&script),
    ]);
    cmd
}

pub(crate) async fn exec_streaming_in_dir(
    base: &Path,
    command: &str,
    timeout_secs: Option<u64>,
    mut on_output: impl FnMut(String) + Send,
) -> Result<WorkbenchExecResult> {
    let timeout = timeout_secs.unwrap_or(180).clamp(5, 600);
    let mut child = {
        #[cfg(windows)]
        let mut cmd = powershell_command(command);
        #[cfg(not(windows))]
        let mut cmd = { let mut c = Command::new("/bin/sh"); c.args(["-c", command]); c };
        cmd.current_dir(base).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        #[cfg(unix)] cmd.process_group(0);
        #[cfg(windows)] cmd.creation_flags(0x08000000);
        apply_path(&mut cmd).await;
        if project_root(base)? != base {
            return Err(fail("Execution directory changed"));
        }
        cmd.spawn().map_err(|e| Error::io(base, e))?
    };
    let start = Instant::now();
    let mut group = ProcessGroup(child.id());
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let mut output = StreamOutput::default();
    let result = tokio::time::timeout(Duration::from_secs(timeout), async {
        let (mut out_buf, mut err_buf) = ([0; 8192], [0; 8192]);
        let (mut out_decoder, mut err_decoder) = (Utf8Decoder::default(), Utf8Decoder::default());
        let (mut out_done, mut err_done) = (false, false);
        while !out_done || !err_done {
            tokio::select! {
                n = stdout.read(&mut out_buf), if !out_done => {
                    let n = n?;
                    out_done = n == 0;
                    output.append(false, out_decoder.decode(&out_buf[..n]), &mut on_output);
                }
                n = stderr.read(&mut err_buf), if !err_done => {
                    let n = n?;
                    err_done = n == 0;
                    output.append(true, err_decoder.decode(&err_buf[..n]), &mut on_output);
                }
            }
        }
        child.wait().await
    }).await;
    let exit_code = match result {
        Ok(status) => {
            let status = status.map_err(|e| Error::io(base, e))?;
            group.0 = None;
            status.code().unwrap_or(-1)
        }
        Err(_) => {
            drop(group);
            let _ = child.kill().await;
            let _ = child.wait().await;
            output.record(true, "\nCommand timed out".into(), &mut on_output);
            -1
        }
    };
    let (stdout, stderr) = output.split();
    Ok(WorkbenchExecResult { exit_code, stdout, stderr, duration_ms: start.elapsed().as_millis() as u64 })
}

async fn drain(mut stream: impl AsyncRead + Unpin, limit: usize) -> std::io::Result<String> {
    let mut buf = [0; 8192];
    let mut bytes = Vec::new();
    let mut truncated = false;
    loop {
        let n = stream.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        let take = n.min(limit - bytes.len());
        bytes.extend_from_slice(&buf[..take]);
        truncated |= take < n;
    }
    let mut out = String::from_utf8_lossy(&bytes).into_owned();
    if truncated {
        out.push_str("\n[truncated]");
    }
    Ok(out)
}

static LOGIN_PATH: OnceLock<OnceCell<Vec<PathBuf>>> = OnceLock::new();

async fn effective_path() -> Vec<PathBuf> {
    let cell = LOGIN_PATH.get_or_init(OnceCell::new);
    cell.get_or_init(|| async {
        let mut paths = crate::tools::detect::search_path(&crate::tools::home_dir());
        #[cfg(unix)]
        {
            let shell = std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into());
            let result = tokio::time::timeout(Duration::from_secs(3), Command::new(shell).args(["-lc", "printf %s \"$PATH\""]).output()).await;
            if let Ok(Ok(output)) = result {
                let raw = String::from_utf8_lossy(&output.stdout).into_owned();
                for path in std::env::split_paths(&raw) {
                    if path.is_absolute() && !paths.contains(&path) { paths.push(path); }
                }
            }
        }
        paths
    }).await.clone()
}

async fn apply_path(cmd: &mut Command) {
    if let Ok(path) = std::env::join_paths(effective_path().await) { cmd.env("PATH", path); }
}

// Dropping an in-flight turn must also terminate the shell's descendants.
pub(crate) struct ProcessGroup(pub Option<u32>);
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            #[cfg(unix)]
            {
                extern "C" {
                    fn kill(pid: i32, sig: i32) -> i32;
                }
                // The child is its own process group leader.
                unsafe {
                    kill(-(pid as i32), 9);
                }
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("taskkill.exe")
                    .args(["/T", "/F", "/PID", &pid.to_string()])
                    .creation_flags(0x08000000)
                    .output();
            }
        }
    }
}
async fn run(
    root: &Path,
    mut cmd: Command,
    limit: usize,
    seconds: u64,
) -> Result<WorkbenchExecResult> {
    let start = Instant::now();
    cmd.current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn().map_err(|e| Error::io(root, e))?;
    let mut group = ProcessGroup(child.id());
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let (status, stdout, stderr) = tokio::time::timeout(Duration::from_secs(seconds), async {
        tokio::try_join!(child.wait(), drain(stdout, limit), drain(stderr, limit))
    })
    .await
    .map_err(|_| fail("Command timed out"))?
    .map_err(|e| Error::io(root, e))?;
    group.0 = None;
    Ok(WorkbenchExecResult {
        exit_code: status.code().unwrap_or(-1),
        stdout,
        stderr,
        duration_ms: start.elapsed().as_millis() as u64,
    })
}

pub async fn exec(root: &Path, command: &str) -> Result<WorkbenchExecResult> {
    #[cfg(windows)]
    let mut cmd = powershell_command(command);
    #[cfg(not(windows))]
    let mut cmd = Command::new("/bin/sh");
    #[cfg(not(windows))]
    cmd.args(["-c", command]);
    apply_path(&mut cmd).await;
    run(root, cmd, OUTPUT_LIMIT, 180).await
}

#[cfg(test)]
mod readonly_tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn ignore_rules_respect_byte_rule_and_link_limits() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        write(&root, ".gitignore", &format!("first\n#{}\ntoo-late\n", "x".repeat(65536))).unwrap();
        let rules = load_gitignore(&root);
        assert!(ignored_by_gitignore(&rules, "first"));
        assert!(!ignored_by_gitignore(&rules, "too-late"));
        write(&root, ".gitignore", &format!("{}extra\n", "rule\n".repeat(256))).unwrap();
        let rules = load_gitignore(&root);
        assert_eq!(rules.0.len(), 256);
        assert!(!ignored_by_gitignore(&rules, "extra"));
        #[cfg(unix)]
        {
            let sub = root.join("nested");
            fs::create_dir(&sub).unwrap();
            std::os::unix::fs::symlink(root.join(".gitignore"), sub.join(".gitignore")).unwrap();
            assert!(load_gitignore(&sub).0.is_empty());
        }
    }

    #[test]
    fn cancellation_reaches_traversal_and_long_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        write(&root, "long.txt", &"x".repeat(50000)).unwrap();
        let checks = std::cell::Cell::new(0);
        let cancelled = || {
            checks.set(checks.get() + 1);
            checks.get() == 3
        };
        assert!(read_lines_cancellable(&root, "long.txt", None, None, &cancelled).is_err());
        checks.set(0);
        assert!(glob_cancellable(&root, "", "*", &cancelled).is_err());
        assert!(grep_cancellable(&root, "", "x", &GrepOptions::default(), &|| true).is_err());
    }

    #[test]
    fn explicit_false_means_literal_and_invalid_regex_never_falls_back() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        write(&root, "demo.txt", "a.b\naxb\n[\n").unwrap();
        let mut opt = GrepOptions::default();
        assert_eq!(grep_ex(&root, "", "a.b", &opt).unwrap().len(), 2);
        assert!(grep_ex(&root, "", "[", &opt).is_err());
        opt.regex = Some(true);
        assert!(grep_ex(&root, "", "[", &opt).is_err());
        opt.regex = Some(false);
        assert_eq!(grep_ex(&root, "", "a.b", &opt).unwrap().len(), 1);
        assert_eq!(grep_ex(&root, "", "[", &opt).unwrap()[0].line, 3);
        opt.regex = None;
        opt.fixed_strings = true;
        assert_eq!(grep_ex(&root, "", "[", &opt).unwrap()[0].line, 3);
    }

    #[tokio::test]
    async fn fetch_rejects_effective_proxy_but_respects_bypass_and_scheme() {
        let snapshot = crate::proxy::ProxySnapshot {
            https: Some("http://proxy.invalid".into()), bypass: vec!["bypass.test".into()], ..Default::default()
        };
        let url = reqwest::Url::parse("https://example.test/").unwrap();
        assert!(check_fetch_route(NetworkMode::System, &url, &snapshot).is_err());
        assert!(check_fetch_route(NetworkMode::Direct, &url, &snapshot).is_ok());
        for direct in ["https://bypass.test/", "http://example.test/"] {
            let url = reqwest::Url::parse(direct).unwrap();
            assert!(check_fetch_route(NetworkMode::System, &url, &snapshot).is_ok());
        }
        let config = NetworkConfig { mode: NetworkMode::Custom, proxy_url: None };
        assert!(web_fetch(url.as_str(), &config).await.unwrap_err().to_string().contains("proxy"));
        let direct = NetworkConfig { mode: NetworkMode::Direct, proxy_url: None };
        assert!(web_fetch("http://[::1]/", &direct).await.unwrap_err().to_string().contains("private"));
    }

    #[test]
    fn streaming_decodes_split_characters_and_bounds_combined_streams() {
        let mut decoder = Utf8Decoder::default();
        let text = "A字🚀B";
        let decoded: String = text.as_bytes().chunks(1).map(|part| decoder.decode(part)).collect();
        assert_eq!(decoded, text);
        assert_eq!(decoder.decode(&[0xff, b'X', 0xf0]), "�X");
        assert_eq!(decoder.decode(&[]), "�");
        let mut output = StreamOutput::default();
        let mut streamed = String::new();
        let mut append = |s: String| streamed.push_str(&s);
        output.append(true, "a".repeat(STREAM_LIMIT - 4), &mut append);
        output.append(false, "字🚀".into(), &mut append);
        output.append(true, "z".into(), &mut append);
        assert_eq!(output.text.len(), STREAM_LIMIT - 1 + TRUNCATED.len());
        assert!(output.text.ends_with("字\n[truncated]"));
        output.record(true, "\nCommand timed out".into(), &mut append);
        assert!(streamed.len() <= OUTPUT_LIMIT && streamed.ends_with("字\n[truncated]\nCommand timed out"));
        assert_eq!(streamed.matches(TRUNCATED).count(), 1);
        assert_eq!(streamed, output.text);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn streaming_truncation_matches_the_actual_command_result() {
        let tmp = tempfile::tempdir().unwrap();
        let mut live = String::new();
        let result = exec_streaming(tmp.path(), "printf '%150000s' x", Some(10), None,
            |s| live.push_str(&s)).await.unwrap();
        assert_eq!(result.exit_code, 0);
        assert_eq!(live, result.stdout);
        assert!(live.len() <= OUTPUT_LIMIT && live.ends_with(TRUNCATED));
        assert_eq!(live.matches(TRUNCATED).count(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn streaming_timeout_keeps_partial_output_in_arrival_order() {
        let tmp = tempfile::tempdir().unwrap();
        let mut live = String::new();
        let result = exec_streaming(tmp.path(), "printf 'one'; sleep 0.1; printf 'two' >&2; sleep 0.1; printf 'three'; sleep 10",
            Some(5), None, |s| live.push_str(&s)).await.unwrap();
        assert_eq!(result.exit_code, -1);
        assert_eq!(live, "onetwothree\nCommand timed out");
        assert_eq!(result.stdout, "onethree");
        assert!(result.stderr.starts_with("two"));
    }

    #[test]
    fn grep_ex_supports_case_insensitive_regex_gitignore_and_search_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        write(&root, ".gitignore", "ignored_dir/\n*.log\n").unwrap();
        write(&root, "src/auth.rs", "line1\nfn authProvider() {}\nline3\n").unwrap();
        write(&root, "ignored_dir/skip.rs", "fn authProvider() {}\n").unwrap();
        write(&root, "debug.log", "authProvider\n").unwrap();

        let hits = grep_ex(&root, "", "Auth.*Provider", &GrepOptions {
            case_sensitive: false, regex: Some(true), fixed_strings: false, glob: Some("src/*.rs".into()), context_lines: 1,
        }).unwrap();
        assert_eq!(hits.len(), 3);
        assert_eq!(hits[1].path, "src/auth.rs");
        assert_eq!(hits[1].line, 2);

        // search_files handles both empty and non-empty queries, excluding .gitignore entries
        let all = search_files(&root, "", 20).unwrap();
        assert!(all.contains(&"src/auth.rs".to_string()));
        assert!(!all.iter().any(|p| p.contains("ignored_dir") || p.ends_with(".log")));
        let ranked = search_files(&root, "auth", 10).unwrap();
        assert_eq!(ranked[0], "src/auth.rs");
    }

    #[test]
    fn mutations_recheck_stop_under_lock_and_before_atomic_replace() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        write(&root, "sample", "original").unwrap();
        let (_, lock) = target_lock(&root, "sample", true).unwrap();
        let stopped = || lock.try_lock().is_err();
        let edits = [EditSpec { old_string: "original".into(), new_string: "late".into(), replace_all: false }];
        assert!(write_with_kind(&root, "sample", "late", &stopped).is_err());
        assert!(edit_ex_cancellable(&root, "sample", &edits, &stopped).is_err());
        assert!(delete_file(&root, "sample", &stopped).is_err());
        assert!(move_file(&root, "sample", "new-dir/moved", &stopped).is_err());
        assert!(!root.join("new-dir").exists());

        let temp_written = || fs::read_dir(&root).unwrap().flatten()
            .any(|e| e.file_name().to_string_lossy().ends_with(".tmp"));
        assert!(write_with_kind(&root, "sample", "late", &temp_written).is_err());
        assert!(!temp_written());
        assert!(edit_ex_cancellable(&root, "sample", &edits, &temp_written).is_err());
        assert!(!temp_written());
        assert_eq!(fs::read_to_string(root.join("sample")).unwrap(), "original");
    }

    #[test]
    fn edit_checks_intermediate_byte_size_before_the_next_hunk() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let original = "a".repeat(4096);
        write(&root, "sample", &original).unwrap();
        let block = "字".repeat(342);
        let err = edit_ex(&root, "sample", &[
            EditSpec { old_string: "a".into(), new_string: block.clone(), replace_all: true },
            EditSpec { old_string: block, new_string: "b".into(), replace_all: true },
        ]).unwrap_err();
        assert!(err.to_string().contains("4 MiB"));
        assert_eq!(fs::read_to_string(root.join("sample")).unwrap(), original);
        edit(&root, "sample", "aa", &"b".repeat(2048), true).unwrap();
        assert_eq!(root.join("sample").metadata().unwrap().len(), 4 * 1024 * 1024);
    }

    #[test]
    fn exclusive_rename_preserves_existing_target_and_moves_the_original_file() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let dst = tmp.path().join("target");
        fs::write(&src, "original").unwrap();
        fs::write(&dst, "occupied").unwrap();
        let input = fs::File::open(&src).unwrap();
        let before = input.metadata().unwrap();
        assert_eq!(move_exclusive(&src, &dst).unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&dst).unwrap(), b"occupied");
        assert_eq!(fs::read(&src).unwrap(), b"original");
        let moved = tmp.path().join("moved");
        move_exclusive(&src, &moved).unwrap();
        assert!(!src.exists());
        assert!(matches_copy(&input, &before, &moved).unwrap());

        // Exercise the primitive directly. A directory cannot be hard-linked,
        // and a plain rename would replace an existing empty directory on Unix.
        #[cfg(unix)]
        {
            let first = tmp.path().join("first-dir");
            let second = tmp.path().join("second-dir");
            fs::create_dir(&first).unwrap();
            fs::create_dir(&second).unwrap();
            assert!(move_exclusive(&first, &second).is_err());
            assert!(first.is_dir() && second.is_dir());
            move_exclusive(&first, &tmp.path().join("moved-dir")).unwrap();
        }
    }

    #[test]
    fn cross_device_copy_rejects_replacement_even_with_identical_length_and_mtime() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let dst = tmp.path().join("target");
        let replacement = tmp.path().join("replacement");
        fs::write(&src, "old").unwrap();
        fs::write(&replacement, "new").unwrap();
        let time = src.metadata().unwrap().modified().unwrap();
        fs::File::options().write(true).open(&replacement).unwrap().set_modified(time).unwrap();
        assert_eq!(replacement.metadata().unwrap().modified().unwrap(), time);
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let err = copy_exclusive(&src, &dst, &|| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                assert!(!dst.exists());
                fs::rename(&replacement, &src).unwrap();
            }
            false
        }).unwrap_err();
        assert!(err.to_string().contains("source changed"));
        assert_eq!(fs::read(&src).unwrap(), b"new");
        assert!(!dst.exists());
    }

    #[test]
    #[cfg(unix)]
    fn cross_device_copy_rejects_a_symlink_back_to_the_open_file() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let dst = tmp.path().join("target");
        let saved = tmp.path().join("saved");
        fs::write(&src, "original").unwrap();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let err = copy_exclusive(&src, &dst, &|| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                assert!(!dst.exists());
                fs::rename(&src, &saved).unwrap();
                std::os::unix::fs::symlink(&saved, &src).unwrap();
            }
            false
        }).unwrap_err();
        assert!(err.to_string().contains("source changed"));
        assert_eq!(fs::read_link(&src).unwrap(), saved);
        assert_eq!(fs::read(&src).unwrap(), b"original");
        assert!(!dst.exists());
    }

    #[test]
    fn cross_device_copy_restores_a_replacement_after_the_first_identity_check() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        fs::write(&src, "old").unwrap();
        let input = fs::File::open(&src).unwrap();
        let before = input.metadata().unwrap();
        assert!(matches_copy(&input, &before, &src).unwrap());
        let replacement = tmp.path().join("replacement");
        fs::write(&replacement, "new").unwrap();
        fs::rename(&replacement, &src).unwrap();
        let err = remove_copied_source(&src, &input, &before).unwrap_err();
        assert!(err.to_string().contains("source changed"));
        assert_eq!(fs::read(&src).unwrap(), b"new");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    fn cross_device_copy_rejects_in_place_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let dst = tmp.path().join("target");
        fs::write(&src, "old").unwrap();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let err = copy_exclusive(&src, &dst, &|| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                fs::write(&src, "new").unwrap();
                fs::File::options().write(true).open(&src).unwrap()
                    .set_modified(std::time::UNIX_EPOCH).unwrap();
            }
            false
        }).unwrap_err();
        assert!(err.to_string().contains("source changed"));
        assert_eq!(fs::read(&src).unwrap(), b"new");
        assert!(!dst.exists());
    }

    #[test]
    fn cross_device_copy_does_not_overwrite_dst_created_mid_copy_and_preserves_rollback_on_external_dst_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let dst = tmp.path().join("target");
        fs::write(&src, "from source").unwrap();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let err = copy_exclusive(&src, &dst, &|| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                // External process creates dst after copy completes, before atomic publish
                fs::write(&dst, "external dst").unwrap();
            }
            false
        }).unwrap_err();
        assert!(err.to_string().contains("target"));
        assert_eq!(fs::read(&src).unwrap(), b"from source");
        assert_eq!(fs::read(&dst).unwrap(), b"external dst");
        // No leaked staged temp files
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);

        // Verify rollback_published_destination never deletes a destination modified externally after publish
        let dst2 = tmp.path().join("target2");
        fs::write(&dst2, "initial").unwrap();
        let handle = fs::File::open(&dst2).unwrap();
        let before = handle.metadata().unwrap();
        fs::write(&dst2, "modified externally").unwrap();
        rollback_published_destination(&dst2, &handle, &before).unwrap();
        assert_eq!(fs::read(&dst2).unwrap(), b"modified externally");
    }

    #[test]
    fn cross_device_copy_rejects_in_place_staged_tampering_even_with_same_length() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let dst = tmp.path().join("target");
        fs::write(&src, "good").unwrap();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let err = copy_exclusive(&src, &dst, &|| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                let staged = fs::read_dir(tmp.path()).unwrap().flatten()
                    .find(|e| e.file_name().to_string_lossy().starts_with(".cloudborne-dst-"))
                    .expect("staged temp file")
                    .path();
                // Same-length in-place overwrite of staged temp file must fail SHA-256 verification!
                fs::write(&staged, "evil").unwrap();
            }
            false
        }).unwrap_err();
        assert!(err.to_string().contains("destination changed"));
        assert_eq!(fs::read(&src).unwrap(), b"good");
        assert!(!dst.exists());
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    fn cross_device_copy_preserves_external_file_that_replaces_staged_path() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let dst = tmp.path().join("target");
        let displaced = tmp.path().join("displaced");
        let external = tmp.path().join("external");
        fs::write(&src, "good").unwrap();
        fs::write(&external, "keep external").unwrap();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let replaced_path = std::sync::Mutex::new(None::<PathBuf>);
        let err = copy_exclusive(&src, &dst, &|| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                let staged = fs::read_dir(tmp.path()).unwrap().flatten()
                    .find(|e| e.file_name().to_string_lossy().starts_with(".cloudborne-dst-"))
                    .expect("staged temp file")
                    .path();
                fs::rename(&staged, &displaced).unwrap();
                fs::rename(&external, &staged).unwrap();
                *replaced_path.lock().unwrap() = Some(staged);
            }
            false
        }).unwrap_err();
        assert!(err.to_string().contains("destination changed"));
        assert_eq!(fs::read(&src).unwrap(), b"good");
        assert!(!dst.exists());
        // Cleanup MUST NOT delete the external file that replaced the staged path!
        let staged = replaced_path.into_inner().unwrap().unwrap();
        assert_eq!(fs::read(&staged).unwrap(), b"keep external");
    }

    #[test]
    fn move_cannot_replace_a_destination_created_after_validation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let src = root.join("source");
        let dst = root.join("nested/target");
        fs::write(&src, "source data").unwrap();
        let race = || {
            if dst.parent().unwrap().exists() && !dst.exists() {
                fs::write(&dst, "other data").unwrap();
            }
            false
        };
        assert!(move_file(&root, "source", "nested/target", &race).is_err());
        assert!(copy_exclusive(&src, &dst, &|| false).is_err());
        assert_eq!(fs::read_to_string(&dst).unwrap(), "other data");
        assert_eq!(fs::read_to_string(&src).unwrap(), "source data");
        let copy = root.join("copy");
        let cancel_calls = std::sync::atomic::AtomicUsize::new(0);
        assert!(copy_exclusive(&src, &copy, &|| cancel_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1).is_err());
        assert!(!copy.exists());
        assert!(src.exists());
        assert!(fs::read_dir(&root).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with(".cloudborne-dst-")));
        copy_exclusive(&src, &copy, &|| false).unwrap();
        assert_eq!(fs::read_to_string(copy).unwrap(), "source data");
        assert!(!src.exists());
    }

    #[test]
    fn relaxed_edits_keep_indentation_endings_and_reject_ambiguity() {
        let tmp = tempfile::tempdir().unwrap();
        let work = directory(&tmp.path().to_string_lossy()).unwrap();
        write(&work,"code.rs","before\r\n    alpha  \r\n    beta\r\nafter\r\n").unwrap();
        edit(&work,"code.rs","    alpha\n    beta","    one\n    two",false).unwrap();
        edit(&work,"code.rs","one\ntwo","if ok {\n  work()\n}",false).unwrap();
        assert_eq!(read(&work,"code.rs").unwrap().content,"before\r\n    if ok {\r\n      work()\r\n    }\r\nafter\r\n");
        write(&work,"dup"," x \n y\n  x\n  y\n").unwrap();
        assert!(edit(&work,"dup","x\ny","no",false).unwrap_err().to_string().contains("Multiple"));
        let lines = (1..=30).map(|n|format!("entry{n}")).collect::<Vec<_>>().join("\n");
        write(&work,"lines",&lines).unwrap();
        let err=edit(&work,"lines","entry14 missing","",false).unwrap_err().to_string();
        assert!(err.contains("6: entry6\n") && err.contains("22: entry22\n") && !err.contains("23: entry23"));
        let err = read(&work,"missing").unwrap_err().to_string();
        assert!(err.contains("glob") && err.contains("code.rs"));
    }

    #[test]
    fn edit_ex_applies_multi_hunks_atomically_and_reports_closest_line() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        write(&root, "demo.rs", "alpha\nbeta\ngamma\n").unwrap();
        // Atomic rollback if hunk 2 fails
        let err = edit_ex(&root, "demo.rs", &[
            EditSpec { old_string: "alpha".into(), new_string: "ALPHA".into(), replace_all: false },
            EditSpec { old_string: "beta missing".into(), new_string: "X".into(), replace_all: false },
        ]).unwrap_err();
        assert!(err.to_string().contains("Closest line 2"));
        assert_eq!(read(&root, "demo.rs").unwrap().content, "alpha\nbeta\ngamma\n");
        // Succeeds when all hunks match
        edit_ex(&root, "demo.rs", &[
            EditSpec { old_string: "alpha".into(), new_string: "ALPHA".into(), replace_all: false },
            EditSpec { old_string: "gamma".into(), new_string: "GAMMA".into(), replace_all: false },
        ]).unwrap();
        assert_eq!(read(&root, "demo.rs").unwrap().content, "ALPHA\nbeta\nGAMMA\n");
    }

    #[tokio::test]
    async fn web_fetch_blocks_ssrf_and_exec_streaming_collects_without_panic() {
        let base=reqwest::Url::parse("https://example.org/a").unwrap();
        assert!(redirect_target(&base,"/next",2).is_ok());
        assert!(redirect_target(&base,"/next",3).is_err());
        assert!(redirect_target(&base,"http://example.org/",0).is_err());
        let private=redirect_target(&base,"//127.0.0.1/hidden",1).unwrap();
        assert!(web_fetch(private.as_str(),&NetworkConfig::default()).await.is_err());
        for ip in [
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            IpAddr::V6("fd00::1".parse().unwrap()),
            IpAddr::V6("::ffff:127.0.0.1".parse().unwrap()),
        ] {
            assert!(blocked_ip(ip), "{ip}");
        }
        assert!(!blocked_ip(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))));
        assert!(web_fetch("file:///etc/passwd", &NetworkConfig::default()).await.is_err());
        assert!(web_fetch("http://127.0.0.1:80/", &NetworkConfig::default()).await.is_err());

        // HTML stripping regexes never panic
        let no_script = SCRIPT_RE.replace_all("<script>bad()</script><p>Hello</p>", "");
        let cleaned = HTML_RE.replace_all(&no_script, " ");
        assert_eq!(cleaned.trim(), "Hello");

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let mut streamed = String::new();
        let command = if cfg!(windows) {
            "Write-Output 'hi-out'; [Console]::Error.WriteLine('hi-err')"
        } else {
            "echo hi-out && echo hi-err >&2"
        };
        let res = exec_streaming(&root, command, Some(10), None, |chunk| {
            streamed.push_str(&chunk);
        }).await.unwrap();
        assert_eq!(res.exit_code, 0);
        assert!(res.stdout.contains("hi-out"));
        assert!(res.stderr.contains("hi-err"));
        assert!(streamed.contains("hi-out") && streamed.contains("hi-err"));
    }
}


async fn git(root: &Path, args: &[&str]) -> Result<WorkbenchExecResult> {
    let mut cmd = Command::new("git");
    cmd.args([
        "--no-pager",
        "--literal-pathspecs",
        "-c",
        "core.quotePath=false",
        "-c",
        "color.ui=false",
    ])
    .args(args)
    .env("GIT_TERMINAL_PROMPT", "0")
    .env("GIT_OPTIONAL_LOCKS", "0");
    for var in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
    ] {
        cmd.env_remove(var);
    }
    run(root, cmd, DIFF_LIMIT, 30).await
}
fn checked(out: WorkbenchExecResult) -> Result<String> {
    if out.exit_code != 0 {
        return Err(fail(out.stderr.trim()));
    }
    Ok(out.stdout)
}

#[derive(Debug, Serialize)]
pub struct GitFileDiff {
    pub path: String,
    pub status: String,
    pub additions: usize,
    pub deletions: usize,
    pub diff: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
}
#[derive(Debug, Default, Serialize)]
pub struct GitStatusInfo {
    pub is_git: bool,
    pub branch: Option<String>,
    pub clean: bool,
    pub files: Vec<GitFileDiff>,
    pub summary_diff: String,
    pub staged_count: usize,
    pub unstaged_count: usize,
    pub has_head: bool,
}

pub async fn status(root: &Path) -> Result<GitStatusInfo> {
    let root_clean = strip_windows_verbatim(root.to_owned());
    let root = root_clean.as_path();
    let top = git(root, &["rev-parse", "--show-toplevel"]).await?;
    if top.exit_code != 0 {
        return Ok(GitStatusInfo::default());
    }
    let top = directory(top.stdout.trim_end())?;
    let branch = checked(git(&top, &["branch", "--show-current"]).await?)?;
    let head = git(&top, &["rev-parse", "--verify", "HEAD"])
        .await?
        .exit_code
        == 0;
    let raw = checked(
        git(
            &top,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--untracked-files=all",
                "--",
                &string(root),
            ],
        )
        .await?,
    )?;
    let mut info = GitStatusInfo {
        is_git: true,
        branch: (!branch.trim().is_empty()).then(|| branch.trim().into()),
        clean: raw.is_empty(),
        has_head: head,
        ..Default::default()
    };
    if raw.ends_with("[truncated]") {
        return Err(fail("Too many changes for inspector"));
    }
    for entry in raw.split_terminator('\0') {
        let Some(name) = entry.get(3..) else { continue };
        if sensitive(Path::new(name)) {
            continue;
        }
        let full = top.join(name);
        let Ok(rel) = full.strip_prefix(root) else {
            continue;
        };
        let path = string(rel);
        let status = entry[..2].trim().to_owned();
        let untracked = status == "??";
        let staged = entry.as_bytes().first().is_some_and(|b| *b != b' ' && *b != b'?');
        let unstaged = untracked || entry.as_bytes().get(1).is_some_and(|b| *b != b' ');
        if staged { info.staged_count += 1; }
        if unstaged || untracked { info.unstaged_count += 1; }
        let mut diff = String::new();
        if info.summary_diff.len() < DIFF_LIMIT {
            if status == "??" || (!head && status.contains('A')) {
                if let Ok(file) = read(root, &path) {
                    diff = format!(
                        "--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n",
                        file.content.lines().count()
                    );
                    for line in file.content.lines() {
                        diff.push('+');
                        diff.push_str(line);
                        diff.push('\n');
                    }
                    if file.truncated {
                        diff.push_str("[truncated]\n");
                    }
                }
            } else {
                let mut args = vec!["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
                if head {
                    args.push("HEAD");
                }
                args.extend(["--", name]);
                diff = checked(git(&top, &args).await?)?;
            }
            let limit = DIFF_LIMIT - info.summary_diff.len();
            diff.truncate(diff.floor_char_boundary(limit.min(diff.len())));
            info.summary_diff.push_str(&diff);
        }
        let mut additions = 0;
        let mut deletions = 0;
        let mut hunk = false;
        for l in diff.lines() {
            if l.starts_with("@@") {
                hunk = true;
            }
            if hunk && l.starts_with('+') {
                additions += 1;
            }
            if hunk && l.starts_with('-') {
                deletions += 1;
            }
        }
        info.files.push(GitFileDiff {
            path,
            status,
            additions,
            deletions,
            diff,
            staged,
            unstaged,
            untracked,
        });
    }
    Ok(info)
}

fn validate_git_path(root: &Path, rel: &str) -> Result<String> {
    let p = Path::new(rel);
    if rel.trim().is_empty() || p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_))) || sensitive(p) {
        return Err(fail("Unsafe Git path"));
    }
    let resolved = resolve(root, rel, true)?;
    if let Ok(meta) = resolved.symlink_metadata() {
        if linked(&meta) { return Err(fail("Linked Git path")); }
    }
    Ok(rel.replace('\\', "/"))
}

pub async fn git_stage(root: &Path, paths: Option<&[String]>) -> Result<GitStatusInfo> {
    let root = directory(&string(root))?;
    let mut args = vec!["add", "-A", "--"];
    let mut owned: Vec<String> = paths.unwrap_or(&[]).iter().map(|p| validate_git_path(&root, p)).collect::<Result<_>>()?;
    if paths.is_none() {
        let info = status(&root).await?;
        owned = info.files.iter().filter(|f| !sensitive(Path::new(&f.path))).map(|f| f.path.clone()).collect();
    }
    let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
    if refs.is_empty() { return status(&root).await; }
    args.extend(refs);
    checked(git(&root, &args).await?)?;
    status(&root).await
}

pub async fn git_unstage(root: &Path, paths: Option<&[String]>) -> Result<GitStatusInfo> {
    let root = directory(&string(root))?;
    let info = status(&root).await?;
    let mut args = if info.has_head { vec!["reset", "-q", "HEAD", "--"] } else { vec!["rm", "--cached", "-q", "--"] };
    let mut owned: Vec<String> = paths.unwrap_or(&[]).iter().map(|p| validate_git_path(&root, p)).collect::<Result<_>>()?;
    if paths.is_none() {
        owned = info.files.iter().filter(|f| !sensitive(Path::new(&f.path))).map(|f| f.path.clone()).collect();
    }
    args.extend(owned.iter().map(String::as_str));
    if owned.is_empty() { return status(&root).await; }
    checked(git(&root, &args).await?)?;
    status(&root).await
}

pub async fn git_discard(root: &Path, path: &str) -> Result<GitStatusInfo> {
    let root = directory(&string(root))?;
    let path = validate_git_path(&root, path)?;
    let out = git(&root, &["ls-files", "--error-unmatch", "--", &path]).await?;
    if out.exit_code == 0 {
        let in_head = !git(&root, &["ls-tree", "-r", "--name-only", "HEAD", "--", &path]).await?.stdout.trim().is_empty();
        if in_head {
            checked(git(&root, &["restore", "--source=HEAD", "--staged", "--worktree", "--", &path]).await?)?;
        } else {
            checked(git(&root, &["rm", "-f", "--", &path]).await?)?;
        }
    } else {
        let target = root.join(&path);
        let meta = target.symlink_metadata().map_err(|e| Error::io(&target, e))?;
        if !meta.is_file() || linked(&meta) { return Err(fail("Cannot discard linked or non-file path")); }
        fs::remove_file(target).map_err(|e| Error::Other(e.to_string()))?;
    }
    status(&root).await
}

#[derive(Debug, Serialize)]
pub struct GitCommitResult { pub hash: String, pub branch: Option<String>, pub status: GitStatusInfo }

pub async fn git_commit(root: &Path, message: &str, stage_all: bool) -> Result<GitCommitResult> {
    let root = directory(&string(root))?;
    if message.trim().is_empty() { return Err(fail("Commit message is required")); }
    if stage_all { git_stage(&root, None).await?; }
    let status_before = status(&root).await?;
    if status_before.staged_count == 0 { return Err(fail("No staged changes to commit")); }
    // Verify the full Git index directly so hidden sensitive paths staged externally
    // can never be silently committed alongside visible changes.
    let staged_raw = checked(git(&root, &["diff", "--cached", "--name-only", "-z"]).await?)?;
    if staged_raw.ends_with("[truncated]") {
        return Err(fail("Too many staged changes to verify safely before commit"));
    }
    if staged_raw.split_terminator('\0').any(|p| sensitive(Path::new(p))) {
        return Err(fail("Refusing to commit while a sensitive file is staged in the Git index"));
    }
    checked(git(&root, &["commit", "-m", message]).await?)?;
    let hash = checked(git(&root, &["rev-parse", "--short", "HEAD"]).await?)?.trim().to_owned();
    let status = status(&root).await?;
    Ok(GitCommitResult { hash, branch: status.branch.clone(), status })
}

pub async fn merge_managed_worktree(worktree_path: &str, base_workdir: &str, branch: &str, delete_after: bool) -> Result<(Option<String>, bool)> {
    let worktree = directory(worktree_path)?;
    let base = directory(base_workdir)?;
    let name = worktree.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    if !name.starts_with("cloudborne-") || branch != format!("cloudborne/{name}")
        || checked(git(&worktree, &["branch", "--show-current"]).await?)?.trim() != branch { return Err(fail("Worktree is no longer managed by this session")); }
    if !checked(git(&worktree, &["status", "--porcelain"]).await?)?.is_empty() || !checked(git(&base, &["status", "--porcelain"]).await?)?.is_empty() { return Err(fail("Worktree or base has uncommitted changes")); }
    let target = checked(git(&base, &["branch", "--show-current"]).await?)?.trim().to_owned();
    let merged = git(&base, &["merge", "--no-edit", branch]).await?;
    if merged.exit_code != 0 { let _ = git(&base, &["merge", "--abort"]).await; return Err(fail("Merge failed and was aborted")); }
    if delete_after { remove_managed(worktree_path, branch).await?; checked(git(&base, &["branch", "-d", "--", branch]).await?)?; }
    Ok(((!target.is_empty()).then_some(target), delete_after))
}

#[derive(Debug, Serialize)]
pub struct WorktreeCreated {
    pub worktree_path: String,
    pub branch: String,
    pub base_workdir: String,
}
pub async fn create(root: &Path, label: Option<&str>) -> Result<WorktreeCreated> {
    let root_clean = strip_windows_verbatim(root.to_owned());
    let base = directory(checked(git(&root_clean, &["rev-parse", "--show-toplevel"]).await?)?.trim_end())?;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let slug: String = label
        .unwrap_or("task")
        .chars()
        .take(32)
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let name = format!("cloudborne-{slug}-{}", &suffix[..12]);
    let branch = format!("cloudborne/{name}");
    let dest = base
        .parent()
        .ok_or_else(|| fail("Missing project parent"))?
        .join(name);
    let worktree_path = string(&dest);
    checked(
        git(
            &base,
            &[
                "worktree",
                "add",
                "-b",
                &branch,
                "--",
                &worktree_path,
                "HEAD",
            ],
        )
        .await?,
    )?;
    Ok(WorktreeCreated {
        worktree_path,
        branch,
        base_workdir: string(&base),
    })
}
pub(crate) async fn remove_managed(path: &str, branch: &str) -> Result<()> {
    let root = directory(path)?;
    let name = root.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    if !name.starts_with("cloudborne-") || branch != format!("cloudborne/{name}")
        || checked(git(&root, &["branch", "--show-current"]).await?)?.trim_end() != branch
    {
        return Err(fail("Worktree is no longer managed by this session"));
    }
    remove(&root).await
}

pub async fn remove(root: &Path) -> Result<()> {
    let root_clean = strip_windows_verbatim(root.to_owned());
    let root = root_clean.as_path();
    let marker = root.join(".git");
    if !marker.is_file() || marker.is_symlink() {
        return Err(fail("Expected a linked Git worktree"));
    }
    let common = checked(
        git(
            root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .await?,
    )?;
    let common = directory(common.trim_end())?;
    let base = common.parent().ok_or_else(|| fail("Missing repository"))?;
    if root == base
        || !checked(git(root, &["status", "--porcelain", "--ignored"]).await?)?.is_empty()
    {
        return Err(fail(
            "Cannot remove the main checkout or a worktree containing local changes",
        ));
    }
    checked(git(base, &["worktree", "remove", "--", &string(root)]).await?)?;
    Ok(())
}

pub async fn pick() -> Result<Option<String>> {
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("osascript");
    #[cfg(target_os = "macos")]
    cmd.args([
        "-e",
        "try\nPOSIX path of (choose folder)\non error number -128\nreturn \"\"\nend try",
    ]);
    #[cfg(windows)]
    let mut cmd = Command::new("powershell.exe");
    #[cfg(windows)]
    cmd.args(["-STA","-NoProfile","-EncodedCommand",&crate::install::encoded("[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; if($d.ShowDialog() -eq 'OK'){$d.SelectedPath}")]);
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut cmd = Command::new("zenity");
    #[cfg(not(any(windows, target_os = "macos")))]
    cmd.args(["--file-selection", "--directory"]);
    let out = cmd
        .output()
        .await
        .map_err(|e| Error::Other(e.to_string()))?;
    if !out.status.success() {
        if cfg!(target_os = "linux") && out.status.code() == Some(1) {
            return Ok(None);
        }
        return Err(fail("Folder picker failed"));
    }
    let path = String::from_utf8_lossy(&out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    Ok((!path.is_empty()).then_some(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strips_windows_verbatim_prefixes_for_git_cli() {
        assert_eq!(
            strip_windows_verbatim(PathBuf::from(r"\\?\C:\Users\runneradmin\Temp\repo")),
            PathBuf::from(r"C:\Users\runneradmin\Temp\repo")
        );
        assert_eq!(
            strip_windows_verbatim(PathBuf::from(r"\\?\UNC\srv\share\repo")),
            PathBuf::from(r"\\srv\share\repo")
        );
    }
    #[test]
    fn parallel_edits_keep_every_field_across_path_aliases() {
        const FIELDS: usize = 24;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let nested = root.join("nested");
        let contents = |value: &str| (0..FIELDS).map(|i| format!("field{i}={value}\n")).collect::<String>();
        write(&root, "nested/data", &contents("old")).unwrap();
        let start = std::sync::Barrier::new(FIELDS);
        std::thread::scope(|scope| {
            for i in 0..FIELDS {
                let start = &start;
                let (base, rel) = if i % 2 == 0 { (&root, "nested/./data") } else { (&nested, "data") };
                scope.spawn(move || {
                    start.wait();
                    edit(base, rel, &format!("field{i}=old"), &format!("field{i}=new"), false).unwrap();
                });
            }
        });
        assert_eq!(read(&root, "nested/data").unwrap().content, contents("new"));
    }

    #[test]
    fn read_windows_are_inclusive_and_edits_preserve_nonmatching_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let original = "alpha\r\n猫\r\nalpha\r\n";
        write(&root, "a", original).unwrap();
        let full = read_lines(&root, "a", None, None).unwrap();
        assert_eq!(full.content, original);
        assert_eq!((full.total_lines, full.start_line, full.end_line), (3, 1, 3));
        let range = read_lines(&root, "a", Some(2), Some(9)).unwrap();
        assert_eq!(range.content, "猫\r\nalpha");
        assert_eq!((range.start_line, range.end_line), (2, 3));
        assert_eq!(read_lines(&root, "a", None, Some(1)).unwrap().content, "alpha");
        for (first, last) in [(0, 2), (3, 2), (4, 5)] {
            assert!(read_lines(&root, "a", Some(first), Some(last)).is_err());
        }
        for old in ["", "missing", "alpha"] {
            assert!(edit(&root, "a", old, "new", false).is_err());
            assert_eq!(fs::read_to_string(root.join("a")).unwrap(), original);
        }
        edit(&root, "a", "猫", "", false).unwrap();
        edit(&root, "a", "alpha", "new", true).unwrap();
        assert_eq!(fs::read_to_string(root.join("a")).unwrap(), "new\r\n\r\nnew\r\n");
        write(&root, "a", "aaa").unwrap();
        assert!(edit(&root, "a", "aa", "b", false).is_err());
    }

    #[test]
    fn windows_reach_past_preview_and_edits_never_write_partial_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let content = format!("begin\n{}\nlast\n", "字".repeat(2 * 1024 * 1024));
        write(&root, "big", &content).unwrap();
        let last = read_lines(&root, "big", Some(3), None).unwrap();
        assert_eq!((last.content.as_str(), last.total_lines), ("last", 3));
        assert!(!last.truncated);
        let preview = read_lines(&root, "big", None, None).unwrap();
        assert!(preview.truncated && preview.content.len() <= FILE_LIMIT);
        assert_eq!((preview.total_lines, preview.end_line), (3, 2));
        assert!(edit(&root, "big", "begin", "changed", true).is_err());
        assert_eq!(fs::read_to_string(root.join("big")).unwrap(), content);
        assert!(grep(&root, "", "begin", false).unwrap().is_empty());
    }

    #[test]
    fn recursive_search_filters_before_open_and_uses_project_relative_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        for path in ["lib/a.rs", "lib/sub/猫.rs", "lib/sub/ab.rs", "main.rs"] {
            write(&root, path, "start\nA.*[B]\n").unwrap();
        }
        for name in ["node_modules", "target", "dist", ".next", ".cloudborne-desktop", ".GiT"] {
            let dir = root.join("lib").join(name);
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("a.rs"), "A.*[B]").unwrap();
            assert!(grep(&root, &format!("lib/{name}"), "A", false).is_err());
        }
        fs::write(root.join("null_byte.bin"), b"A.*[B]\0").unwrap();
        fs::write(root.join("invalid_utf8.bin"), b"A.*[B]\xff").unwrap();
        assert_eq!(glob(&root, "lib", "**/?.rs").unwrap(), ["lib/a.rs", "lib/sub/猫.rs"]);
        assert_eq!(glob(&root, "", "lib/*/*.rs").unwrap(), ["lib/sub/ab.rs", "lib/sub/猫.rs"]);
        assert_eq!(glob(&root, "", "*.rs").unwrap().len(), 4);
        assert!(grep(&root, "", "a.*[b]", true).unwrap().is_empty());
        let hits = grep(&root, "", "a.*[b]", false).unwrap();
        assert_eq!(hits.len(), 4);
        assert!(hits.iter().all(|h| h.line == 2 && h.text == "A.*[B]" && h.path.ends_with(".rs")));
        assert_eq!(grep(&root, "lib", ".*", true).unwrap().len(), 3);
        for path in ["../escape", ".git", ".cloudborne-desktop", "nested/.ENV.test", "keys"] {
            assert!(glob(&root, path, "**").is_err());
            assert!(grep(&root, path, "start", false).is_err());
            assert!(read_lines(&root, path, None, None).is_err());
            assert!(edit(&root, path, "start", "new", true).is_err());
        }
        for pat in ["", "../**", "/**", ".git/*", r"..\**"] {
            assert!(glob(&root, "", pat).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn search_and_edit_never_follow_files_or_linked_directories() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap().join("project");
        fs::create_dir(&root).unwrap();
        let outside = tmp.path().join("file");
        fs::write(&outside, "outside").unwrap();
        symlink(&outside, root.join("alias")).unwrap();
        symlink(tmp.path(), root.join("dir")).unwrap();
        assert!(glob(&root, "", "**").unwrap().is_empty());
        assert!(grep(&root, "", "outside", true).unwrap().is_empty());
        assert!(glob(&root, "dir", "*").is_err());
        assert!(grep(&root, "dir", "outside", true).is_err());
        for path in ["alias", "dir/file"] {
            assert!(read_lines(&root, path, None, None).is_err());
            assert!(edit(&root, path, "outside", "new", true).is_err());
        }
        assert_eq!(fs::read_to_string(outside).unwrap(), "outside");
    }

    #[test]
    fn search_limits_are_sorted_and_count_characters() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        for i in (0..205).rev() {
            fs::write(root.join(format!("{i:03}")), "字".repeat(250)).unwrap();
        }
        let paths = glob(&root, "", "*").unwrap();
        assert_eq!(paths.len(), 200);
        assert_eq!((&paths[0][..], &paths[199][..]), ("000", "199"));
        let hits = grep(&root, "", "字", false).unwrap();
        assert_eq!(hits.len(), 100);
        assert!(hits.iter().all(|h| h.text.chars().count() == 240));
    }

    #[test]
    fn file_checks_and_truncation() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path().canonicalize().unwrap();
        write(&h, "src/a.txt", "你好").unwrap();
        assert_eq!(write_with_kind(&h, "src/b.txt", "start", &|| false).unwrap(), "add");
        assert_eq!(write_with_kind(&h, "src/b.txt", "new", &|| false).unwrap(), "update");
        assert!(list(&h, "").unwrap()[0].is_dir);
        assert_eq!(read(&h, "src/a.txt").unwrap().content, "你好");
        let native = Path::new("src").join("a.txt");
        let entry = &list(&h, "src").unwrap()[0];
        assert_eq!(entry.rel_path, "src/a.txt");
        assert_eq!(read(&h, &string(&native)).unwrap().rel_path, entry.rel_path);
        assert_eq!(read(&h, "./src/a.txt").unwrap().rel_path, entry.rel_path);
        assert!(write(&h, "../escape", "x").is_err());
        assert!(write(&h, ".git/config", "x").is_err());
        assert!(read(&h, &string(&h.join("src/a.txt"))).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(h.parent().unwrap(), h.join("out")).unwrap();
            assert!(write(&h, "out/escape", "x").is_err());
        }
        write(&h, "large", &"大".repeat(FILE_LIMIT)).unwrap();
        let file = read(&h, "large").unwrap();
        assert!(file.truncated && file.content.len() <= FILE_LIMIT);
    }
    #[tokio::test]
    async fn sensitive_tracked_and_untracked_changes_never_reach_diff() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path().canonicalize().unwrap();
        checked(git(&h, &["init", "-b", "main"]).await.unwrap()).unwrap();
        let private = h.join(".cloudborne-desktop");
        fs::create_dir(&private).unwrap();
        fs::write(private.join("tracked.txt"), "before").unwrap();
        checked(git(&h, &["add", "."]).await.unwrap()).unwrap();
        checked(git(&h, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
            "-c", "commit.gpgsign=false", "commit", "-m", "initial"]).await.unwrap()).unwrap();
        fs::write(private.join("tracked.txt"), "hidden change").unwrap();
        fs::write(private.join("untracked.txt"), "hidden addition").unwrap();
        let dirty = status(&h).await.unwrap();
        assert!(!dirty.clean);
        assert!(dirty.files.is_empty() && dirty.summary_diff.is_empty());
        write(&h, "public.txt", "visible").unwrap();
        let mixed = status(&h).await.unwrap();
        assert_eq!(mixed.files.len(), 1);
        assert!(mixed.summary_diff.contains("visible"));
        assert!(!mixed.summary_diff.contains("hidden") && !mixed.summary_diff.contains(".cloudborne-desktop"));
    }

    #[tokio::test]
    async fn staged_and_untracked_diff_and_clean_worktree_removal() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("repo");
        fs::create_dir(&dir).unwrap();
        let h = dir.canonicalize().unwrap();
        assert!(!status(&h).await.unwrap().is_git);
        checked(git(&h, &["init", "-b", "main"]).await.unwrap()).unwrap();
        write(&h, "a file", "a\n").unwrap();
        checked(git(&h, &["add", "."]).await.unwrap()).unwrap();
        checked(
            git(
                &h,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "-m",
                    "initial",
                ],
            )
            .await
            .unwrap(),
        )
        .unwrap();
        let tree = create(&h, Some("test / &")).await.unwrap();
        let path = directory(&tree.worktree_path).unwrap();
        let clean = status(&path).await.unwrap();
        assert!(clean.clean);
        assert_eq!(clean.branch.as_deref(), Some(tree.branch.as_str()));
        write(&path, "a file", "b\nc\n").unwrap();
        checked(git(&path, &["add", "."]).await.unwrap()).unwrap();
        write(&path, "other", "xyz\n").unwrap();
        let dirty = status(&path).await.unwrap();
        assert_eq!(dirty.files.len(), 2);
        assert_eq!((dirty.files[0].additions, dirty.files[0].deletions), (2, 1));
        assert!(dirty.summary_diff.contains("+xyz"));
        assert!(remove(&path).await.is_err());
        assert!(remove(&h).await.is_err());
        assert!(status(&h).await.unwrap().clean);
        let tree = create(&h, None).await.unwrap();
        let path = directory(&tree.worktree_path).unwrap();
        remove(&path).await.unwrap();
        assert!(!path.exists());
    }

    async fn git_test_repo() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo"); fs::create_dir(&root).unwrap(); let root = directory(&string(&root)).unwrap();
        checked(git(&root, &["init", "-b", "main"]).await.unwrap()).unwrap();
        checked(git(&root, &["config", "user.name", "Test"]).await.unwrap()).unwrap();
        checked(git(&root, &["config", "user.email", "test@example.invalid"]).await.unwrap()).unwrap();
        checked(git(&root, &["config", "commit.gpgsign", "false"]).await.unwrap()).unwrap();
        fs::write(root.join("tracked.txt"), "one\n").unwrap();
        checked(git(&root, &["add", "."]).await.unwrap()).unwrap();
        checked(git(&root, &["commit", "-m", "initial"]).await.unwrap()).unwrap();
        (tmp, root)
    }

    #[tokio::test]
    async fn git_mutations_cover_untracked_deleted_sensitive_and_unborn_cases() {
        let (_tmp, root) = git_test_repo().await;
        fs::write(root.join("new.txt"), "new").unwrap(); fs::write(root.join(".env.local"), "secret").unwrap();
        let before = status(&root).await.unwrap(); let new = before.files.iter().find(|f| f.path == "new.txt").unwrap(); assert!(new.untracked && new.unstaged);
        git_stage(&root, None).await.unwrap(); assert!(status(&root).await.unwrap().files.iter().any(|f| f.path == "new.txt" && f.staged)); assert!(!git_stage(&root, Some(&[".env.local".into()])).await.is_ok());
        git_unstage(&root, Some(&["new.txt".into()])).await.unwrap(); fs::remove_file(root.join("tracked.txt")).unwrap(); git_stage(&root, Some(&["tracked.txt".into()])).await.unwrap(); assert!(git_commit(&root, "delete", false).await.is_ok());
        let unborn = tempfile::tempdir().unwrap();
        let unborn_root = directory(&string(unborn.path())).unwrap();
        checked(git(&unborn_root, &["init", "-b", "main"]).await.unwrap()).unwrap();
        fs::write(unborn_root.join("new.txt"), "new").unwrap();
        git_stage(&unborn_root, None).await.unwrap();
        git_unstage(&unborn_root, Some(&["new.txt".into()])).await.unwrap();
        let unborn_status = status(&unborn_root).await.unwrap();
        assert_eq!(unborn_status.staged_count, 0);
        assert!(unborn_root.join("new.txt").exists());
    }

    #[tokio::test]
    async fn git_commit_refuses_when_sensitive_file_is_already_staged_in_index() {
        let (_tmp, root) = git_test_repo().await;
        let head_before = checked(git(&root, &["rev-parse", "HEAD"]).await.unwrap()).unwrap();
        fs::write(root.join(".env"), "TOKEN=top-secret\n").unwrap();
        fs::write(root.join("normal.txt"), "hello\n").unwrap();
        // Simulate an external `git add .env` putting a sensitive file into the index.
        checked(git(&root, &["add", "--", ".env"]).await.unwrap()).unwrap();
        git_stage(&root, Some(&["normal.txt".into()])).await.unwrap();
        for stage_all in [false, true] {
            let err = git_commit(&root, "should block", stage_all).await.unwrap_err();
            assert!(err.to_string().contains("sensitive"), "{err}");
        }
        let head_after = checked(git(&root, &["rev-parse", "HEAD"]).await.unwrap()).unwrap();
        assert_eq!(head_before, head_after);
        // Once the sensitive file is unstaged externally, committing normal.txt succeeds.
        checked(git(&root, &["reset", "-q", "HEAD", "--", ".env"]).await.unwrap()).unwrap();
        let committed = git_commit(&root, "safe commit", false).await.unwrap();
        assert!(!committed.hash.is_empty());
        assert_ne!(checked(git(&root, &["rev-parse", "HEAD"]).await.unwrap()).unwrap(), head_before);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn git_discard_rejects_symlinks_and_discards_files() {
        let (_tmp, root) = git_test_repo().await;
        fs::write(root.join("tracked.txt"), "changed").unwrap(); git_discard(&root, "tracked.txt").await.unwrap(); assert_eq!(fs::read_to_string(root.join("tracked.txt")).unwrap(), "one\n");
        fs::write(root.join("new.txt"), "new").unwrap(); git_discard(&root, "new.txt").await.unwrap(); assert!(!root.join("new.txt").exists());
        std::os::unix::fs::symlink(root.join("tracked.txt"), root.join("link.txt")).unwrap(); assert!(git_discard(&root, "link.txt").await.is_err()); assert!(root.join("link.txt").exists());
    }

    #[tokio::test]
    async fn managed_worktree_merge_cleans_up_and_aborts_conflicts() {
        let (_tmp, root) = git_test_repo().await;
        let tree = create(&root, Some("merge")).await.unwrap();
        let worktree = directory(&tree.worktree_path).unwrap();
        fs::write(worktree.join("merged.txt"), "merged\n").unwrap();
        checked(git(&worktree, &["add", "-A", "--", "merged.txt"]).await.unwrap()).unwrap();
        checked(git(&worktree, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "merge"]).await.unwrap()).unwrap();
        let (target, removed) = merge_managed_worktree(&tree.worktree_path, &tree.base_workdir, &tree.branch, true).await.unwrap();
        assert_eq!(target.as_deref(), Some("main")); assert!(removed); assert!(!worktree.exists()); assert!(git(&root, &["show-ref", "--verify", &format!("refs/heads/{}", tree.branch)]).await.unwrap().exit_code != 0); assert!(root.join("merged.txt").exists());

        let tree = create(&root, Some("dirty")).await.unwrap(); let dirty = directory(&tree.worktree_path).unwrap(); fs::write(dirty.join("dirty.txt"), "dirty").unwrap();
        assert!(merge_managed_worktree(&tree.worktree_path, &tree.base_workdir, &tree.branch, false).await.is_err()); fs::remove_file(dirty.join("dirty.txt")).unwrap(); remove(&dirty).await.unwrap();

        let tree = create(&root, Some("conflict")).await.unwrap(); let conflict = directory(&tree.worktree_path).unwrap();
        fs::write(root.join("tracked.txt"), "base change\n").unwrap(); checked(git(&root, &["add", "-A", "--", "tracked.txt"]).await.unwrap()).unwrap(); checked(git(&root, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base"]).await.unwrap()).unwrap();
        fs::write(conflict.join("tracked.txt"), "worktree change\n").unwrap(); checked(git(&conflict, &["add", "-A", "--", "tracked.txt"]).await.unwrap()).unwrap(); checked(git(&conflict, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "worktree"]).await.unwrap()).unwrap();
        assert!(merge_managed_worktree(&tree.worktree_path, &tree.base_workdir, &tree.branch, false).await.is_err()); assert!(git(&root, &["status", "--porcelain"]).await.unwrap().stdout.is_empty()); assert!(git(&root, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).await.unwrap().exit_code != 0); remove(&conflict).await.unwrap();
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn bounded_both_streams_and_exit_status() {
        let tmp = tempfile::tempdir().unwrap();
        let out = exec(tmp.path(), "yes x | head -c 200000; echo err >&2; exit 7")
            .await
            .unwrap();
        assert_eq!(out.exit_code, 7);
        assert!(out.stdout.ends_with("[truncated]") && out.stdout.len() <= OUTPUT_LIMIT + 20);
        assert_eq!(out.stderr.trim(), "err");
    }
}
