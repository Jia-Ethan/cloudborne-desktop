//! Claude Code reads `env` from `~/.claude/settings.json`. We set the base URL
//! and token there, record whatever those keys held before, and put it back on
//! disconnect. Every other key in the file is left as it was.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::{managed, Connection};
use crate::error::{Error, Result};
use crate::lang::tr;
use crate::{fsx, state};
use serde_json::json;

const TOOL: &str = "claude";
const BASE_URL: &str = "ANTHROPIC_BASE_URL";
const TOKEN: &str = "ANTHROPIC_AUTH_TOKEN";
// An API key set alongside the token makes Claude Code warn about conflicting
// credentials and pick one of them, so it is parked while we are connected.
const API_KEY: &str = "ANTHROPIC_API_KEY";
const QUIET: &str = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";
const MANAGED: [&str; 4] = [BASE_URL, TOKEN, API_KEY, QUIET];

pub fn settings_path(home: &Path) -> PathBuf {
    home.join(".claude").join("settings.json")
}

fn load(path: &Path) -> Result<Map<String, Value>> {
    let text = fsx::read_or_empty(path)?;
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(m)) => Ok(m),
        Ok(_) => Err(Error::Config(
            tr(
                "~/.claude/settings.json 顶层不是对象",
                "~/.claude/settings.json is not a JSON object",
            )
            .into(),
        )),
        Err(e) => Err(Error::Config(format!("~/.claude/settings.json: {e}"))),
    }
}

fn render(m: &Map<String, Value>, original: &str) -> String {
    fsx::render_json_like(&Value::Object(m.clone()), original)
}

// Key under which the original order of `env` is recorded, so a key we parked
// goes back to the same position.
const ORDER: &str = "__env_order";

fn env_of(m: &Map<String, Value>) -> Option<&Map<String, Value>> {
    m.get("env").and_then(Value::as_object)
}

pub fn is_connected(home: &Path) -> Result<bool> {
    let st = state::load(home)?;
    if !st.previous.contains_key(TOOL) {
        return Ok(false);
    }
    let m = load(&settings_path(home))?;
    let Some(env) = env_of(&m) else {
        return Ok(false);
    };
    Ok([TOKEN, BASE_URL].iter().all(|k| {
        env.get(*k)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    }) && !env.contains_key(API_KEY)
        && (!st.previous[TOOL].contains_key(QUIET) || onboarding_complete(home, env)?))
}

fn onboarding_complete(home: &Path, env: &Map<String, Value>) -> Result<bool> {
    Ok(env.get(QUIET) == Some(&json!("1"))
        && managed::read(&home.join(".claude.json"))?["hasCompletedOnboarding"] == true)
}

pub(super) fn verified(home: &Path, conn: &Connection) -> Result<bool> {
    let m = load(&settings_path(home))?;
    let Some(env) = env_of(&m) else {
        return Ok(false);
    };
    Ok(
        env.get(BASE_URL).and_then(Value::as_str) == Some(conn.origin.trim_end_matches('/'))
            && env.get(TOKEN).and_then(Value::as_str) == Some(conn.api_key.as_str())
            && onboarding_complete(home, env)?,
    )
}

pub fn connect(home: &Path, conn: &Connection) -> Result<Vec<PathBuf>> {
    let path = settings_path(home);
    let raw = fsx::read_or_empty(&path)?;
    let mut m = load(&path)?;
    let mut st = state::load(home)?;

    if !m.get("env").map_or(true, Value::is_object) {
        return Err(Error::Config(
            tr(
                "~/.claude/settings.json 里的 env 不是对象",
                "env in ~/.claude/settings.json is not an object",
            )
            .into(),
        ));
    }
    let env = m
        .entry("env")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .expect("checked above");

    // Record originals only on the first connect, so reconnecting does not
    // mistake our own values for the user's.
    if !st.previous.contains_key(TOOL) {
        let mut prev: std::collections::BTreeMap<String, Value> = MANAGED
            .iter()
            .map(|k| (k.to_string(), env.get(*k).cloned().unwrap_or(Value::Null)))
            .collect();
        prev.insert(
            ORDER.into(),
            Value::Array(env.keys().cloned().map(Value::String).collect()),
        );
        st.previous.insert(TOOL.into(), prev);
    }

    let onboarding = home.join(".claude.json");
    managed::read(&onboarding)?;
    st.previous
        .get_mut(TOOL)
        .unwrap()
        .entry(QUIET.into())
        .or_insert_with(|| env.get(QUIET).cloned().unwrap_or_default());
    env.insert(QUIET.into(), json!("1"));
    // Claude Code appends /v1/messages itself, so it gets the bare origin.
    env.insert(
        BASE_URL.into(),
        Value::String(conn.origin.trim_end_matches('/').into()),
    );
    env.insert(TOKEN.into(), Value::String(conn.api_key.clone()));
    env.remove(API_KEY);

    state::save(home, &st)?;
    let bak = fsx::replace_verified(&path, &render(&m, &raw), |t| {
        let v: Value = serde_json::from_str(t).map_err(|e| Error::Config(e.to_string()))?;
        if v.pointer("/env/ANTHROPIC_AUTH_TOKEN").is_none() {
            return Err(Error::Config(
                tr(
                    "写入后校验失败：缺少 ANTHROPIC_AUTH_TOKEN",
                    "Check after writing failed: ANTHROPIC_AUTH_TOKEN is missing",
                )
                .into(),
            ));
        }
        Ok(())
    })?;
    let mut backups: Vec<_> = bak.into_iter().collect();
    backups.extend(managed::fields(
        home,
        "claude.onboarding",
        &onboarding,
        json!({"hasCompletedOnboarding":true}),
        true,
    )?);
    Ok(backups)
}

