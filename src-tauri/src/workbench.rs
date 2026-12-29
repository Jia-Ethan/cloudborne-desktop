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
const OUTPUT_LIMIT: usize = 128 * 1024;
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
        name.starts_with(".env")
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

fn linked(meta: &fs::Metadata) -> bool {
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
    check_agent_path(rel)?;
    let path = resolve(root, rel, false)?;
    let mut entries = vec![];
    for e in fs::read_dir(&path).map_err(|e| Error::io(&path, e))? {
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
    write_with_kind(root, rel, content).map(|_| ())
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

fn with_two_target_locks<T>(root: &Path, from: &str, to: &str, op: impl FnOnce() -> Result<T>) -> Result<T> {
    let (from_key, from_lock) = target_lock(root, from, false)?;
    let (to_key, to_lock) = target_lock(root, to, true)?;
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

pub(crate) fn write_with_kind(root: &Path, rel: &str, content: &str) -> Result<&'static str> {
    check_agent_path(rel)?;
    with_target_lock(root, rel, || write_locked(root, rel, content))
}

fn write_locked(root: &Path, rel: &str, content: &str) -> Result<&'static str> {
    let p = resolve(root, rel, true)?;
    let exists = p.exists();
    if p == root || (exists && !p.is_file()) {
        return Err(fail("Expected a regular file"));
    }
    fsx::write_atomic(&p, content)?;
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
pub(crate) fn read_lines(
    root: &Path,
    rel: &str,
    start: Option<usize>,
    end: Option<usize>,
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

pub(crate) fn edit(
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
    let Ok(text) = fs::read_to_string(root.join(".gitignore")) else { return IgnoreRules(vec![]) };
    IgnoreRules(text.lines().map(str::trim).filter(|line| !line.is_empty() && !line.starts_with('#')).filter_map(|pattern| {
        if pattern.starts_with('!') { return None; }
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

// list resolves every directory (including an explicit search base) and
// excludes links and special files. Re-resolve each grep file before opening.
fn visit_files(
    root: &Path,
    rel: &str,
    mut visit: impl FnMut(&WorkbenchFileEntry) -> bool,
) -> Result<()> {
    check_agent_path(rel)?;
    if Path::new(rel).iter().any(|part| skipped(&part.to_string_lossy())) {
        return Err(fail("Excluded search directory"));
    }
    let rules = load_gitignore(root);
    let mut pending = list(root, rel)?;
    pending.reverse();
    while let Some(entry) = pending.pop() {
        if sensitive(Path::new(&entry.name)) || skipped(&entry.name) {
            continue;
        }
        if ignored_by_gitignore(&rules, &entry.rel_path) {
            continue;
        }
        if entry.is_dir {
            if let Ok(children) = list(root, &entry.rel_path) {
                pending.extend(children.into_iter().rev());
            }
        } else if !visit(&entry) {
            break;
        }
    }
    Ok(())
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

pub(crate) fn glob(root: &Path, rel: &str, pattern: &str) -> Result<Vec<String>> {
    if pattern.is_empty() || pattern.starts_with('/') || pattern.contains(['\\', ':'])
        || pattern.split('/').any(|part| part == "..") || sensitive(Path::new(pattern))
    {
        return Err(fail("Expected a relative project glob"));
    }
    let parts: Vec<_> = pattern.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    check_agent_path(rel)?;
    let base = resolve(root, rel, false)?;
    let mut found = std::collections::BTreeSet::new();
    visit_files(root, rel, |entry| {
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
    visit_files(root, rel, |entry| {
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
    pub regex: bool,
    pub fixed_strings: bool,
    pub glob: Option<String>,
    pub context_lines: usize,
}

pub fn grep_ex(root: &Path, rel: &str, query: &str, options: &GrepOptions) -> Result<Vec<SearchHit>> {
    if query.is_empty() { return Err(fail("Expected a non-empty search query")); }
    let context = options.context_lines.min(5);
    let regex_mode = options.regex || !options.fixed_strings;
    let pattern = if regex_mode && !options.fixed_strings {
        RegexBuilder::new(query).case_insensitive(!options.case_sensitive).build().ok()
    } else { None };
    let needle = query.to_owned();
    let mut hits = Vec::new();
    visit_files(root, rel, |entry| {
        if entry.size > FILE_LIMIT as u64 || options.glob.as_deref().is_some_and(|g| !wildcard(&g.chars().collect::<Vec<_>>(), &entry.rel_path.chars().collect::<Vec<_>>(), '*', |a,b| *a=='?' || a==b)) { return true; }
        let Ok(file) = read(root, &entry.rel_path) else { return true };
        let lines: Vec<_> = file.content.lines().collect();
        for (index, line) in lines.iter().enumerate() {
            let matched = if let Some(re) = &pattern {
                re.is_match(line)
            } else if options.case_sensitive { line.contains(&needle) } else { line.to_lowercase().contains(&needle.to_lowercase()) };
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
    visit_files(root, "", |entry| {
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

pub fn is_directory(path: &str) -> Result<bool> {
    let p = Path::new(path);
    if !p.is_absolute() { return Ok(false); }
    let Ok(meta) = fs::symlink_metadata(p) else { return Ok(false) };
    Ok(meta.is_dir() && !linked(&meta))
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

pub async fn web_fetch(url: &str, network: &NetworkConfig) -> Result<String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| fail("Invalid URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") { return Err(fail("Only HTTP and HTTPS URLs are allowed")); }
    let host = parsed.host_str().ok_or_else(|| fail("URL has no host"))?.to_owned();
    let port = parsed.port_or_known_default().ok_or_else(|| fail("URL has no port"))?;
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port)).await.map_err(|_| fail("Could not resolve URL host"))?.collect();
    if addrs.is_empty() || addrs.iter().any(|addr| blocked_ip(addr.ip())) { return Err(fail("URL resolves to a private or local address")); }
    let mut builder = network.builder()?.redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(15));
    if network.mode == NetworkMode::Direct {
        for addr in &addrs { builder = builder.resolve(&host, *addr); }
    }
    let client = builder.build().map_err(|e| fail(&e.to_string()))?;
    let response = client.get(parsed).send().await.map_err(|e| fail(&e.to_string()))?;
    if response.status().is_redirection() { return Err(fail("Redirects are not allowed")); }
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

pub fn edit_ex(root: &Path, rel: &str, edits: &[EditSpec]) -> Result<()> {
    check_agent_path(rel)?;
    if edits.is_empty() { return Err(fail("At least one edit is required")); }
    with_target_lock(root, rel, || {
        let file = read_limited(root, rel, 4 * 1024 * 1024)?;
        if file.truncated { return Err(fail("Cannot safely edit a file larger than 4 MiB")); }
        let mut content = file.content;
        for edit in edits {
            if edit.old_string.is_empty() { return Err(fail("old_string must not be empty")); }
            let count = content.char_indices().filter(|(index, _)| content[*index..].starts_with(&edit.old_string)).count();
            if count == 0 {
                let hint = content.lines().enumerate().find(|(_, line)| line.contains(edit.old_string.split_whitespace().next().unwrap_or(""))).map(|(i, line)| format!(" Closest line {}: {}", i + 1, line.chars().take(160).collect::<String>())).unwrap_or_default();
                return Err(fail(&format!("old_string was not found.{hint}")));
            }
            if count > 1 && !edit.replace_all { return Err(fail("Multiple matches. Supply more context or set replace_all")); }
            content = if edit.replace_all { content.replace(&edit.old_string, &edit.new_string) } else { content.replacen(&edit.old_string, &edit.new_string, 1) };
        }
        if content.len() > 4 * 1024 * 1024 { return Err(fail("Edited file exceeds 4 MiB")); }
        write_locked(root, rel, &content).map(|_| ())
    })
}

pub fn delete_file(root: &Path, rel: &str) -> Result<()> {
    check_agent_path(rel)?;
    with_target_lock(root, rel, || {
        let p = resolve(root, rel, false)?;
        let meta = fs::symlink_metadata(&p).map_err(|e| Error::io(&p, e))?;
        if linked(&meta) || !meta.is_file() { return Err(fail("Expected a regular file")); }
        fs::remove_file(&p).map_err(|e| Error::io(&p, e))
    })
}

pub fn move_file(root: &Path, from: &str, to: &str) -> Result<()> {
    check_agent_path(from)?; check_agent_path(to)?;
    with_two_target_locks(root, from, to, || {
        let src = resolve(root, from, false)?;
        let dst = resolve(root, to, true)?;
        let meta = fs::symlink_metadata(&src).map_err(|e| Error::io(&src, e))?;
        if linked(&meta) || !meta.is_file() || dst == root { return Err(fail("Expected regular files")); }
        if dst.exists() { return Err(fail("Destination already exists")); }
        if let Some(parent) = dst.parent() { fs::create_dir_all(parent).map_err(|e| Error::io(parent, e))?; }
        fs::rename(src, dst).map_err(|e| Error::Other(e.to_string()))
    })
}

#[derive(Serialize, Debug)]
pub struct WorkbenchExecResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
}

pub async fn exec_streaming(
    root: &Path,
    command: &str,
    timeout_secs: Option<u64>,
    cwd: Option<&str>,
    mut on_output: impl FnMut(String) + Send,
) -> Result<WorkbenchExecResult> {
    let timeout = timeout_secs.unwrap_or(180).clamp(5, 600);
    let base = cwd.map(|rel| resolve(root, rel, false)).transpose()?.unwrap_or_else(|| root.to_owned());
    let mut child = {
        #[cfg(windows)]
        let mut cmd = { let mut c = Command::new("powershell.exe"); c.args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &crate::install::encoded(command)]); c };
        #[cfg(not(windows))]
        let mut cmd = { let mut c = Command::new("/bin/sh"); c.args(["-c", command]); c };
        cmd.current_dir(&base).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        #[cfg(unix)] cmd.process_group(0);
        #[cfg(windows)] { use std::os::windows::process::CommandExt; cmd.creation_flags(0x08000000); }
        apply_path(&mut cmd).await;
        cmd.spawn().map_err(|e| Error::io(&base, e))?
    };
    let start = Instant::now();
    let mut group = ProcessGroup(child.id());
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let mut out = String::new();
    let mut err = String::new();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(bool, String)>();
    let tx_out = tx.clone();
    let collect = async move {
        let mut reader = tokio::io::BufReader::new(stdout);
        let mut buf = vec![0u8; 8192];
        loop { let n = reader.read(&mut buf).await?; if n == 0 { break; } let chunk = String::from_utf8_lossy(&buf[..n]).into_owned(); let _ = tx_out.send((false, chunk)); }
        Ok::<(), std::io::Error>(())
    };
    let collect_err = async move {
        let mut reader = tokio::io::BufReader::new(stderr);
        let mut buf = vec![0u8; 8192];
        loop { let n = reader.read(&mut buf).await?; if n == 0 { break; } let chunk = String::from_utf8_lossy(&buf[..n]).into_owned(); let _ = tx.send((true, chunk)); }
        Ok::<(), std::io::Error>(())
    };
    let wait = child.wait();
    tokio::pin!(wait);
    tokio::pin!(collect);
    tokio::pin!(collect_err);
    let mut exit_code = 0;
    let result = tokio::time::timeout(Duration::from_secs(timeout), async {
        let mut wait_done = false;
        let mut out_done = false;
        let mut err_done = false;
        loop {
            tokio::select! {
                result = &mut wait, if !wait_done => { exit_code = result.map_err(|e| Error::io(&base, e))?.code().unwrap_or(-1); wait_done = true; }
                result = &mut collect, if !out_done => { result.map_err(|e| Error::io(&base, e))?; out_done = true; }
                result = &mut collect_err, if !err_done => { result.map_err(|e| Error::io(&base, e))?; err_done = true; }
                Some((is_err, chunk)) = rx.recv() => {
                    let target = if is_err { &mut err } else { &mut out };
                    let remaining = OUTPUT_LIMIT.saturating_sub(target.len());
                    if remaining > 0 {
                        let end = chunk.floor_char_boundary(remaining.min(chunk.len()));
                        target.push_str(&chunk[..end]);
                        on_output(chunk[..end].to_owned());
                    }
                }
                else => break,
            }
            if wait_done && out_done && err_done {
                while let Ok((is_err, chunk)) = rx.try_recv() {
                    let target = if is_err { &mut err } else { &mut out };
                    let remaining = OUTPUT_LIMIT.saturating_sub(target.len());
                    if remaining > 0 {
                        let end = chunk.floor_char_boundary(remaining.min(chunk.len()));
                        target.push_str(&chunk[..end]);
                        on_output(chunk[..end].to_owned());
                    }
                }
                break;
            }
        }
        Ok::<(), Error>(())
    }).await;
    if result.is_err() { drop(group); return Err(fail("Command timed out")); }
    result.map_err(|_| fail("Command timed out"))??;
    group.0 = None;
    Ok(WorkbenchExecResult { exit_code, stdout: out, stderr: err, duration_ms: start.elapsed().as_millis() as u64 })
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
    let mut cmd = Command::new("powershell.exe");
    #[cfg(windows)]
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        &crate::install::encoded(command),
    ]);
    #[cfg(not(windows))]
    let mut cmd = Command::new("/bin/sh");
    #[cfg(not(windows))]
    cmd.args(["-c", command]);
    apply_path(&mut cmd).await;
    run(root, cmd, OUTPUT_LIMIT, 180).await
}

/// Conservative shell-free allowlist used for harmless workspace inspection.
/// Anything that could compose commands or mutate state must use confirmation.
pub fn is_safe_readonly_command(command: &str) -> bool {
    if command.is_empty() || command.chars().any(|c| matches!(c, ';' | '&' | '|' | '`' | '$' | '>' | '<' | '\n' | '\r')) { return false; }
    let parts: Vec<&str> = command.split_whitespace().collect();
    let Some(program) = parts.first().map(|s| s.rsplit('/').next().unwrap_or(s)) else { return false };
    let allowed = ["pwd", "ls", "head", "tail", "cat", "rg", "grep", "wc", "find", "git", "which", "where"];
    if !allowed.iter().any(|p| *p == program) { return false; }
    if parts.iter().any(|p| matches!(*p, "-exec" | "-execdir" | "-ok" | "-okdir" | "-delete" | "-fprint" | "-fls")) { return false; }
    if program == "find" && parts.iter().any(|p| p == &"-L" || (p.starts_with('-') && !matches!(*p, "-H" | "-P" | "-name" | "-iname" | "-path" | "-type" | "-maxdepth" | "-mindepth" | "-print"))) { return false; }
    if program == "rg" && parts.iter().any(|p| p == &"--pre" || p.starts_with("--pre=" ) || p == &"--pre-glob" || p.starts_with("--pre-glob=")) { return false; }
    if program == "git" {
        let Some(sub) = parts.get(1).copied() else { return false };
        if !matches!(sub, "status" | "diff" | "log" | "show" | "branch" | "rev-parse" | "ls-files" | "grep" | "blame" | "version") { return false; }
        if parts.iter().any(|p| p == &"-o" || p.starts_with("--output") || p == &"-c" || p.starts_with("-c") || p == &"--config" || p.starts_with("--config") || p == &"--git-dir" || p.starts_with("--git-dir") || p == &"--work-tree" || p.starts_with("--work-tree") || p == &"--exec-path" || p.starts_with("--exec-path") || p == &"--upload-pack" || p.starts_with("--upload-pack") || p == &"--ext-diff" || p.starts_with("--ext-diff") || p == &"--textconv" || p.starts_with("--textconv") || matches!(*p, "-D" | "-M" | "-C" | "-d" | "--delete" | "--move" | "-f" | "--force" | "--create")) { return false; }
        if sub == "branch" {
            let args = &parts[2..];
            if args.iter().any(|p| !matches!(*p, "-a" | "--all" | "-r" | "--remotes" | "-v" | "-vv" | "--list" | "--show-current" | "--no-color")) { return false; }
        }
    }
    let path_program = matches!(program, "cat" | "head" | "tail" | "ls" | "rg" | "grep" | "wc" | "find");
    if path_program && parts.iter().skip(1).any(|arg| {
        let path = Path::new(arg);
        arg.contains("..") || path.is_absolute() || sensitive(path)
    }) {
        return false;
    }
    true
}

#[cfg(test)]
mod readonly_tests {
    use super::is_safe_readonly_command;
    #[test]
    fn readonly_classifier_rejects_shell_composition_and_mutating_flags() {
        for command in ["git status", "git diff --stat", "rg TODO", "find . -name '*.rs' -print", "pwd"] {
            assert!(is_safe_readonly_command(command), "{command}");
        }
        for command in ["git status; rm -rf .", "git -c core.hooksPath=x status", "find . -exec cat {} ;", "echo $HOME", "cat x > y", "git branch -D main", "unknown --version"] {
            assert!(!is_safe_readonly_command(command), "{command}");
        }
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
}
#[derive(Debug, Default, Serialize)]
pub struct GitStatusInfo {
    pub is_git: bool,
    pub branch: Option<String>,
    pub clean: bool,
    pub files: Vec<GitFileDiff>,
    pub summary_diff: String,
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
        ..Default::default()
    };
    if raw.ends_with("[truncated]") {
        return Err(fail("Too many changes for inspector"));
    }
    for entry in raw.split_terminator('\0') {
        let Some(name) = entry.get(3..) else { continue };
        let full = top.join(name);
        let Ok(rel) = full.strip_prefix(root) else {
            continue;
        };
        let path = string(rel);
        let status = entry[..2].trim().to_owned();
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
        });
    }
    Ok(info)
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
pub(super) async fn remove_managed(path: &str, branch: &str) -> Result<()> {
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
        assert_eq!(write_with_kind(&h, "src/b.txt", "start").unwrap(), "add");
        assert_eq!(write_with_kind(&h, "src/b.txt", "new").unwrap(), "update");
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
