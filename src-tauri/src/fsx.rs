//! File helpers shared by every tool adapter: timestamped backups, atomic
//! writes, and the marked block we own inside other programs' text configs.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

pub const BACKUP_MARKER: &str = ".cloudborne-backup-";
pub const BLOCK_BEGIN: &str = "# >>> cloudborne-desktop (managed; edits inside are overwritten)";
pub const BLOCK_END: &str = "# <<< cloudborne-desktop";

/// Copies `path` next to itself as `<name>.cloudborne-backup-<UTC stamp>`.
/// Returns `None` when there is nothing to back up yet.
pub fn backup(path: &Path) -> Result<Option<PathBuf>> {
    if !path.exists() {
        return Ok(None);
    }
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%9fZ");
    let name = path
        .file_name()
        .ok_or_else(|| Error::Config(format!("not a file: {}", path.display())))?
        .to_string_lossy();
    let dest = path.with_file_name(format!("{name}{BACKUP_MARKER}{stamp}"));
    fs::copy(path, &dest).map_err(|e| Error::io(&dest, e))?;
    Ok(Some(dest))
}

/// Writes through a sibling temp file and renames it over `path`, so readers
/// never observe a half-written config. Keeps the original file's permissions.
pub fn write_atomic(path: &Path, contents: &str) -> Result<()> {
    write_atomic_checked(path, contents, || Ok(()))
}

pub fn write_atomic_checked(
    path: &Path,
    contents: &str,
    before_rename: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| Error::Config(format!("no parent dir: {}", path.display())))?;
    fs::create_dir_all(dir).map_err(|e| Error::io(dir, e))?;
    let tmp = dir.join(format!(".cloudborne-{}.tmp", uuid::Uuid::new_v4()));
    let permissions = fs::metadata(path).ok().map(|meta| meta.permissions());
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp).map_err(|e| Error::io(&tmp, e))?;
        file.write_all(contents.as_bytes()).map_err(|e| Error::io(&tmp, e))?;
        if let Some(permissions) = permissions {
            file.set_permissions(permissions).map_err(|e| Error::io(&tmp, e))?;
        }
        file.sync_all().map_err(|e| Error::io(&tmp, e))?;
        drop(file);
        before_rename()?;
        atomic_replace(&tmp, path).map_err(|e| Error::io(path, e))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(not(windows))]
fn atomic_replace(tmp: &Path, path: &Path) -> std::io::Result<()> {
    fs::rename(tmp, path)
}

#[cfg(windows)]
fn atomic_replace(tmp: &Path, path: &Path) -> std::io::Result<()> {
    let original = fs::metadata(path).ok().map(|m| m.permissions()).filter(|p| p.readonly());
    if let Some(mut writable) = original.clone() {
        writable.set_readonly(false);
        fs::set_permissions(path, writable)?;
    }
    for delay in [15, 30, 60, 120, 240, 0] {
        match fs::rename(tmp, path) {
            Err(e) if matches!(e.raw_os_error(), Some(5 | 32)) && delay > 0 =>
                std::thread::sleep(std::time::Duration::from_millis(delay)),
            Err(e) => {
                if let Some(previous) = original {
                    let _ = fs::set_permissions(path, previous);
                }
                return Err(e);
            }
            Ok(()) => return Ok(()),
        }
    }
    unreachable!()
}

/// Writes a file only the current user can read, whatever it was before.
pub fn write_private(path: &Path, contents: &str) -> Result<()> {
    write_atomic(path, contents)?;
    restrict_new_file(path);
    Ok(())
}

