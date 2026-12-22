//! Inspect only siblings of known tool configurations. No recursive walk,
//! no config contents and no caller-supplied paths.
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use crate::error::{Error, Result};
use crate::{fsx, state, tools};

#[derive(Debug, Default, Serialize, PartialEq)]
pub struct ToolBackupsInfo {
    pub count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Default, Serialize, PartialEq)]
pub struct ToolBackupsPruneResult {
    pub removed: usize,
    pub freed_bytes: u64,
}

#[derive(Debug)]
struct Backup {
    path: PathBuf,
    bytes: u64,
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Includes junctions, which are not always reported as symlinks.
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

fn safe_directory(dir: &Path) -> Result<bool> {
    if !dir.is_absolute() || dir.components().any(|c| c == Component::ParentDir) {
        return Ok(false);
    }
    // Check every component, including DSH profile parents and tool overrides.
    let mut path = PathBuf::new();
    for part in dir.components() {
        path.push(part);
        if !matches!(part, Component::Normal(_)) {
            continue;
        }
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() && !linked(&meta) => {}
            Ok(_) => return Ok(false),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(Error::io(&path, e)),
        }
    }
    Ok(true)
}

fn entries(dir: &Path) -> Result<Vec<fs::DirEntry>> {
    if !safe_directory(dir)? {
        return Ok(Vec::new());
    }
    fs::read_dir(dir)
        .map_err(|e| Error::io(dir, e))?
        .map(|entry| entry.map_err(|e| Error::io(dir, e)))
        .collect()
}

fn configs(home: &Path) -> Result<BTreeSet<PathBuf>> {
    // Resolve the trusted home first (macOS temp roots may start in /var).
    if home.is_symlink() {
        return Ok(BTreeSet::new());
    }
    let home = home.canonicalize().map_err(|e| Error::io(home, e))?;
    let mut configs = BTreeSet::from([
        tools::codex::config_path(&home),
        tools::claude::settings_path(&home),
        tools::antigravity::settings_path(&home),
        tools::antigravity::mcp_path(&home),
        tools::antigravity::legacy_mcp_path(&home),
        tools::antigravity::plist_path(&home),
        home.join(".zshrc"),
        home.join(".bashrc"),
        home.join(".claude.json"),
        tools::grok::config_path(&home),
        tools::pi::models_path(&home),
        tools::pi::settings_path(&home),
        tools::dsh::env_path(&home),
    ]);
    configs.extend(tools::claude::desktop_paths(&home));
    configs.insert(tools::codex::auth_path(&home));
    configs.extend(tools::zcode::config_paths(&home));
    let profiles = tools::dsh::dsh_home(&home).join("profiles");
    for profile in entries(&profiles)? {
        if profile.file_type().map_err(|e| Error::io(&profile.path(), e))?.is_dir() {
            configs.insert(profile.path().join("cordis.patch.yml"));
        }
    }
    Ok(configs)
}

fn scan(home: &Path) -> Result<BTreeMap<PathBuf, Vec<Backup>>> {
    let mut groups = BTreeMap::new();
    for config in configs(home)? {
        let (Some(dir), Some(name)) = (config.parent(), config.file_name().and_then(|s| s.to_str())) else {
            continue;
        };
        let prefix = format!("{name}{}", fsx::BACKUP_MARKER);
        let mut files = Vec::new();
        for entry in entries(dir)? {
            let name = entry.file_name();
            let Some(stamp) = name.to_str().and_then(|n| n.strip_prefix(&prefix)) else {
                continue;
            };
            if stamp.is_empty()
                || !stamp
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                continue;
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|e| Error::io(&path, e))?;
            if meta.is_file() && !linked(&meta) {
                files.push(Backup {
                    path,
                    bytes: meta.len(),
                });
            }
        }
        // fsx::backup appends a fixed-width UTC timestamp. Sorting by name
        // preserves creation order even when copies retain the source mtime.
        files.sort_by(|a, b| b.path.cmp(&a.path));
        groups.insert(config, files);
    }
    Ok(groups)
}

pub fn info(home: &Path) -> Result<ToolBackupsInfo> {
    let _guard = state::lock_config()?;
    let mut result = ToolBackupsInfo::default();
    for file in scan(home)?.into_values().flatten() {
        result.count += 1;
        result.total_bytes += file.bytes;
    }
    Ok(result)
}

