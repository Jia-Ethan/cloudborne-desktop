//! Codex reads `~/.codex/config.toml`. We append a marked block holding our
//! provider table and point the top-level `model_provider` at it. Top-level
//! keys have to sit before the first table, so that one key is edited in place
//! rather than inside the block; its previous value is recorded in the block
//! so disconnect can put it back.

use std::path::{Path, PathBuf};

use toml_edit::{DocumentMut, Item};

use super::{managed, ConnectScope, Connection};
use crate::error::{Error, Result};
use crate::fsx;
use crate::lang::tr;
use crate::state;
use serde_json::json;

pub const PROVIDER_ID: &str = "cloudborne";
const PREV_KEY: &str = "# cloudborne-desktop previous model_provider: ";

pub fn config_path(home: &Path) -> PathBuf {
    home.join(".codex").join("config.toml")
}

fn parse(text: &str) -> Result<DocumentMut> {
    fsx::parse_toml(text, "~/.codex/config.toml")
}

// Accept the short marker alongside the annotated form. Normalize only complete
// marker lines and keep the shared block parser's unbalanced-marker checks.
fn read_config(home: &Path) -> Result<String> {
    let raw = fsx::read_or_empty(&config_path(home))?;
    Ok(raw
        .split_inclusive('\n')
        .map(|line| {
            if line.trim_end_matches(['\r', '\n']) == "# >>> cloudborne-desktop" {
                line.replacen("# >>> cloudborne-desktop", fsx::BLOCK_BEGIN, 1)
            } else {
                line.to_owned()
            }
        })
        .collect())
}

pub fn is_connected(home: &Path) -> Result<bool> {
    let text = read_config(home)?;
    if !fsx::has_block(&text)? {
        return Ok(false);
    }
    let doc = parse(&text)?;
    let v2 = state::load(home)?
        .previous
        .get(SHARED)
        .is_some_and(|saved| saved.contains_key("disable_response_storage"));
    if !v2 {
        return Ok(doc.get("model_provider").and_then(Item::as_str) == Some(PROVIDER_ID));
    }
    let provider = doc.get("model_providers").and_then(|p| p.get(PROVIDER_ID));
    Ok(
        doc.get("model_provider").and_then(Item::as_str) == Some(PROVIDER_ID)
            && doc.get("disable_response_storage").and_then(Item::as_bool) == Some(true)
            && provider.is_some_and(|p| {
                p.get("wire_api").and_then(Item::as_str) == Some("responses")
                    && ["base_url", "experimental_bearer_token"].iter().all(|k| {
                        p.get(k)
                            .and_then(Item::as_str)
                            .is_some_and(|v| !v.is_empty())
                    })
            }),
    )
}

pub(super) fn verified(home: &Path, conn: &Connection) -> Result<bool> {
    let doc = parse(&read_config(home)?)?;
    let Some(provider) = doc.get("model_providers").and_then(|p| p.get(PROVIDER_ID)) else {
        return Ok(false);
    };
    Ok(
        doc.get("disable_response_storage").and_then(Item::as_bool) == Some(true)
            && doc.get("model").and_then(Item::as_str) == best_model(&conn.models)
            && provider.get("wire_api").and_then(Item::as_str) == Some("responses")
            && provider.get("name").and_then(Item::as_str) == Some("Cloudborne")
            && provider.get("requires_openai_auth").and_then(Item::as_bool) == Some(false)
            && provider.get("base_url").and_then(Item::as_str) == Some(conn.v1().as_str())
            && provider
                .get("experimental_bearer_token")
                .and_then(Item::as_str)
                == Some(conn.api_key.as_str())
            && provider
                .get("http_headers")
                .and_then(|h| h.get("x-openai-actor-authorization"))
                .and_then(Item::as_str)
                == Some("local-image-extension"),
    )
}

fn provider_block(conn: &Connection) -> String {
    let base = conn.v1();
    format!(
        "[model_providers.{PROVIDER_ID}]\nname = \"Cloudborne\"\nbase_url = {base}\nwire_api = \"responses\"\nrequires_openai_auth = false\nexperimental_bearer_token = {key}\nhttp_headers = {{ 'x-openai-actor-authorization' = 'local-image-extension' }}",
        base = toml_str(&base),
        key = toml_str(&conn.api_key),
    )
}

fn toml_str(s: &str) -> String {
    toml_edit::Value::from(s).to_string().trim().to_string()
}

