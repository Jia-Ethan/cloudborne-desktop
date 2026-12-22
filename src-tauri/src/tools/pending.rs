//! A failed probe must undo this attempt, including a key rotation. A normal
//! disconnect instead restores the state before the *first* connection.
use super::managed::EnvironmentUndo;
use super::{antigravity, claude, codex, dsh, grok, pi, zcode, ConnectScope, Connection, ToolId};
use crate::{
    error::{Error, Result},
    fsx, state,
};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

struct Edit {
    path: PathBuf,
    original: Option<String>,
    installed: Option<[u8; 32]>,
}

impl Edit {
    fn check(&self, current: &Option<String>) -> Result<()> {
        if fingerprint(current) != self.installed {
            return Err(Error::Config(format!(
                "{} changed during verification. Retry to preserve the edit.",
                self.path.display()
            )));
        }
        Ok(())
    }

    fn restore(&self, verified_write: bool) -> Result<()> {
        let current = read(&self.path)?;
        if current == self.original {
            return Ok(());
        }
        if verified_write {
            self.check(&current)?;
        }
        match &self.original {
            Some(original) => fsx::write_atomic_checked(&self.path, original, || {
                if verified_write {
                    self.check(&read(&self.path)?)?;
                }
                Ok(())
            }),
            None => fs::remove_file(&self.path).map_err(|e| Error::io(&self.path, e)),
        }
    }
}

fn read(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(data) => Ok(Some(data)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::io(path, e)),
    }
}
fn fingerprint(data: &Option<String>) -> Option<[u8; 32]> {
    data.as_ref().map(|s| Sha256::digest(s.as_bytes()).into())
}

fn paths(tool: ToolId, home: &Path, scope: ConnectScope, st: &state::State) -> Vec<PathBuf> {
    let mut paths = vec![];
    match tool {
        ToolId::Claude => {
            if scope.cli() {
                paths.extend([claude::settings_path(home), home.join(".claude.json")]);
            }
            if scope.desktop() {
                paths.extend(claude::desktop_paths(home));
            }
        }
        ToolId::Codex => {
            paths.push(codex::config_path(home));
            if scope.desktop() || st.previous.contains_key("codex.auth") {
                paths.push(codex::auth_path(home));
            }
        }
        ToolId::Antigravity if scope.cli() => {
            paths.push(antigravity::settings_path(home));
            if !cfg!(windows) {
                paths.extend([home.join(".zshrc"), home.join(".bashrc")]);
            }
        }
        ToolId::Antigravity => (),
        ToolId::Zcode => {
            let [desktop, cli] = zcode::config_paths(home);
            if scope.desktop() {
                paths.push(desktop);
            }
            if scope.cli() {
                paths.push(cli);
            }
        }
        ToolId::Grok => paths.push(grok::config_path(home)),
        ToolId::Pi => paths.extend([pi::settings_path(home), pi::models_path(home)]),
        ToolId::Dsh => {
            paths.push(dsh::env_path(home));
            paths.extend(
                dsh::targets(home)
                    .into_iter()
                    .map(|dir| dir.join("cordis.patch.yml")),
            );
        }
    }
    paths
}

pub struct Pending<'a> {
    tool: ToolId,
    home: &'a Path,
    scope: ConnectScope,
    previous: state::State,
    edits: Vec<Edit>,
    backups: Vec<PathBuf>,
}

impl<'a> Pending<'a> {
    pub fn start(
        tool: ToolId,
        home: &'a Path,
        scope: ConnectScope,
        conn: &Connection,
    ) -> Result<Self> {
        let _guard = state::lock_config()?;
        let previous = state::load(home)?;
        let mut edits = vec![];
        for path in paths(tool, home, scope, &previous) {
            let original = read(&path)?;
            edits.push(Edit {
                path,
                original,
                installed: None,
            });
        }
        let mut pending = Self {
            tool,
            home,
            scope,
            previous,
            edits,
            backups: vec![],
        };
        match super::apply_files(tool, home, scope, Some(conn)) {
            Ok(backups) => pending.backups = backups,
            Err(error) => {
                pending.restore(false)?;
                return Err(error);
            }
        }
        for edit in &mut pending.edits {
            edit.installed = fingerprint(&read(&edit.path)?);
        }
        Ok(pending)
    }

    fn restore(&self, verified_write: bool) -> Result<()> {
        let mut errors = Vec::new();
        for edit in &self.edits {
            if let Err(e) = edit.restore(verified_write) {
                errors.push(e.to_string());
            }
        }
        // Reload so an MCP operation completed during the probe survives.
        let restored = state::load(self.home).and_then(|mut st| {
            if st.previous != self.previous.previous {
                st.previous = self.previous.previous.clone();
                state::save(self.home, &st)?;
            }
            Ok(())
        });
        if let Err(e) = restored {
            errors.push(e.to_string());
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(Error::Other(errors.join(", ")))
        }
    }

    pub fn rollback(self) -> Result<()> {
        let _guard = state::lock_config()?;
        self.restore(true)
    }

    pub fn finish(
        self,
        conn: &Connection,
        update: impl FnOnce(&mut state::State) -> Result<()>,
    ) -> Result<Vec<PathBuf>> {
        let (tool, home, scope) = (self.tool, self.home, self.scope);
        self.finish_with(
            |undo| super::apply_environment(tool, home, scope, Some(conn), undo),
            |mut st| {
                update(&mut st)?;
                state::save(home, &st)
            },
        )
    }

