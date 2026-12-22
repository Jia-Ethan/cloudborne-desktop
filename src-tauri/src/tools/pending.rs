//! A failed probe must undo this attempt, including a key rotation. A normal
//! disconnect instead restores the state before the *first* connection.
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

    fn check(&self) -> Result<()> {
        for edit in &self.edits {
            if fingerprint(&read(&edit.path)?) != edit.installed {
                return Err(Error::Config(format!(
                    "{} changed during verification. Retry to preserve the edit.",
                    edit.path.display()
                )));
            }
        }
        Ok(())
    }

    fn restore(&self, verified_write: bool) -> Result<()> {
        if verified_write {
            self.check()?;
        }
        for edit in &self.edits {
            if read(&edit.path)? == edit.original {
                continue;
            }
            match &edit.original {
                Some(original) => fsx::write_atomic(&edit.path, original)?,
                None => fs::remove_file(&edit.path).map_err(|e| Error::io(&edit.path, e))?,
            }
        }
        let mut st = state::load(self.home)?;
        // An MCP operation may have completed while the probe was in flight.
        if st.previous != self.previous.previous {
            st.previous = self.previous.previous.clone();
            state::save(self.home, &st)?;
        }
        Ok(())
    }

    pub fn rollback(self) -> Result<()> {
        let _guard = state::lock_config()?;
        self.restore(true)
    }

    pub fn finish(
        mut self,
        conn: &Connection,
        update: impl FnOnce(&mut state::State),
    ) -> Result<Vec<PathBuf>> {
        let _guard = state::lock_config()?;
        self.check()?;
        self.backups.extend(super::apply_environment(
            self.tool,
            self.home,
            self.scope,
            Some(conn),
        )?);
        let mut st = state::load(self.home)?;
        update(&mut st);
        state::save(self.home, &st)?;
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
    }
}