// Newly created configs hold an API key, so keep them owner-only.
#[cfg(unix)]
fn restrict_new_file(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_new_file(_path: &Path) {}

pub fn read_or_empty(path: &Path) -> Result<String> {
    match fs::read_to_string(path) {
        Ok(mut s) => {
            if s.starts_with('\u{feff}') { s.remove(0); }
            Ok(s)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(Error::io(path, e)),
    }
}

/// TOML diagnostics can include entire config lines, including credentials.
pub fn parse_toml(text: &str, filename: &str) -> Result<toml_edit::DocumentMut> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    text.parse().map_err(|error: toml_edit::TomlError| {
        let location = error.span().and_then(|span| text.get(..span.start));
        let detail = match location {
            Some(prefix) => {
                let line = prefix.bytes().filter(|&byte| byte == b'\n').count() + 1;
                let column = prefix.rsplit('\n').next().unwrap_or_default().chars().count() + 1;
                format!("{filename} (line {line}, column {column})")
            }
            None => filename.to_owned(),
        };
        Error::Config(detail)
    })
}

/// Pretty-prints JSON the way the tools write it (two-space indent), keeping
/// the original file's trailing-newline choice so a round trip is byte-exact.
pub fn render_json_like(value: &serde_json::Value, original: &str) -> String {
    let mut s = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".into());
    if original.is_empty() || original.ends_with('\n') {
        s.push('\n');
    }
    s
}

/// Byte range of our marked block (including the trailing newline), if present.
fn block_range(text: &str) -> Result<Option<(usize, usize)>> {
    let Some(start) = text.find(BLOCK_BEGIN) else {
        if text.contains(BLOCK_END) {
            return Err(Error::Config("found an end marker without a begin marker".into()));
        }
        return Ok(None);
    };
    let after = start + BLOCK_BEGIN.len();
    let end_rel = text[after..]
        .find(BLOCK_END)
        .ok_or_else(|| Error::Config("found a begin marker without an end marker".into()))?;
    let mut end = after + end_rel + BLOCK_END.len();
    if text[end..].starts_with("\r\n") {
        end += 2;
    } else if text[end..].starts_with('\n') {
        end += 1;
    }
    Ok(Some((start, end)))
}

pub fn has_block(text: &str) -> Result<bool> {
    Ok(block_range(text)?.is_some())
}

/// Returns `text` with our block removed; everything else is byte-for-byte untouched.
pub fn strip_block(text: &str) -> Result<String> {
    Ok(match block_range(text)? {
        Some((s, e)) => {
            let mut out = String::with_capacity(text.len());
            out.push_str(&text[..s]);
            out.push_str(&text[e..]);
            out
        }
        None => text.to_string(),
    })
}

/// Inner text of our block (between the marker lines), if present.
pub fn block_body(text: &str) -> Result<Option<String>> {
    Ok(block_range(text)?.map(|(s, e)| {
        let inner = &text[s + BLOCK_BEGIN.len()..e];
        let inner = inner.trim_start_matches(['\r', '\n']);
        let cut = inner.rfind(BLOCK_END).unwrap_or(inner.len());
        inner[..cut].to_string()
    }))
}

/// Puts `body` inside our block at the end of `text`, replacing any previous block.
pub fn append_block(text: &str, body: &str) -> Result<String> {
    let mut out = strip_block(text)?;
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(BLOCK_BEGIN);
    out.push('\n');
    out.push_str(body.trim_end_matches('\n'));
    out.push('\n');
    out.push_str(BLOCK_END);
    out.push('\n');
    Ok(out)
}

/// Writes `new` to `path` after backing up the old file, then calls `verify` on
/// what landed on disk; if verification fails the backup is restored.
pub fn replace_verified(
    path: &Path,
    new: &str,
    verify: impl Fn(&str) -> Result<()>,
) -> Result<Option<PathBuf>> {
    verify(new)?;
    let bak = backup(path)?;
    write_atomic(path, new)?;
    let verified = fs::read_to_string(path).map_err(|e| Error::io(path, e)).and_then(|landed| verify(&landed));
    if let Err(error) = verified {
        match &bak {
            Some(b) => {
                let original = fs::read_to_string(b).map_err(|e| Error::io(b, e))?;
                write_atomic(path, &original)?;
            }
            None => match fs::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(Error::io(path, e)),
            },
        }
        return Err(error);
    }
    Ok(bak)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bom_only_stripped_at_start_for_all_config_formats() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("text");
        for data in ["{\"a\":1}", "a = 1", "a: 1", "hello\u{feff}"] {
            fs::write(&p, format!("\u{feff}{data}")).unwrap();
            assert_eq!(read_or_empty(&p).unwrap(), data);
        }
        assert_eq!(parse_toml("\u{feff}a = 1", "toml").unwrap()["a"].as_integer(), Some(1));
    }

    #[cfg(windows)]
    #[test]
    fn replaces_readonly_target() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("settings");
        fs::write(&p, "old").unwrap();
        let mut permissions = fs::metadata(&p).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&p, permissions).unwrap();
        write_atomic(&p, "new").unwrap();
        assert_eq!(read_or_empty(&p).unwrap(), "new");
    }

    #[test]
    fn append_then_strip_round_trips() {
        let original = "a = 1\n\n[x]\nb = 2\n";
        let with = append_block(original, "c = 3").unwrap();
        assert!(with.starts_with(original));
        assert!(has_block(&with).unwrap());
        assert_eq!(block_body(&with).unwrap().unwrap(), "c = 3\n");
        assert_eq!(strip_block(&with).unwrap(), original);
    }

    #[test]
    fn append_replaces_previous_block() {
        let once = append_block("a = 1\n", "c = 3").unwrap();
        let twice = append_block(&once, "c = 4").unwrap();
        assert_eq!(twice.matches(BLOCK_BEGIN).count(), 1);
        assert!(twice.contains("c = 4") && !twice.contains("c = 3"));
    }

    #[test]
    fn handles_missing_trailing_newline_and_crlf() {
        let with = append_block("a = 1", "c = 3").unwrap();
        assert!(with.starts_with("a = 1\n# >>>"));
        let crlf = with.replace('\n', "\r\n");
        assert_eq!(strip_block(&crlf).unwrap(), "a = 1\r\n");
    }

    #[test]
    fn rejects_unbalanced_markers() {
        assert!(strip_block(&format!("{BLOCK_BEGIN}\nx\n")).is_err());
        assert!(strip_block(&format!("x\n{BLOCK_END}\n")).is_err());
    }

    #[test]
    fn replace_verified_restores_on_failure() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("c.toml");
        fs::write(&p, "old").unwrap();
        let calls = std::cell::Cell::new(0);
        let r = replace_verified(&p, "new", |_| {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                Err(Error::Config("boom".into()))
            } else {
                Ok(())
            }
        });
        assert!(r.is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), "old");
    }

    #[test]
    fn replace_verified_removes_file_it_created_on_failure() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("sub").join("c.toml");
        let calls = std::cell::Cell::new(0);
        let _ = replace_verified(&p, "new", |_| {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                Err(Error::Config("boom".into()))
            } else {
                Ok(())
            }
        });
        assert!(!p.exists());
    }

    #[cfg(unix)]
    #[test]
    fn new_files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("c.json");
        write_atomic(&p, "{}").unwrap();
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn private_files_lose_wider_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("session.secret");
        fs::write(&p, "old").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o644)).unwrap();
        write_private(&p, "new").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