    fn finish_with(
        mut self,
        apply: impl FnOnce(&mut EnvironmentUndo) -> Result<Vec<PathBuf>>,
        commit: impl FnOnce(state::State) -> Result<()>,
    ) -> Result<Vec<PathBuf>> {
        let _guard = state::lock_config()?;
        let mut undo = EnvironmentUndo::default();
        let result = (|| {
            for edit in &self.edits {
                edit.check(&read(&edit.path)?)?;
            }
            self.backups.extend(apply(&mut undo)?);
            commit(state::load(self.home)?)
        })();
        if let Err(error) = result {
            let mut failures = vec![];
            for rollback in [undo.rollback(), self.restore(true)] {
                if let Err(e) = rollback {
                    failures.push(e.to_string());
                }
            }
            return if failures.is_empty() {
                Err(error)
            } else {
                Err(Error::Other(format!(
                    "{error}. Rollback: {}",
                    failures.join(", ")
                )))
            };
        }
        Ok(self.backups)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rollback_restores_all_adapters_and_skips_unselected_surface() {
        for tool in ToolId::ALL {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path();
            let mut conn = super::super::test_conn();
            conn.models = ["gpt-5.4", "grok-4.6", "deepseek-chat"]
                .map(String::from)
                .to_vec();
            let files = paths(tool, home, ConnectScope::All, &state::State::default());
            let pending = Pending::start(tool, home, ConnectScope::All, &conn).unwrap();
            pending.rollback().unwrap();
            assert!(files.iter().all(|p| !p.exists()), "{tool:?}");
            assert!(state::load(home).unwrap().previous.is_empty(), "{tool:?}");
        }
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let [desktop, _] = zcode::config_paths(home);
        fsx::write_atomic(&desktop, "{broken").unwrap();
        let pending = Pending::start(
            ToolId::Zcode,
            home,
            ConnectScope::Cli,
            &super::super::test_conn(),
        )
        .unwrap();
        assert_eq!(
            zcode::scoped_status(home, ConnectScope::Cli).unwrap(),
            (true, false)
        );
        pending.rollback().unwrap();
        assert_eq!(fsx::read_or_empty(&desktop).unwrap(), "{broken");
    }

    #[test]
    fn concurrent_edits_during_probe_are_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let pending = Pending::start(
            ToolId::Claude,
            home,
            ConnectScope::Cli,
            &super::super::test_conn(),
        )
        .unwrap();
        let path = home.join(".claude.json");
        let edited = r#"{"hasCompletedOnboarding":true,"other":1}"#;
        fsx::write_atomic(&path, edited).unwrap();
        assert!(pending.rollback().is_err());
        assert_eq!(fsx::read_or_empty(&path).unwrap(), edited);
        assert!(!claude::settings_path(home).exists());
        assert!(state::load(home).unwrap().previous.is_empty());
    }

    #[test]
    fn finish_conflict_still_restores_later_files_and_keeps_mcp_state() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let conn = super::super::test_conn();
        let pending = Pending::start(ToolId::Claude, home, ConnectScope::All, &conn).unwrap();
        let path = home.join(".claude.json");
        let edited = r#"{"hasCompletedOnboarding":true,"mcpServers":{"other":{}}}"#;
        fsx::write_atomic(&path, edited).unwrap();
        let mut st = state::load(home).unwrap();
        st.pending_mcp = Some(state::McpChange {
            tool: "claude".into(),
            after: "changed".into(),
            next: None,
        });
        state::save(home, &st).unwrap();
        assert!(pending
            .finish(&conn, |_| panic!("must not commit"))
            .is_err());
        assert_eq!(fsx::read_or_empty(&path).unwrap(), edited);
        assert!(!claude::settings_path(home).exists());
        assert!(claude::desktop_paths(home).iter().all(|p| !p.exists()));
        let st = state::load(home).unwrap();
        assert!(st.previous.is_empty());
        assert_eq!(st.pending_mcp.unwrap().after, "changed");
    }

    #[test]
    fn failed_environment_or_commit_undoes_rotation_in_reverse_order() {
        use std::{cell::Cell, rc::Rc};
        for fail_apply in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path();
            let conn = super::super::test_conn();
            super::super::connect(ToolId::Codex, home, &conn).unwrap();
            let before = || {
                [
                    codex::config_path(home),
                    codex::auth_path(home),
                    state::path(home),
                ]
                .map(|path| fs::read(path).unwrap())
            };
            let saved = before();
            let mut rotated = conn.clone();
            rotated.api_key = "rotated".into();
            let pending = Pending::start(ToolId::Codex, home, ConnectScope::All, &rotated).unwrap();
            let variable = Rc::new(Cell::new(1));
            let env_file = home.join("test.plist");
            fsx::write_atomic(&env_file, "prior").unwrap();
            let result = pending.finish_with(
                |undo| {
                    #[cfg(not(windows))]
                    {
                        undo.track_file(env_file.clone())?;
                        fsx::write_atomic(&env_file, "rotated")?;
                    }
                    let mut st = state::load(home)?;
                    st.previous.entry("env".into()).or_default();
                    state::save(home, &st)?;
                    for value in [2, 3] {
                        let var = variable.clone();
                        let old = var.replace(value);
                        undo.push(move || {
                            var.set(old);
                            Ok(())
                        });
                        if fail_apply {
                            return Err(Error::Other("partial environment".into()));
                        }
                    }
                    Ok(vec![])
                },
                |_| {
                    assert!(!fail_apply);
                    assert_eq!(variable.get(), 3);
                    Err(Error::Other("save failed".into()))
                },
            );
            assert_eq!(
                result.unwrap_err().to_string(),
                if fail_apply {
                    "partial environment"
                } else {
                    "save failed"
                }
            );
            assert_eq!(variable.get(), 1);
            assert_eq!(fs::read_to_string(env_file).unwrap(), "prior");
            assert!(saved == before());
        }
    }
}