fn set_provider(doc: &mut DocumentMut, provider: &str) {
    if let Some(current) = doc.get_mut("model_provider").and_then(Item::as_value_mut) {
        let decor = current.decor().clone();
        *current = toml_edit::Value::from(provider);
        *current.decor_mut() = decor;
    } else {
        doc["model_provider"] = toml_edit::value(provider);
    }
}

/// Sets the top-level `model_provider` to ours, returning the previous value.
fn set_top_level_provider(text: &str) -> Result<(String, Option<String>)> {
    let mut doc = parse(text)?;
    let prev = doc
        .get("model_provider")
        .and_then(Item::as_str)
        .map(str::to_string);
    if prev.as_deref() == Some(PROVIDER_ID) {
        return Ok((text.to_string(), None));
    }
    set_provider(&mut doc, PROVIDER_ID);
    Ok((doc.to_string(), prev))
}

pub fn auth_path(home: &Path) -> PathBuf {
    home.join(".codex/auth.json")
}

pub fn best_model(models: &[String]) -> Option<&str> {
    let valid = |id: &&String| {
        id.starts_with("gpt-")
            && !["image", "audio", "realtime", "transcribe", "tts"]
                .iter()
                .any(|part| id.contains(part))
    };
    ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-5.6-sol", "gpt-5.4"]
        .into_iter()
        .find(|id| models.iter().any(|m| m == id))
        .or_else(|| {
            models
                .iter()
                .filter(valid)
                .find(|m| !m.contains("mini") && !m.contains("nano"))
                .map(String::as_str)
        })
        .or_else(|| models.iter().find(valid).map(String::as_str))
}

const SHARED: &str = "codex.shared";
const AUTH: &str = "codex.auth";

#[cfg(test)]
fn status(home: &Path) -> Result<(bool, bool)> {
    scoped_status(home, super::ConnectScope::All)
}