pub fn disconnect(home: &Path) -> Result<Vec<PathBuf>> {
    let mut st = state::load(home)?;
    let Some(prev) = st.previous.remove(TOOL) else {
        return Ok(vec![]);
    };
    let path = settings_path(home);
    let raw = fsx::read_or_empty(&path)?;
    let mut m = load(&path)?;
    if let Some(env) = m.get_mut("env").and_then(Value::as_object_mut) {
        for k in MANAGED {
            if !prev.contains_key(k) {
                continue;
            }
            match prev.get(k) {
                Some(Value::Null) | None => {
                    env.remove(k);
                }
                Some(v) => {
                    env.insert(k.into(), v.clone());
                }
            }
        }
        if let Some(order) = prev.get(ORDER).and_then(Value::as_array) {
            *env = reorder(std::mem::take(env), order);
        }
        if env.is_empty() {
            m.remove("env");
        }
    }
    let bak = fsx::replace_verified(&path, &render(&m, &raw), |t| {
        serde_json::from_str::<Value>(t)
            .map(|_| ())
            .map_err(|e| Error::Config(e.to_string()))
    })?;
    state::save(home, &st)?;
    let mut backups: Vec<_> = bak.into_iter().collect();
    backups.extend(managed::fields(
        home,
        "claude.onboarding",
        &home.join(".claude.json"),
        json!({}),
        false,
    )?);
    Ok(backups)
}

/// Puts keys back in their recorded order; keys added since go after them.
fn reorder(mut env: Map<String, Value>, order: &[Value]) -> Map<String, Value> {
    let mut out = Map::new();
    for k in order.iter().filter_map(Value::as_str) {
        if let Some(v) = env.remove(k) {
            out.insert(k.into(), v);
        }
    }
    out.extend(env);
    out
}

