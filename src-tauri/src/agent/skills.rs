use super::protocol::scrub;
use crate::{
    error::{Error, Result},
    tools, workbench,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Serialize)]
pub struct SkillInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub description_zh: Option<String>,
    pub source: String,
    pub path: String,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Metadata {
    name: String,
    description: String,
    description_zh: Option<String>,
}

fn metadata(text: &str) -> Metadata {
    let text = text.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    text.strip_prefix("---\n")
        .and_then(|s| s.split_once("\n---"))
        .and_then(|(s, _)| serde_yaml::from_str(s).ok())
        .unwrap_or_default()
}

// Only resolve an id from a fresh scan. No caller-supplied path is opened.
fn scan(work: Option<&Path>, home: &Path, want: Option<&str>) -> (Vec<SkillInfo>, Option<String>) {
    let mut skills = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (base, source, folder) in [
        (work, "project", ".cloudborne"),
        (work, "project", ".claude"),
        (work, "project", ".agents"),
        (Some(home), "cloudborne", ".cloudborne"),
        (Some(home), "claude", ".claude"),
        (Some(home), "codex", ".codex"),
        (Some(home), "agents", ".agents"),
    ] {
        let Some(base) = base
            .and_then(|p| workbench::project_root(p).ok())
            .filter(|p| !workbench::sensitive(p))
        else {
            continue;
        };
        let directory = format!("{folder}/skills");
        let Ok(entries) = workbench::list(&base, &directory) else {
            continue;
        };
        for entry in entries.into_iter().filter(|e| e.is_dir) {
            let rel = format!("{}/SKILL.md", entry.rel_path);
            let Ok(file) = workbench::read_limited(&base, &rel, 64 * 1024) else {
                continue;
            };
            if file.truncated {
                continue;
            }
            let meta = metadata(&file.content);
            let name = scrub(if meta.name.trim().is_empty() {
                &entry.name
            } else {
                meta.name.trim()
            });
            let id = name.to_lowercase();
            if id.len() > 200 || !seen.insert(id.clone()) {
                continue;
            }
            if want.is_some_and(|v| v.to_lowercase() == id) {
                return (skills, Some(scrub(&file.content)));
            }
            skills.push(SkillInfo {
                id,
                name,
                source: source.into(),
                description: scrub(&meta.description),
                description_zh: meta.description_zh.as_deref().map(scrub),
                path: scrub(&base.join(rel).to_string_lossy()),
            });
            if skills.len() == 100 {
                return (skills, None);
            }
        }
    }
    (skills, None)
}

pub fn list(work: Option<&Path>) -> Vec<SkillInfo> {
    scan(work, &tools::home_dir(), None).0
}
pub(super) fn read(work: Option<&Path>, id: &str) -> Result<String> {
    scan(work, &tools::home_dir(), Some(id))
        .1
        .ok_or_else(|| Error::Other("Unknown skill. Choose an id from the skills index".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_wins_and_links_and_oversized_files_are_ignored() {
        let tmp = tempfile::tempdir().unwrap();
        let root = workbench::directory(&tmp.path().to_string_lossy()).unwrap();
        let work = root.join("project");
        workbench::write(&root, ".codex/skills/demo/SKILL.md", "user").unwrap();
        workbench::write(&root, ".claude/skills/other/SKILL.md", "other").unwrap();
        workbench::write(&root,"project/.agents/skills/example/SKILL.md","---\r\nname: Demo\r\ndescription: |\r\n  first line\r\ndescription_zh: 测试\r\n---\r\nbody").unwrap();
        workbench::write(
            &root,
            "project/.agents/skills/big/SKILL.md",
            &"x".repeat(65537),
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            root.join(".codex/skills/demo"),
            work.join(".agents/skills/link"),
        )
        .unwrap();
        let (skills, _) = scan(Some(&work), &root, None);
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0].description_zh.as_deref(), Some("测试"));
        assert_eq!(skills[0].description.trim(), "first line");
        assert_eq!(skills[0].source, "project");
        assert_eq!(skills[1].source, "claude");
        assert!(scan(Some(&work), &root, Some("demo"))
            .1
            .unwrap()
            .contains("body"));
        assert!(scan(Some(&work), &root, Some("../other")).1.is_none());
    }
}