pub(super) fn scoped_status(home: &Path, scope: super::ConnectScope) -> Result<(bool, bool)> {
    if !is_connected(home)? {
        return Ok((false, false));
    }
    let st = state::load(home)?;
    let cli = st
        .previous
        .get(SHARED)
        .and_then(|p| p.get("cli"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let desktop = if scope.desktop() && st.previous.contains_key(AUTH) {
        let doc = parse(&fsx::read_or_empty(&config_path(home))?)?;
        let auth = managed::read(&auth_path(home))?;
        doc.get("model_providers")
            .and_then(|p| p.get(PROVIDER_ID))
            .and_then(|p| p.get("experimental_bearer_token"))
            .and_then(Item::as_str)
            .is_some_and(|token| {
                !token.is_empty() && auth["OPENAI_API_KEY"].as_str() == Some(token)
            })
    } else {
        false
    };
    Ok((scope.cli() && cli, desktop))
}

pub fn apply(home: &Path, scope: ConnectScope, conn: Option<&Connection>) -> Result<Vec<PathBuf>> {
    let mut st = state::load(home)?;
    let had_cli = st
        .previous
        .get(SHARED)
        .and_then(|p| p.get("cli"))
        .and_then(|v| v.as_bool())
        .unwrap_or(fsx::has_block(&read_config(home)?)?);
    let had_desktop = st.previous.contains_key(AUTH);
    let cli = if scope.cli() { conn.is_some() } else { had_cli };
    let desktop = if scope.desktop() {
        conn.is_some()
    } else {
        had_desktop
    };
    let mut backups = vec![];
    if let Some(c) = conn {
        // Both clients read the same provider. Keep an already managed auth file in sync.
        if desktop && auth_path(home).exists() {
            managed::read(&auth_path(home))?;
        }
        backups.extend(connect(home, c)?);
        if desktop {
            let auth = json!({"OPENAI_API_KEY":c.api_key}).to_string();
            backups.extend(managed::file(home, AUTH, &auth_path(home), Some(&auth))?);
        }
    } else {
        if scope.desktop() {
            backups.extend(managed::file(home, AUTH, &auth_path(home), None)?);
        }
        if !cli && !desktop {
            backups.extend(disconnect(home)?);
        }
    }
    st = state::load(home)?;
    if cli || desktop {
        st.previous
            .entry(SHARED.into())
            .or_default()
            .insert("cli".into(), json!(cli));
    } else {
        st.previous.remove(SHARED);
    }
    state::save(home, &st)?;
    Ok(backups)
}

pub fn connect(home: &Path, conn: &Connection) -> Result<Vec<PathBuf>> {
    let path = config_path(home);
    let original = read_config(home)?;
    // Reconnecting: keep the previous value recorded the first time.
    let recorded_prev = recorded_previous(&original)?;
    let without = fsx::strip_block(&original)?;
    let (with_provider, prev) = set_top_level_provider(&without)?;
    let prev = recorded_prev.or(prev);
    let mut doc = parse(&with_provider)?;
    let mut st = state::load(home)?;
    let saved = st.previous.entry(SHARED.into()).or_default();
    for name in ["model", "disable_response_storage"] {
        saved
            .entry(name.into())
            .or_insert_with(|| json!(doc.get(name).map(ToString::to_string)));
    }
    doc["disable_response_storage"] = toml_edit::value(true);
    if let Some(model) = best_model(&conn.models) {
        doc["model"] = toml_edit::value(model);
    }
    let with_provider = doc.to_string();

    let mut body = String::new();
    if let Some(p) = &prev {
        body.push_str(PREV_KEY);
        body.push_str(p);
        body.push('\n');
    }
    body.push_str(&provider_block(conn));
    let new = fsx::append_block(&with_provider, &body)?;

    parse(&new)?;
    state::save(home, &st)?;
    let bak = fsx::replace_verified(&path, &new, |t| {
        let doc = parse(t)?;
        let ok = doc.get("model_provider").and_then(Item::as_str) == Some(PROVIDER_ID)
            && doc
                .get("model_providers")
                .and_then(|p| p.get(PROVIDER_ID))
                .and_then(|p| p.get("base_url"))
                .is_some();
        if ok {
            Ok(())
        } else {
            Err(Error::Config(
                tr(
                    "写入后校验失败：model_provider 未指向 cloudborne",
                    "Check after writing failed: model_provider does not point to cloudborne",
                )
                .into(),
            ))
        }
    })?;
    Ok(bak.into_iter().collect())
}

fn recorded_previous(text: &str) -> Result<Option<String>> {
    Ok(fsx::block_body(text)?.and_then(|b| {
        b.lines()
            .find_map(|l| l.strip_prefix(PREV_KEY))
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    }))
}

pub fn disconnect(home: &Path) -> Result<Vec<PathBuf>> {
    let path = config_path(home);
    let original = read_config(home)?;
    if !fsx::has_block(&original)? {
        return Ok(vec![]);
    }
    let prev = recorded_previous(&original)?;
    let without = fsx::strip_block(&original)?;
    let mut doc = parse(&without)?;
    if doc.get("model_provider").and_then(Item::as_str) == Some(PROVIDER_ID) {
        match prev {
            Some(p) => set_provider(&mut doc, &p),
            None => {
                doc.remove("model_provider");
            }
        }
    }
    let mut st = state::load(home)?;
    if let Some(prev) = st.previous.remove(SHARED) {
        for name in ["model", "disable_response_storage"] {
            if let Some(old) = prev.get(name) {
                if let Some(raw) = old.as_str() {
                    let mut saved = parse(&format!("{name} ={raw}"))?;
                    if let Some(item) = saved.remove(name) {
                        doc[name] = item;
                    }
                } else {
                    doc.remove(name);
                }
            }
        }
    }
    let new = doc.to_string();
    let bak = fsx::replace_verified(&path, &new, |t| {
        let d = parse(t)?;
        if d.get("model_provider").and_then(Item::as_str) == Some(PROVIDER_ID) {
            return Err(Error::Config(
                tr(
                    "断开后 model_provider 仍指向 cloudborne",
                    "model_provider still points to cloudborne after disconnecting",
                )
                .into(),
            ));
        }
        Ok(())
    })?;
    state::save(home, &st)?;
    Ok(bak.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::test_conn;
    use std::fs;

    fn home_with(text: Option<&str>) -> tempfile::TempDir {
        let h = tempfile::tempdir().unwrap();
        if let Some(t) = text {
            fs::create_dir_all(h.path().join(".codex")).unwrap();
            fs::write(config_path(h.path()), t).unwrap();
        }
        h
    }

    fn read(h: &tempfile::TempDir) -> String {
        fs::read_to_string(config_path(h.path())).unwrap()
    }

    #[test]
    fn connects_from_nothing_and_disconnects_cleanly() {
        let h = home_with(None);
        connect(h.path(), &test_conn()).unwrap();
        let t = read(&h);
        let doc = parse(&t).unwrap();
        assert_eq!(doc["model_provider"].as_str(), Some("cloudborne"));
        assert_eq!(
            doc["model_providers"]["cloudborne"]["base_url"].as_str(),
            Some("https://relay.example/v1")
        );
        assert!(is_connected(h.path()).unwrap());
        disconnect(h.path()).unwrap();
        let after = parse(&read(&h)).unwrap();
        assert!(after.get("model_provider").is_none());
        assert!(after.get("model_providers").is_none());
        assert!(!is_connected(h.path()).unwrap());
    }

    #[test]
    fn preserves_user_config_and_restores_previous_provider() {
        let original = "# my settings\nmodel = \"gpt-6\"\nmodel_provider = \"keysmith-relay\"\n\n[model_providers.keysmith-relay]\nname = \"k\"\nbase_url = \"http://127.0.0.1:1/x\"\n\n[features]\nimage_generation = false\n";
        let h = home_with(Some(original));
        connect(h.path(), &test_conn()).unwrap();
        let t = read(&h);
        assert!(t.contains("# my settings"));
        assert!(t.contains("[model_providers.keysmith-relay]"));
        assert!(t.contains("image_generation = false"));
        assert_eq!(
            parse(&t).unwrap()["model_provider"].as_str(),
            Some("cloudborne")
        );
        // features table must not swallow our provider
        assert!(parse(&t).unwrap()["features"]
            .get("model_providers")
            .is_none());

        // reconnect keeps the first recorded previous value
        connect(h.path(), &test_conn()).unwrap();
        disconnect(h.path()).unwrap();
        assert_eq!(read(&h), original);
    }

    #[test]
    fn reconnect_updates_key_without_duplicating() {
        let h = home_with(Some("model = \"x\"\n"));
        connect(h.path(), &test_conn()).unwrap();
        let mut c = test_conn();
        c.api_key = "sk-new".into();
        connect(h.path(), &c).unwrap();
        let t = read(&h);
        assert_eq!(t.matches(fsx::BLOCK_BEGIN).count(), 1);
        assert!(t.contains("sk-new") && !t.contains("sk-test-123"));
    }

    #[test]
    fn shared_config_and_desktop_auth_roundtrip() {
        let original =
            "model = \"other\"\ndisable_response_storage = false\n[features]\na = true\n";
        let tmp = home_with(Some(original));
        let h = tmp.path();
        let auth = r#"{"old":"previous"}"#;
        fsx::write_atomic(&auth_path(h), auth).unwrap();
        let mut c = test_conn();
        c.models = ["gpt-5.4", "gpt-6.3-mini", "gpt-6.3-astra"]
            .map(String::from)
            .to_vec();
        apply(h, ConnectScope::Cli, Some(&c)).unwrap();
        assert_eq!(fsx::read_or_empty(&auth_path(h)).unwrap(), auth);
        apply(h, ConnectScope::Desktop, Some(&c)).unwrap();
        let d = parse(&read(&tmp)).unwrap();
        assert_eq!(d["model"].as_str(), Some("gpt-6.3-astra"));
        assert_eq!(d["disable_response_storage"].as_bool(), Some(true));
        assert_eq!(
            d["model_providers"][PROVIDER_ID]["http_headers"]["x-openai-actor-authorization"]
                .as_str(),
            Some("local-image-extension")
        );
        assert_eq!(status(h).unwrap(), (true, true));
        apply(h, ConnectScope::Cli, None).unwrap();
        assert_eq!(status(h).unwrap(), (false, true));
        apply(h, ConnectScope::Desktop, None).unwrap();
        assert_eq!(read(&tmp), original);
        assert_eq!(fsx::read_or_empty(&auth_path(h)).unwrap(), auth);
    }

    #[test]
    fn refuses_to_touch_a_broken_file() {
        let h = home_with(Some("model = \n[[[\n"));
        assert!(connect(h.path(), &test_conn()).is_err());
        assert_eq!(read(&h), "model = \n[[[\n");
    }

    #[test]
    fn disconnect_without_block_is_noop() {
        let h = home_with(Some("model = \"x\"\n"));
        assert!(disconnect(h.path()).unwrap().is_empty());
        assert_eq!(read(&h), "model = \"x\"\n");
    }
}
