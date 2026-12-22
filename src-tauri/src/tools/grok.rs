//! Grok Build reads `~/.grok/config.toml`. We append a marked block of
//! `[model."cloudborne/<id>"]` tables, one per relay model, each with its own
//! `base_url` and `api_key`.
//!
//! The table names must never equal a built-in model name: Grok merges a
//! same-named table into the built-in definition and would then send the
//! user's xAI session token to our `base_url`. The `cloudborne/` prefix keeps
//! them separate, and a per-model `api_key` wins over the session token.

use std::path::{Path, PathBuf};

use toml_edit::DocumentMut;

use super::no_models;
use super::Connection;
use crate::error::{Error, Result};
use crate::lang::tr;
use crate::{fsx, state};

pub const PREFIX: &str = "cloudborne/";

pub fn config_path(home: &Path) -> PathBuf {
    home.join(".grok").join("config.toml")
}

fn parse(text: &str) -> Result<DocumentMut> {
    fsx::parse_toml(text, "~/.grok/config.toml")
}

fn toml_str(s: &str) -> String {
    toml_edit::Value::from(s).to_string().trim().to_string()
}

fn block(conn: &Connection) -> String {
    let base = toml_str(&conn.v1());
    let key = toml_str(&conn.api_key);
    conn.models
        .iter()
        .map(|id| {
            let header = toml_str(&format!("{PREFIX}{id}"));
            format!(
                "[model.{header}]\nmodel = {model}\nname = {name}\nbase_url = {base}\napi_key = {key}\napi_backend = \"responses\"\n",
                model = toml_str(id),
                name = toml_str(&format!("{id} (Cloudborne)")),
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn is_connected(home: &Path) -> Result<bool> {
    let text = fsx::read_or_empty(&config_path(home))?;
    let doc = parse(&text)?;
    let selected = doc
        .get("models")
        .and_then(|v| v.get("default"))
        .and_then(|v| v.as_str());
    Ok(fsx::has_block(&text)?
        && selected.is_some_and(|m| {
            m.starts_with(PREFIX)
                && doc
                    .get("model")
                    .and_then(|t| t.get(m))
                    .is_some_and(|model| {
                        ["base_url", "api_key"].iter().all(|k| {
                            model
                                .get(k)
                                .and_then(toml_edit::Item::as_str)
                                .is_some_and(|s| !s.is_empty())
                        })
                    })
        }))
}

pub fn connect(home: &Path, conn: &Connection) -> Result<Vec<PathBuf>> {
    if conn.models.is_empty() {
        return Err(Error::Other(no_models("Grok Build")));
    }
    let path = config_path(home);
    let original = fsx::read_or_empty(&path)?;
    let mut doc = parse(&fsx::strip_block(&original)?)?;
    let mut st = state::load(home)?;
    let prev = st.previous.entry("grok".into()).or_default();
    prev.entry("had_models".into())
        .or_insert_with(|| doc.contains_key("models").into());
    if !doc.contains_key("models") {
        doc["models"] = toml_edit::table();
    }
    let table = doc["models"]
        .as_table_like_mut()
        .ok_or_else(|| Error::Config("Grok models must be a table".into()))?;
    prev.entry("default".into())
        .or_insert_with(|| serde_json::json!(table.get("default").map(ToString::to_string)));
    let best = conn
        .models
        .iter()
        .filter(|m| m.starts_with("grok-"))
        .max_by_key(|m| {
            let nums: Vec<u32> = m
                .split(|c: char| !c.is_ascii_digit())
                .filter_map(|v| v.parse().ok())
                .collect();
            (!m.contains("mini") && !m.contains("fast"), nums)
        })
        .unwrap_or(&conn.models[0]);
    table.insert("default", toml_edit::value(format!("{PREFIX}{best}")));
    let new = fsx::append_block(&doc.to_string(), &block(conn))?;
    parse(&new)?;
    state::save(home, &st)?;
    let bak = fsx::replace_verified(&path, &new, |t| {
        let doc = parse(t)?;
        let ours = doc
            .get("model")
            .and_then(|m| m.as_table_like())
            .map(|m| m.iter().filter(|(k, _)| k.starts_with(PREFIX)).count())
            .unwrap_or(0);
        if ours == conn.models.len() {
            Ok(())
        } else {
            Err(Error::Config(
                tr(
                    "写入后校验失败：cloudborne 模型条目数不对",
                    "Check after writing failed: wrong number of cloudborne models",
                )
                .into(),
            ))
        }
    })?;
    Ok(bak.into_iter().collect())
}

pub fn disconnect(home: &Path) -> Result<Vec<PathBuf>> {
    let path = config_path(home);
    let original = fsx::read_or_empty(&path)?;
    if !fsx::has_block(&original)? {
        return Ok(vec![]);
    }
    let mut doc = parse(&fsx::strip_block(&original)?)?;
    let mut st = state::load(home)?;
    if let Some(prev) = st.previous.remove("grok") {
        if let Some(table) = doc.get_mut("models").and_then(|v| v.as_table_like_mut()) {
            if table
                .get("default")
                .and_then(|v| v.as_str())
                .is_some_and(|v| v.starts_with(PREFIX))
            {
                if let Some(raw) = prev.get("default").and_then(|v| v.as_str()) {
                    let mut saved = parse(&format!("default ={raw}"))?;
                    table.insert(
                        "default",
                        saved
                            .remove("default")
                            .ok_or_else(|| Error::Config("Invalid saved Grok default".into()))?,
                    );
                } else {
                    table.remove("default");
                }
            }
            if table.is_empty() && prev.get("had_models") == Some(&serde_json::Value::Bool(false)) {
                doc.remove("models");
            }
        }
    }
    let bak = fsx::replace_verified(&path, &doc.to_string(), |t| parse(t).map(|_| ()))?;
    state::save(home, &st)?;
    Ok(bak.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::test_conn;
    use std::fs;

    // Mirrors a real file: user tables plus another tool's marked section.
    const USER: &str = r#"[models]
default = "grok-4.6"

[model."grok-4.7-api"]
model = "lgw/grok-4.7"
base_url = "https://lgw.example/v1"
# === keysmith-switch input rewrite begin ===
[model."grok-4.6"]
base_url = "http://127.0.0.1:1/t/x"
# === keysmith-switch input rewrite end ===
"#;

    fn home_with(text: &str) -> tempfile::TempDir {
        let h = tempfile::tempdir().unwrap();
        fs::create_dir_all(h.path().join(".grok")).unwrap();
        fs::write(config_path(h.path()), text).unwrap();
        h
    }

    fn read(h: &tempfile::TempDir) -> String {
        fs::read_to_string(config_path(h.path())).unwrap()
    }

    #[test]
    fn adds_prefixed_models_and_strips_back_to_original() {
        let mut c = test_conn();
        c.models = vec!["grok-4.6".into(), "grok-4.7".into()];
        let h = home_with(USER);
        connect(h.path(), &c).unwrap();
        let t = read(&h);
        let expected = USER.replacen(
            "default = \"grok-4.6\"",
            "default = \"cloudborne/grok-4.7\"",
            1,
        );
        assert!(t.starts_with(&expected));
        assert_eq!(
            parse(&t).unwrap()["models"]["default"].as_str(),
            Some("cloudborne/grok-4.7")
        );
        let doc = parse(&t).unwrap();
        let m = &doc["model"]["cloudborne/grok-4.6"];
        assert_eq!(m["model"].as_str(), Some("grok-4.6"));
        assert_eq!(m["base_url"].as_str(), Some("https://relay.example/v1"));
        assert_eq!(m["api_key"].as_str(), Some("sk-test-123"));
        assert_eq!(m["api_backend"].as_str(), Some("responses"));
        // the user's same-named built-in override is untouched
        assert_eq!(
            doc["model"]["grok-4.6"]["base_url"].as_str(),
            Some("http://127.0.0.1:1/t/x")
        );
        assert!(is_connected(h.path()).unwrap());

        disconnect(h.path()).unwrap();
        assert_eq!(read(&h), USER);
        assert!(!is_connected(h.path()).unwrap());
    }

    #[test]
    fn never_shadows_builtin_names() {
        let mut c = test_conn();
        c.models = vec!["grok-4.7".into()];
        let h = home_with("");
        connect(h.path(), &c).unwrap();
        let doc = parse(&read(&h)).unwrap();
        let names: Vec<_> = doc["model"]
            .as_table_like()
            .unwrap()
            .iter()
            .map(|(k, _)| k.to_string())
            .collect();
        assert_eq!(names, ["cloudborne/grok-4.7"]);
    }

    #[test]
    fn reconnect_replaces_block() {
        let h = home_with(USER);
        connect(h.path(), &test_conn()).unwrap();
        let mut c = test_conn();
        c.models = vec!["only".into()];
        connect(h.path(), &c).unwrap();
        let t = read(&h);
        assert_eq!(t.matches(fsx::BLOCK_BEGIN).count(), 1);
        assert!(t.contains("cloudborne/only") && !t.contains("cloudborne/model-a"));
    }

    #[test]
    fn refuses_broken_file() {
        let h = home_with("[model\n");
        assert!(connect(h.path(), &test_conn()).is_err());
        assert_eq!(read(&h), "[model\n");
    }
}
