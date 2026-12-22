//! Project inspector. File operations accept relative names only. The terminal
//! command is a user shell, not a sandbox for model-generated commands.
use crate::{
    error::{Error, Result},
    fsx,
};
use serde::Serialize;
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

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

fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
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
            || (cfg!(windows) && name.to_string_lossy().contains(':'))
        {
            return Err(fail("Reserved project path"));
        }
        p.push(name);
        match p.symlink_metadata() {
            Ok(meta) => {
                if linked(&meta) || !canonical(&p)?.starts_with(&root) {
                    return Err(fail("Linked path outside project"));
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
    let path = resolve(root, rel, false)?;
    let mut entries = vec![];
    for e in fs::read_dir(&path).map_err(|e| Error::io(&path, e))? {
        let e = e.map_err(|e| Error::io(&path, e))?;
        let p = e.path();
        let meta = fs::symlink_metadata(&p).map_err(|e| Error::io(&p, e))?;
        let name = e.file_name().to_string_lossy().into_owned();
        if linked(&meta)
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
    if let Err(e) = std::str::from_utf8(&bytes) {
        if truncated && e.error_len().is_none() {
            bytes.truncate(e.valid_up_to());
        } else {
            return Err(fail("Expected UTF-8 text"));
        }
    }
    Ok(WorkbenchFileContent {
        rel_path: relative_path(root, &p),
        content: String::from_utf8(bytes).unwrap(),
        truncated,
    })
}
pub fn write(root: &Path, rel: &str, content: &str) -> Result<()> {
    let p = resolve(root, rel, true)?;
    if p == root || (p.exists() && !p.is_file()) {
        return Err(fail("Expected a regular file"));
    }
    fsx::write_atomic(&p, content)
}

#[derive(Serialize, Debug)]
pub struct WorkbenchExecResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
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
    if let Ok(path) =
        std::env::join_paths(crate::tools::detect::search_path(&crate::tools::home_dir()))
    {
        cmd.env("PATH", path);
    }
    run(root, cmd, OUTPUT_LIMIT, 60).await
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
    fn file_checks_and_truncation() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path().canonicalize().unwrap();
        write(&h, "src/a.txt", "你好").unwrap();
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
