use super::{managed, ConnectScope, Connection};
use crate::{
    error::{Error, Result},
    fsx, state,
};
use serde_json::json;
use std::path::{Path, PathBuf};

const SETTINGS: &str = "antigravity.cli";
const DESKTOP: &str = "antigravity.desktop";
const BASE: &str = "GOOGLE_GEMINI_BASE_URL";
const KEY: &str = "GEMINI_API_KEY";
const CONFLICT: &str = "GOOGLE_API_KEY";

pub fn mcp_path(home: &Path) -> PathBuf {
    let v2 = home.join(".gemini/config/mcp_config.json");
    let legacy = home.join(".gemini/antigravity/mcp_config.json");
    if v2.exists() || home.join(".gemini/config").is_dir() || !legacy.exists() {
        v2
    } else {
        legacy
    }
}
pub fn settings_path(home: &Path) -> PathBuf {
    home.join(".gemini/antigravity-cli/settings.json")
}
pub fn plist_path(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents/cn.cloudborne.antigravity-env.plist")
}
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn shell(home: &Path, conn: Option<&Connection>) -> Result<Vec<PathBuf>> {
    let mut backups = vec![];
    for name in [".zshrc", ".bashrc"] {
        let path = home.join(name);
        let raw = fsx::read_or_empty(&path)?;
        let mut st = state::load(home)?;
        let id = format!("{SETTINGS}{name}");
        let new = if let Some(c) = conn {
            let prev = st.previous.entry(id).or_default();
            prev.entry("newline".into())
                .or_insert(json!(!raw.is_empty() && !raw.ends_with('\n')));
            state::save(home, &st)?;
            fsx::append_block(
                &raw,
                &format!(
                    "export {BASE}={}\nexport {KEY}={}\nunset {CONFLICT}",
                    quote(c.origin.trim_end_matches('/')),
                    quote(&c.api_key)
                ),
            )?
        } else {
            let Some(prev) = st.previous.remove(&id) else {
                continue;
            };
            let mut text = fsx::strip_block(&raw)?;
            if prev.get("newline") == Some(&json!(true))
                && text.ends_with('\n')
                && raw.trim_end().ends_with(fsx::BLOCK_END)
            {
                text.pop();
            }
            text
        };
        if new != raw {
            backups.extend(fsx::replace_verified(&path, &new, |s| {
                if fsx::has_block(s)? != conn.is_some() {
                    return Err(Error::Config(name.into()));
                }
                Ok(())
            })?);
        }
        if conn.is_none() {
            state::save(home, &st)?;
        }
    }
    Ok(backups)
}

