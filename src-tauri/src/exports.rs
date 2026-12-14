//! Exports are direct children of Downloads. Only locally generated ASCII
//! names are accepted, including on platforms with drive letters and ADS.
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use crate::api::exports::MAX_EXPORT_BYTES;
use crate::error::{Error, Result};
use crate::lang::tr;

#[derive(Debug, Serialize)]
pub struct ExportedFile {
    pub path: String,
    pub filename: String,
    pub bytes: usize,
}

pub enum Export<'a> {
    Usage(&'a str, &'a str),
    Statement(&'a str),
}

fn invalid_path() -> Error {
    Error::Other(tr("无效的导出路径", "Invalid export path.").into())
}

fn date_part(value: &str, format: &str) -> Result<()> {
    if value.len() != format.len()
        || !value
            .bytes()
            .zip(format.bytes())
            .all(|(v, f)| if f == b'-' { v == b'-' } else { v.is_ascii_digit() })
    {
        return Err(invalid_path());
    }
    Ok(())
}

impl Export<'_> {
    fn name(&self) -> Result<(String, &'static str)> {
        match self {
            Self::Usage(start, end) => {
                date_part(start, "YYYY-MM-DD")?;
                date_part(end, "YYYY-MM-DD")?;
                Ok((format!("usage-{start}-{end}"), "csv"))
            }
            Self::Statement(month) => {
                date_part(month, "YYYY-MM")?;
                Ok((format!("statement-{month}"), "md"))
            }
        }
    }
}

pub fn downloads() -> Result<PathBuf> {
    dirs::download_dir().ok_or_else(|| Error::Other(tr("找不到下载目录", "Downloads directory not found.").into()))
}

fn canonical(path: &Path) -> Result<PathBuf> {
    path.canonicalize().map_err(|e| Error::io(path, e))
}

pub fn save(root: &Path, kind: Export<'_>, data: &[u8]) -> Result<ExportedFile> {
    if data.len() > MAX_EXPORT_BYTES {
        return Err(Error::Other(tr("导出文件超过 50 MiB", "Export exceeds 50 MiB.").into()));
    }
    let (stem, ext) = kind.name()?;
    fs::create_dir_all(root).map_err(|e| Error::io(root, e))?;
    let dir = canonical(root)?;
    for index in 0..=9999 {
        let filename = if index == 0 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem}-{index}.{ext}")
        };
        let path = dir.join(&filename);
        let display = path.to_str().ok_or_else(invalid_path)?.to_owned();
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = match options.open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(Error::io(&path, e)),
        };
        if let Err(e) = file.write_all(data).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(Error::io(&path, e));
        }
        return Ok(ExportedFile {
            path: display,
            filename,
            bytes: data.len(),
        });
    }
    Err(Error::Other(
        tr("同名导出文件过多", "Too many exports with this name.").into(),
    ))
}

pub fn validate_open(root: &Path, path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) || path.is_symlink() {
        return Err(invalid_path());
    }
    let dir = canonical(root)?;
    let target = canonical(path)?;
    if !dir.is_dir() || !target.starts_with(&dir) {
        return Err(invalid_path());
    }
    if target.is_dir() {
        return Ok(target);
    }
    if !target.is_file() || !matches!(target.extension().and_then(|e| e.to_str()), Some("csv" | "md")) {
        return Err(invalid_path());
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_and_markdown_never_overwrite_and_reject_unsafe_names() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("Downloads");
        for (kind, expected) in [
            (
                Export::Usage("2026-12-01", "2026-12-14"),
                "usage-2026-12-01-2026-12-14.csv",
            ),
            (Export::Statement("2026-12"), "statement-2026-12.md"),
        ] {
            let first = save(&root, kind, b"first").unwrap();
            assert_eq!(first.filename, expected);
            assert_eq!(first.bytes, 5);
            assert_eq!(
                validate_open(&root, Path::new(&first.path)).unwrap(),
                canonical(&root.join(expected)).unwrap()
            );
        }
        for index in 1..=2 {
            let next = save(&root, Export::Statement("2026-12"), b"more").unwrap();
            assert_eq!(next.filename, format!("statement-2026-12-{index}.md"));
            let csv = save(&root, Export::Usage("2026-12-01", "2026-12-14"), b"more").unwrap();
            assert_eq!(csv.filename, format!("usage-2026-12-01-2026-12-14-{index}.csv"));
        }
        assert_eq!(fs::read(root.join("statement-2026-12.md")).unwrap(), b"first");
        for bad in ["../name", "/tmp/xx", "2026-..", "C:\\evil", "2026-12.md", "2026-12\0"] {
            assert!(save(&root, Export::Statement(bad), b"data").is_err());
            assert!(save(&root, Export::Usage(bad, "2026-12-14"), b"data").is_err());
        }
        assert!(validate_open(&root, &root).is_ok());
        assert!(validate_open(&root, &root.join("../Downloads/statement-2026-12.md")).is_err());
        assert!(validate_open(&root, home.path()).is_err());
        let script = root.join("bad.command");
        fs::write(&script, b"").unwrap();
        assert!(validate_open(&root, &script).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn export_symlinks_neither_escape_downloads_nor_overwrite_targets() {
        use std::os::unix::fs::symlink;
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("Downloads");
        let outside = home.path().join("Downloads-other");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        let victim = outside.join("saved.md");
        fs::write(&victim, "keep").unwrap();
        let link = root.join("statement-2026-12.md");
        symlink(&victim, &link).unwrap();
        symlink(&outside, root.join("subdir")).unwrap();
        for target in [&link, &victim, &root.join("subdir/saved.md")] {
            assert!(validate_open(&root, target).is_err());
        }
        let result = save(&root, Export::Statement("2026-12"), b"new").unwrap();
        assert_eq!(result.filename, "statement-2026-12-1.md");
        assert_eq!(fs::read_to_string(victim).unwrap(), "keep");
    }
}
