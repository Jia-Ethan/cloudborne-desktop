use super::{protocol::scrub_with_key, store};
use crate::{
    error::{Error, Result},
    fsx, workbench,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const LIMIT: usize = 16 * 1024;

#[derive(Debug, Serialize)]
pub struct MemorySnapshot {
    pub global: String,
    pub project: String,
    pub project_name: Option<String>,
    pub has_project: bool,
}

pub fn project(root: &Path, work: Option<&str>) -> Result<Option<PathBuf>> {
    if store::is_scratch_workdir(root, work) {
        return Ok(None);
    }
    let dir = work
        .filter(|s| !s.is_empty())
        .map(workbench::directory)
        .transpose()?;
    if dir.as_deref().is_some_and(workbench::sensitive) {
        return Err(Error::Other("Restricted project".into()));
    }
    Ok(dir)
}

pub struct Memory<'a> {
    root: &'a Path,
    owner: &'a store::Owner,
    work: Option<&'a Path>,
    key: &'a str,
}
impl<'a> Memory<'a> {
    pub fn new(
        root: &'a Path,
        owner: &'a store::Owner,
        work: Option<&'a Path>,
        key: &'a str,
    ) -> Self {
        Self {
            root,
            owner,
            work: work.filter(|p| !workbench::sensitive(p)),
            key,
        }
    }
    fn path(&self, scope: &str) -> Result<PathBuf> {
        let origin = format!("{:x}", Sha256::digest(self.owner.origin.as_bytes()));
        let dir = self
            .root
            .join("memory")
            .join(origin)
            .join(self.owner.account_id.to_string());
        let path = match scope {
            "global" => dir.join("global.md"),
            "project" => {
                let work = self.work.ok_or_else(|| {
                    Error::Other("Choose a project using set_workspace first".into())
                })?;
                let canonical = workbench::project_root(work)?;
                dir.join("projects").join(format!(
                    "{:x}.md",
                    Sha256::digest(canonical.to_string_lossy().as_bytes())
                ))
            }
            _ => return Err(Error::Other("Use scope global or project".into())),
        };
        for part in path.ancestors().take_while(|p| *p != self.root) {
            match part.symlink_metadata() {
                Ok(meta) if workbench::linked(&meta) || (part == path && !meta.is_file()) => {
                    return Err(Error::Other("Invalid memory path".into()))
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    return Err(Error::io(part, e))
                }
                _ => (),
            }
        }
        Ok(path)
    }
    fn read(&self, scope: &str) -> Result<String> {
        use std::io::Read;
        let path = self.path(scope)?;
        let mut value = String::new();
        match std::fs::File::open(&path) {
            Ok(f) => {
                f.take((LIMIT + 1) as u64)
                    .read_to_string(&mut value)
                    .map_err(|e| Error::io(&path, e))?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if let Some(work) = self.work.filter(|_| scope == "project") {
                    if let Ok(file) = workbench::read_limited(work, ".cloudborne/memory.md", LIMIT)
                    {
                        value = file.content;
                    }
                }
            }
            Err(e) => return Err(Error::io(&path, e)),
        }
        let mut value = scrub_with_key(&value, self.key);
        value.truncate(value.floor_char_boundary(LIMIT));
        Ok(value)
    }
    pub fn snapshot(&self) -> Result<MemorySnapshot> {
        Ok(MemorySnapshot {
            global: self.read("global")?,
            project: if self.work.is_some() {
                self.read("project")?
            } else {
                String::new()
            },
            project_name: self
                .work
                .and_then(Path::file_name)
                .map(|name| scrub_with_key(&name.to_string_lossy(), self.key)),
            has_project: self.work.is_some(),
        })
    }
    pub fn save(&self, scope: &str, content: &str) -> Result<MemorySnapshot> {
        let clean = scrub_with_key(content, self.key);
        if content.len() > LIMIT || clean.len() > LIMIT {
            return Err(Error::Other("Memory exceeds 16 KiB".into()));
        }
        let path = self.path(scope)?;
        fsx::write_atomic(&path, &clean)?;
        self.snapshot()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_by_station_user_and_canonical_project() {
        let tmp = tempfile::tempdir().unwrap();
        let root = workbench::directory(&tmp.path().to_string_lossy()).unwrap();
        let a = root.join("one");
        let b = root.join("two");
        workbench::write(&root, "one/.cloudborne/memory.md", "shared notes").unwrap();
        std::fs::create_dir(&b).unwrap();
        let owner = store::Owner {
            origin: "a".into(),
            account_id: 3,
        };
        let mem = Memory::new(&root, &owner, Some(&a), "specific");
        assert_eq!(mem.snapshot().unwrap().project, "shared notes");
        mem.save("global", "猫sk-example cb_dt_example specific task-list")
            .unwrap();
        let saved = mem.save("project", "private").unwrap();
        assert_eq!(saved.global, "猫[redacted] [redacted] [redacted] task-list");
        assert_eq!(saved.project, "private");
        assert_eq!(
            Memory::new(&root, &owner, Some(&a.join(".")), "")
                .snapshot()
                .unwrap()
                .project,
            "private"
        );
        let other = Memory::new(&root, &owner, Some(&b), "").snapshot().unwrap();
        assert!(other.project.is_empty());
        assert_eq!(other.global, saved.global);
        for stranger in [
            store::Owner {
                origin: "b".into(),
                ..owner.clone()
            },
            store::Owner {
                account_id: 4,
                ..owner.clone()
            },
        ] {
            let snapshot = Memory::new(&root, &stranger, Some(&a), "")
                .snapshot()
                .unwrap();
            assert!(snapshot.global.is_empty());
            assert_eq!(snapshot.project, "shared notes");
        }
        assert!(mem.save("global", &"界".repeat(6000)).is_err());
        assert!(mem.save("system", "").is_err());
        assert!(Memory::new(&root, &owner, None, "")
            .save("project", "")
            .is_err());
        assert_eq!(mem.snapshot().unwrap().global, saved.global);
    }
}