#[cfg(target_os = "macos")]
fn set_launch_var(name: &str, value: Option<&str>) -> Result<()> {
    let mut cmd = std::process::Command::new("/bin/launchctl");
    if let Some(v) = value {
        cmd.args(["setenv", name, v]);
    } else {
        cmd.args(["unsetenv", name]);
    }
    let out = cmd.output().map_err(|e| Error::Other(e.to_string()))?;
    if !out.status.success() {
        return Err(Error::Other(format!("launchctl failed for {name}")));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn launch(
    home: &Path,
    conn: Option<&Connection>,
    undo: &mut managed::EnvironmentUndo,
) -> Result<Vec<PathBuf>> {
    if managed::sandbox() {
        return Ok(vec![]);
    }
    let mut st = state::load(home)?;
    let id = "antigravity.launch";
    if conn.is_none() && !st.previous.contains_key(id) {
        return Ok(vec![]);
    }
    let mut originals = Vec::new();
    for name in [BASE, KEY, CONFLICT] {
        let out = std::process::Command::new("/bin/launchctl")
            .args(["getenv", name])
            .output()
            .map_err(|e| Error::Other(e.to_string()))?;
        let value = match out.status.code() {
            Some(0) => {
                let mut text = String::from_utf8(out.stdout)
                    .map_err(|_| Error::Config(format!("Invalid environment value for {name}")))?;
                if text.ends_with('\n') {
                    text.pop();
                }
                Some(text)
            }
            Some(1) if out.stderr.is_empty() => None,
            _ => return Err(Error::Other(format!("launchctl getenv failed for {name}"))),
        };
        if conn.is_some() {
            st.previous
                .entry(id.into())
                .or_default()
                .entry(name.into())
                .or_insert_with(|| json!(value));
        }
        originals.push((name, value));
    }
    if conn.is_some() {
        state::save(home, &st)?;
    }
    let Some(prev) = st.previous.get(id) else {
        return Ok(vec![]);
    };
    let plist=conn.map(|c|{
        let script=format!("/bin/launchctl unsetenv {CONFLICT}; /bin/launchctl setenv {BASE} {}; /bin/launchctl setenv {KEY} {}",
            quote(c.origin.trim_end_matches('/')),quote(&c.api_key)).replace('&',"&amp;").replace('<',"&lt;").replace('>',"&gt;");
        format!(r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>cn.cloudborne.antigravity-env</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>{script}</string></array>
<key>RunAtLoad</key><true/></dict></plist>"#)
    });
    undo.track_file(plist_path(home))?;
    let backups = managed::file(
        home,
        "antigravity.plist",
        &plist_path(home),
        plist.as_deref(),
    )?;
    for (name, old) in originals {
        let value = match conn {
            Some(c) if name == BASE => Some(c.origin.trim_end_matches('/')),
            Some(c) if name == KEY => Some(c.api_key.as_str()),
            Some(_) => None,
            None => prev.get(name).and_then(|v| v.as_str()),
        };
        set_launch_var(name, value)?;
        undo.push(move || set_launch_var(name, old.as_deref()));
    }
    if conn.is_none() {
        let mut st = state::load(home)?;
        st.previous.remove(id);
        state::save(home, &st)?;
    }
    Ok(backups)
}

#[cfg(test)]
fn status(home: &Path) -> Result<(bool, bool)> {
    scoped_status(home, super::ConnectScope::All)
}

pub(super) fn scoped_status(home: &Path, scope: super::ConnectScope) -> Result<(bool, bool)> {
    let st = state::load(home)?;
    let mut cli = scope.cli()
        && st.previous.contains_key(SETTINGS)
        && managed::read(&settings_path(home))?["modelProvider"] == "gemini";
    if cli && !cfg!(windows) {
        for name in [".zshrc", ".bashrc"] {
            let b = fsx::block_body(&fsx::read_or_empty(&home.join(name))?)?.unwrap_or_default();
            cli &= [BASE, KEY].iter().all(|name| {
                b.lines().any(|l| {
                    l.strip_prefix(&format!("export {name}="))
                        .is_some_and(|v| !v.trim_matches('\'').is_empty())
                })
            }) && b.lines().any(|l| l == "unset GOOGLE_API_KEY");
        }
    }
    let desktop = scope.desktop()
        && st.previous.contains_key(DESKTOP)
        && (managed::sandbox()
            || cfg!(windows)
            || (cfg!(target_os = "macos") && plist_path(home).exists())
            || home
                .join(".config/environment.d/90-cloudborne-antigravity.conf")
                .exists());
    Ok((cli, desktop))
}

pub(super) fn files(
    home: &Path,
    scope: ConnectScope,
    conn: Option<&Connection>,
) -> Result<Vec<PathBuf>> {
    let on = conn.is_some();
    let mut backups = vec![];
    if scope.cli() {
        if !cfg!(windows) {
            for name in [".zshrc", ".bashrc"] {
                fsx::has_block(&fsx::read_or_empty(&home.join(name))?)?;
            }
        }
        backups.extend(managed::fields(
            home,
            SETTINGS,
            &settings_path(home),
            json!({"modelProvider":"gemini"}),
            on,
        )?);
        if !cfg!(windows) {
            backups.extend(shell(home, conn)?);
        }
    }
    Ok(backups)
}

pub(super) fn environment(
    home: &Path,
    undo: &mut managed::EnvironmentUndo,
    scope: ConnectScope,
    conn: Option<&Connection>,
) -> Result<Vec<PathBuf>> {
    let on = conn.is_some();
    let backups = vec![];
    #[cfg(not(windows))]
    let mut backups = backups;
    if scope.desktop() {
        #[cfg(target_os = "macos")]
        backups.extend(launch(home, conn, undo)?);
        #[cfg(not(any(target_os = "macos", windows)))]
        if !managed::sandbox() {
            let path = home.join(".config/environment.d/90-cloudborne-antigravity.conf");
            let env = conn.map(|c| {
                format!(
                    "{BASE}={}\n{KEY}={}\n{CONFLICT}=\n",
                    quote(c.origin.trim_end_matches('/')),
                    quote(&c.api_key)
                )
            });
            undo.track_file(path.clone())?;
            backups.extend(managed::file(
                home,
                "antigravity.linux",
                &path,
                env.as_deref(),
            )?);
        }
        let mut st = state::load(home)?;
        if on {
            st.previous.entry(DESKTOP.into()).or_default();
        } else {
            st.previous.remove(DESKTOP);
        }
        state::save(home, &st)?;
    }
    #[cfg(windows)]
    {
        let st = state::load(home)?;
        if on || !(st.previous.contains_key(DESKTOP) || st.previous.contains_key(SETTINGS)) {
            managed::windows_env(
                home,
                "antigravity.env",
                undo,
                &[
                    (BASE, conn.map(|c| c.origin.trim_end_matches('/'))),
                    (KEY, conn.map(|c| c.api_key.as_str())),
                    (CONFLICT, None),
                ],
                on,
            )?;
        }
    }
    Ok(backups)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn apply(h: &Path, scope: ConnectScope, conn: Option<&Connection>) -> Result<Vec<PathBuf>> {
        super::super::apply(super::super::ToolId::Antigravity, h, scope, conn)
    }
    #[test]
    fn scopes_and_conflict_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        fsx::write_atomic(&settings_path(h), r#"{"modelProvider":"other","x":1}"#).unwrap();
        fsx::write_atomic(&h.join(".zshrc"), "echo hi").unwrap();
        let c = crate::tools::test_conn();
        apply(h, ConnectScope::All, Some(&c)).unwrap();
        apply(h, ConnectScope::Cli, Some(&c)).unwrap();
        assert_eq!(status(h).unwrap(), (true, true));
        if !cfg!(windows) {
            let s = fsx::read_or_empty(&h.join(".zshrc")).unwrap();
            assert!(
                s.contains("GOOGLE_GEMINI_BASE_URL='https://relay.example'")
                    && s.contains("unset GOOGLE_API_KEY")
            );
            assert!(!s.contains("/antigravity"));
        }
        assert!(!plist_path(h).exists());
        apply(h, ConnectScope::Desktop, None).unwrap();
        assert_eq!(status(h).unwrap(), (true, false));
        apply(h, ConnectScope::Cli, None).unwrap();
        assert_eq!(
            managed::read(&settings_path(h)).unwrap(),
            json!({"modelProvider":"other","x":1})
        );
        assert_eq!(fsx::read_or_empty(&h.join(".zshrc")).unwrap(), "echo hi");
        assert!(state::load(h).unwrap().previous.is_empty());
    }
}