fn remove_regular(path: &Path) -> Result<bool> {
    let Some(dir) = path.parent() else { return Ok(false) };
    if !safe_directory(dir)? {
        return Ok(false);
    }
    let meta = fs::symlink_metadata(path).map_err(|e| Error::io(path, e))?;
    if !meta.is_file() || linked(&meta) {
        return Ok(false);
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawFd};
        // Pin the directory without following any component if another
        // process replaces a directory with a link after the scan.
        let parent = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW_ANY)
            .open(dir)
            .map_err(|e| Error::io(dir, e))?;
        let name = std::ffi::CString::new(path.file_name().unwrap().as_bytes())
            .map_err(|_| Error::Config("Invalid backup name".into()))?;
        // SAFETY: parent and the single NUL-terminated leaf remain live for the call.
        if unsafe { libc::unlinkat(parent.as_raw_fd(), name.as_ptr(), 0) } != 0 {
            return Err(Error::io(path, std::io::Error::last_os_error()));
        }
    }
    #[cfg(not(target_os = "macos"))]
    fs::remove_file(path).map_err(|e| Error::io(path, e))?;
    Ok(true)
}

pub fn prune(home: &Path, keep_per_file: Option<usize>) -> Result<ToolBackupsPruneResult> {
    let _guard = state::lock_config()?;
    let mut result = ToolBackupsPruneResult::default();
    for group in scan(home)?.into_values() {
        for file in group.into_iter().skip(keep_per_file.unwrap_or(3)) {
            if remove_regular(&file.path)? {
                result.removed += 1;
                result.freed_bytes += file.bytes;
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make(home: &Path, base: &str, index: u8) -> PathBuf {
        let path = home.join(format!("{base}.cloudborne-backup-202612{index:02}T120000000000000Z"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, vec![0; index as usize]).unwrap();
        path
    }

    #[test]
    fn pruning_keeps_three_per_config_and_never_touches_unrelated_files() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let bases = [
            ".pi/agent/models.json",
            ".pi/agent/settings.json",
            ".dsh/profiles/web/cordis.patch.yml",
            ".claude.json",
            ".codex/config.toml",
        ];
        let mut paths = vec![];
        for base in bases {
            for i in [5, 1, 4, 3, 2] {
                paths.push((i, make(home, base, i)));
            }
            fs::write(home.join(base), "original").unwrap();
        }
        let unrelated = make(home, ".pi/agent/unrelated.txt", 1);
        let elsewhere = make(home, "unknown/config.toml", 1);
        let marker = home.join(".codex/config.toml.cloudborne-backup-");
        fs::write(&marker, "not a backup").unwrap();
        assert_eq!(
            info(home).unwrap(),
            ToolBackupsInfo {
                count: 25,
                total_bytes: 75
            }
        );
        assert_eq!(
            prune(home, None).unwrap(),
            ToolBackupsPruneResult {
                removed: 10,
                freed_bytes: 15
            }
        );
        for (i, path) in paths {
            assert_eq!(path.exists(), i >= 3);
        }
        assert_eq!(prune(home, Some(1)).unwrap().removed, 10);
        assert_eq!(prune(home, Some(0)).unwrap().removed, 5);
        assert_eq!(info(home).unwrap().count, 0);
        for base in bases {
            assert_eq!(fs::read_to_string(home.join(base)).unwrap(), "original");
        }
        assert!(marker.exists() && unrelated.exists() && elsewhere.exists());
    }

    #[cfg(unix)]
    #[test]
    fn prune_rejects_linked_backups_directories_and_ancestors() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let outside = tempfile::tempdir().unwrap();
        let victim = make(outside.path(), "agent/models.json", 2);
        let other = make(outside.path(), "cordis.patch.yml", 3);
        symlink(outside.path(), home.join(".pi")).unwrap();
        let profiles = home.join(".dsh/profiles");
        fs::create_dir_all(&profiles).unwrap();
        symlink(outside.path(), profiles.join("web")).unwrap();
        let link = home.join(".claude.json.cloudborne-backup-20261201");
        symlink(&victim, &link).unwrap();
        let directory = home.join(".claude.json.cloudborne-backup-20261202");
        fs::create_dir(&directory).unwrap();
        assert_eq!(info(home).unwrap().count, 0);
        assert_eq!(prune(home, Some(0)).unwrap().removed, 0);
        assert!(victim.exists() && other.exists() && link.is_symlink() && directory.is_dir());
    }

    #[test]
    fn actual_tool_backup_is_discovered() {
        let temp = tempfile::tempdir().unwrap();
        let path = tools::grok::config_path(temp.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "test").unwrap();
        let backup = fsx::backup(&path).unwrap().unwrap();
        assert_eq!(info(temp.path()).unwrap().total_bytes, 4);
        assert_eq!(prune(temp.path(), Some(0)).unwrap().removed, 1);
        assert!(path.exists() && !backup.exists());
    }
}