const APPLIED: &str = "c10adb0e-3370-4c1a-9d3e-c10adb0ede5c";
const DESKTOP: &str = "claude.desktop";
pub fn desktop_paths(home: &Path) -> [PathBuf; 4] {
    let (third, first) = if managed::sandbox() {
        (
            home.join(".claude-desktop-3p"),
            home.join(".claude-desktop"),
        )
    } else if cfg!(target_os = "macos") {
        let base = home.join("Library/Application Support");
        (base.join("Claude-3p"), base.join("Claude"))
    } else if cfg!(windows) {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Local"));
        let roaming = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"));
        (base.join("Claude-3p"), roaming.join("Claude"))
    } else {
        (home.join(".config/Claude-3p"), home.join(".config/Claude"))
    };
    [
        third.join("claude_desktop_config.json"),
        first.join("claude_desktop_config.json"),
        third.join("configLibrary/_meta.json"),
        third.join(format!("configLibrary/{APPLIED}.json")),
    ]
}
pub fn desktop_connected(home: &Path) -> Result<bool> {
    let [mode, first, meta, gateway] = desktop_paths(home);
    let st = state::load(home)?;
    if !st.previous.contains_key(DESKTOP) {
        return Ok(false);
    }
    let g = managed::read(&gateway)?;
    Ok(managed::read(&mode)?["deploymentMode"] == "3p"
        && (!first.exists() || managed::read(&first)?["deploymentMode"] == "3p")
        && managed::read(&meta)?["appliedId"] == APPLIED
        && g["inferenceProvider"] == "gateway"
        && g["inferenceCredentialKind"] == "static"
        && g["inferenceGatewayAuthScheme"] == "bearer"
        && ["inferenceGatewayBaseUrl", "inferenceGatewayApiKey"]
            .iter()
            .all(|k| g[*k].as_str().is_some_and(|s| !s.is_empty())))
}
pub fn desktop(home: &Path, conn: Option<&Connection>) -> Result<Vec<PathBuf>> {
    let [mode, first, meta, gateway] = desktop_paths(home);
    let on = conn.is_some();
    let third = json!({"deploymentMode":"3p"});
    let mut edits = vec![
        ("claude.applied", meta, json!({"appliedId":APPLIED})),
        (DESKTOP, mode, third.clone()),
    ];
    if first.exists() || !on {
        edits.push(("claude.first", first, third));
    }
    for (_, p, _) in &edits {
        managed::read(p)?;
    }
    let content = conn.map(|c| {
        json!({
        "deploymentDisplayName":"Cloudborne","inferenceProvider":"gateway",
        "inferenceCredentialKind":"static","inferenceGatewayBaseUrl":c.origin.trim_end_matches('/'),
        "inferenceGatewayApiKey":c.api_key,"inferenceGatewayAuthScheme":"bearer"
    }).to_string()
    });
    let mut backups = managed::file(home, "claude.gateway", &gateway, content.as_deref())?;
    for (id, p, val) in edits {
        backups.extend(managed::fields(home, id, &p, val, on)?);
    }
    Ok(backups)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::test_conn;
    use std::fs;

    fn home_with(text: Option<&str>) -> tempfile::TempDir {
        let h = tempfile::tempdir().unwrap();
        if let Some(t) = text {
            fs::create_dir_all(h.path().join(".claude")).unwrap();
            fs::write(settings_path(h.path()), t).unwrap();
        }
        h
    }

    fn read(h: &tempfile::TempDir) -> Value {
        serde_json::from_str(&fs::read_to_string(settings_path(h.path())).unwrap()).unwrap()
    }

    #[test]
    fn connects_from_nothing_and_disconnects_to_empty() {
        let h = home_with(None);
        connect(h.path(), &test_conn()).unwrap();
        let v = read(&h);
        assert_eq!(v["env"]["ANTHROPIC_BASE_URL"], "https://relay.example");
        assert_eq!(v["env"]["ANTHROPIC_AUTH_TOKEN"], "sk-test-123");
        assert!(is_connected(h.path()).unwrap());
        disconnect(h.path()).unwrap();
        assert_eq!(read(&h), serde_json::json!({}));
        assert!(!is_connected(h.path()).unwrap());
    }

    #[test]
    fn restores_user_values_and_keeps_order_of_other_keys() {
        let original = r#"{
  "model": "opus",
  "env": {
    "DISABLE_TELEMETRY": "1",
    "ANTHROPIC_BASE_URL": "https://other.example",
    "ANTHROPIC_API_KEY": "sk-user"
  },
  "permissions": { "allow": ["Bash(ls)"] }
}"#;
        let h = home_with(Some(original));
        connect(h.path(), &test_conn()).unwrap();
        let v = read(&h);
        assert!(v["env"].get("ANTHROPIC_API_KEY").is_none());
        assert_eq!(v["env"]["DISABLE_TELEMETRY"], "1");
        assert_eq!(v["permissions"]["allow"][0], "Bash(ls)");

        connect(h.path(), &test_conn()).unwrap(); // reconnect must not lose originals
        disconnect(h.path()).unwrap();
        let after: Value = read(&h);
        assert_eq!(after, serde_json::from_str::<Value>(original).unwrap());
        let env_keys: Vec<_> = after["env"].as_object().unwrap().keys().cloned().collect();
        assert_eq!(
            env_keys,
            [
                "DISABLE_TELEMETRY",
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_API_KEY"
            ]
        );
        let keys: Vec<_> = after.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["model", "env", "permissions"]);
    }

    #[test]
    fn onboarding_gateway_and_first_party_roundtrip_independently() {
        let tmp = home_with(None);
        let h = tmp.path();
        let onboarding = h.join(".claude.json");
        let [mode, first, meta, gateway] = desktop_paths(h);
        fsx::write_atomic(
            &onboarding,
            r#"{"hasCompletedOnboarding":false,"mcpServers":{"other":{}}}"#,
        )
        .unwrap();
        fsx::write_atomic(&first, r#"{"deploymentMode":"1p","keep":true}"#).unwrap();
        fsx::write_atomic(&meta, r#"{"appliedId":"mine"}"#).unwrap();
        let c = test_conn();
        connect(h, &c).unwrap();
        assert!(!mode.exists());
        assert_eq!(read(&tmp)["env"][QUIET], "1");
        assert_eq!(
            managed::read(&onboarding).unwrap()["hasCompletedOnboarding"],
            true
        );
        desktop(h, Some(&c)).unwrap();
        desktop(h, Some(&c)).unwrap();
        assert!(desktop_connected(h).unwrap());
        assert_eq!(managed::read(&first).unwrap()["deploymentMode"], "3p");
        let v = managed::read(&gateway).unwrap();
        assert_eq!(v["inferenceGatewayBaseUrl"], c.origin);
        assert_eq!(v["inferenceGatewayApiKey"], c.api_key);
        disconnect(h).unwrap();
        assert!(desktop_connected(h).unwrap());
        assert_eq!(
            managed::read(&onboarding).unwrap(),
            json!({"hasCompletedOnboarding":false,"mcpServers":{"other":{}}})
        );
        desktop(h, None).unwrap();
        assert_eq!(
            managed::read(&first).unwrap(),
            json!({"deploymentMode":"1p","keep":true})
        );
        assert_eq!(managed::read(&meta).unwrap()["appliedId"], "mine");
        assert!(!gateway.exists());
    }

    #[test]
    fn refuses_broken_json() {
        let h = home_with(Some("{ not json"));
        assert!(connect(h.path(), &test_conn()).is_err());
        assert_eq!(
            fs::read_to_string(settings_path(h.path())).unwrap(),
            "{ not json"
        );
    }
}
