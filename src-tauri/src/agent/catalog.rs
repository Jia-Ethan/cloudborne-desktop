//! Keep the key that advertised a model alongside its route, outside IPC.
use crate::{
    api::{ApiKey, Group},
    error::{Error, Result},
    session::StationSession,
    tools::{self, ToolId},
};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;

pub const AGENT_KEY_NAME: &str = "Cloudborne Desktop · Agent";

#[derive(Serialize, Debug, Clone)]
pub struct AgentModelItem {
    pub id: String,
    pub vendor: String,
    pub group_id: Option<i64>,
    pub is_omni: bool,
}
#[derive(Serialize, Default, Debug)]
pub struct AgentModels {
    pub models: Vec<String>,
    pub default: Option<String>,
    pub using_omni_key: bool,
    pub items: Vec<AgentModelItem>,
}
#[derive(Default)]
pub struct Catalog {
    pub models: AgentModels,
    keys: HashMap<Option<i64>, ApiKey>,
}

pub struct AgentCandidate {
    pub group: i64,
    pub platform: String,
    pub own: Option<ApiKey>,
    pub other: Option<ApiKey>,
    allowlist: Option<Value>,
}

pub fn agent_candidates(groups: Vec<Group>, keys: &[ApiKey], harness: &str) -> Vec<AgentCandidate> {
    let live = |k: &ApiKey, id| k.status == "active" && k.group_id == Some(id);
    let mut out: Vec<_> = groups
        .into_iter()
        .filter(|g| {
            (g.status.is_empty() || g.status == "active") && compatible(harness, &g.platform)
        })
        .map(|g| AgentCandidate {
            group: g.id,
            platform: g.platform,
            allowlist: g.model_allowlist,
            own: keys
                .iter()
                .find(|k| live(k, g.id) && k.name == AGENT_KEY_NAME)
                .cloned(),
            other: keys
                .iter()
                .find(|k| live(k, g.id) && k.name != AGENT_KEY_NAME)
                .cloned(),
        })
        .collect();
    out.sort_by_key(|c| {
        if c.own.is_some() {
            0
        } else if c.other.is_some() {
            1
        } else {
            2
        }
    });
    out
}

fn compatible(h: &str, vendor: &str) -> bool {
    match h {
        "builtin" => !matches!(
            vendor,
            "" | "video" | "image" | "audio" | "embedding" | "antigravity" | "gemini"
        ),
        "codex" => vendor == "openai",
        "claude" => vendor == "anthropic",
        "antigravity" => ToolId::Antigravity.platforms().contains(&vendor),
        "pi" => ToolId::Pi.platforms().contains(&vendor),
        "dsh" => ToolId::Dsh.platforms().contains(&vendor),
        _ => false,
    }
}

// Discovery has no authority to provision keys. Only advertise concrete
// allowlisted IDs, or a single chat model for known unrestricted groups.
fn unkeyed_models(platform: &str, allowlist: Option<&Value>) -> Vec<String> {
    let default = match platform {
        "openai" => Some("gpt-5.4"),
        "anthropic" => Some("claude-sonnet-4-6"),
        "deepseek" => Some("deepseek-chat"),
        "antigravity" | "gemini" => Some("gemini-2.5-flash"),
        "grok" => Some("grok-4.6"),
        "zhipu" => Some("glm-4.6"),
        "kimi" => Some("kimi-k2.5"),
        "minimax" => Some("minimax-m2.5"),
        _ => None,
    };
    let Some(list) = allowlist else {
        return default.into_iter().map(str::to_owned).collect();
    };
    let Some(ids) = list.get("models").unwrap_or(list).as_array() else {
        return vec![];
    };
    ids.iter().filter_map(Value::as_str).filter_map(|id| {
        if let Some(prefix) = id.strip_suffix('*') {
            default.filter(|model| model.starts_with(prefix))
        } else {
            Some(id)
        }
    }).map(str::to_owned).collect()
}

fn rank(id: &str) -> u8 {
    match id {
        "deepseek-v4.1" => 0,
        "deepseek-v4" => 1,
        "deepseek-chat" => 2,
        m if tools::vendor(m) == "deepseek" => 3,
        "gpt-6.3-astra" => 4,
        "gpt-6.2-sol" => 5,
        "gpt-6.2-astra" => 6,
        m if m.contains("mini") || m.contains("nano") => 9,
        m if m.starts_with("gpt-") => 7,
        _ => 8,
    }
}
fn version(id: &str) -> Vec<u32> {
    id.trim_start_matches(|c: char| !c.is_ascii_digit())
        .split(|c: char| !c.is_ascii_digit() && c != '.')
        .next()
        .unwrap_or_default()
        .split('.')
        .filter_map(|p| p.parse().ok())
        .collect()
}
impl Catalog {
    fn add(
        &mut self,
        h: &str,
        group: Option<i64>,
        platform: &str,
        ids: Vec<String>,
        key: Option<ApiKey>,
    ) -> bool {
        let mut found = false;
        for id in ids {
            let family = tools::vendor(&id);
            let vendor = if family.is_empty() { platform } else { family };
            if !compatible(h, vendor)
                || !tools::chat_model(&id)
                || id.contains("codex")
                || id.contains('*')
                || id.trim().is_empty()
            {
                continue;
            }
            if vendor == "openai"
                && !id.starts_with("gpt-")
                && !id.starts_with("o3")
                && !id.starts_with("o4")
            {
                continue;
            }
            found = true;
            if self.models.items.iter().any(|i| i.id == id) {
                continue;
            }
            self.models.items.push(AgentModelItem {
                id,
                vendor: vendor.to_owned(),
                group_id: group,
                is_omni: group.is_none(),
            });
        }
        if found {
            if let Some(key) = key {
                self.keys.insert(group, key);
            }
        }
        found
    }
    fn finish(mut self) -> Self {
        self.models.items.sort_by(|a, b| {
            rank(&a.id)
                .cmp(&rank(&b.id))
                .then_with(|| version(&b.id).cmp(&version(&a.id)))
                .then(a.id.len().cmp(&b.id.len()))
                .then(a.id.cmp(&b.id))
        });
        self.models.models = self.models.items.iter().map(|i| i.id.clone()).collect();
        self.models.default = self.models.models.first().cloned();
        self.models.using_omni_key = self.keys.contains_key(&None);
        self
    }
    pub async fn select(
        &self,
        s: &StationSession,
        uid: i64,
        requested: &str,
    ) -> Result<(ApiKey, AgentModelItem)> {
        let item = self
            .models
            .items
            .iter()
            .find(|i| i.id == requested || (requested.is_empty() || requested == "auto"))
            .ok_or_else(|| Error::Api("Selected model is unavailable for this harness".into()))?;
        let key = match self.keys.get(&item.group_id) {
            Some(key) => key.clone(),
            None => create(s, uid, item.group_id.ok_or_else(super::not_available)?).await?,
        };
        Ok((key, item.clone()))
    }
}

async fn create(s: &StationSession, uid: i64, id: i64) -> Result<ApiKey> {
    let c = &s.client;
    s.authed_as(uid, |a| async move {
        c.create_key(&a, AGENT_KEY_NAME, id).await
    })
    .await
}

pub async fn load(s: &StationSession, uid: i64, harness: &str) -> Result<Catalog> {
    super::harness(harness)?;
    let c = &s.client;
    let rows = s
        .authed_as(uid, |a| async move { c.keys_full(&a).await })
        .await?;
    let mut result = Catalog::default();
    let mut keys = vec![];
    let mut failure = None;
    for row in rows {
        let omni = row
            .get("is_omni")
            .or(row.get("omni"))
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                row.get("key_type")
                    .or(row.get("type"))
                    .and_then(Value::as_str)
                    == Some("omni")
                    || row
                        .get("group_id")
                        .is_none_or(|v| v.is_null() || v.as_i64() == Some(0))
            });
        let Ok(k) = serde_json::from_value::<ApiKey>(Value::Object(row)) else {
            continue;
        };
        if k.status != "active" || k.key.is_empty() {
            continue;
        }
        if omni {
            match c.probe_models(&k.key, harness == "antigravity").await {
                Ok(ids) => {
                    if result.add(harness, None, "", ids, Some(k)) {
                        return Ok(result.finish());
                    }
                }
                Err(e) => failure = Some(e),
            }
        } else {
            keys.push(k);
        }
    }
    let groups = s
        .authed_as(uid, |a| async move { c.groups(&a).await })
        .await?;
    for candidate in agent_candidates(groups, &keys, harness) {
        let group = candidate.group;
        let gemini = matches!(candidate.platform.as_str(), "gemini" | "antigravity");
        if candidate.own.is_none() && candidate.other.is_none() {
            let ids = unkeyed_models(&candidate.platform, candidate.allowlist.as_ref());
            result.add(harness, Some(group), &candidate.platform, ids, None);
            continue;
        }
        for k in [candidate.own, candidate.other].into_iter().flatten() {
            match c.probe_models(&k.key, gemini).await {
                Ok(ids) => {
                    if result.add(harness, Some(group), &candidate.platform, ids, Some(k)) {
                        break;
                    }
                }
                Err(e) => failure = Some(e),
            }
        }
    }
    if result.models.items.is_empty() {
        return Err(failure.unwrap_or_else(super::not_available));
    }
    Ok(result.finish())
}

#[cfg(test)]
pub fn agent_model_list(ids: Vec<String>) -> AgentModels {
    let mut c = Catalog::default();
    c.add("codex", Some(1), "openai", ids, None);
    c.finish().models
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::test_relay::{ok, serve},
        session::tests::{session, sign_in},
    };
    use serde_json::json;
    #[tokio::test]
    async fn active_omni_uses_deepseek_without_creating_keys() {
        let (origin,seen)=serve(vec![
            ok(json!({"items":[{"id":7,"is_omni":true,"status":"active","group_id":10,"name":"omni","key":"dummy"}]})),
            ("200 OK",json!({"data":[{"id":"gpt-6.3-astra"},{"id":"deepseek-chat"},{"id":"deepseek-v4.1"},{"id":"gpt-image-1"}]}).to_string()),
        ]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 3).await;
        let c = load(&s, 3, "builtin").await.unwrap();
        assert!(c.models.using_omni_key && c.models.items.iter().all(|m| m.is_omni));
        assert_eq!(c.models.default.as_deref(), Some("deepseek-v4.1"));
        assert_eq!(c.models.models.len(), 3);
        assert_eq!(c.select(&s, 3, "").await.unwrap().0.id, 7);
        assert!(seen.await.unwrap().iter().all(|r| r.starts_with("GET ")));
    }
    #[tokio::test]
    async fn discovery_is_read_only_and_only_the_selected_group_gets_a_key() {
        let (origin, seen) = serve(vec![
            ok(json!({"items":[]})),
            ok(json!([
                {"id":1,"name":"a","platform":"openai"},
                {"id":2,"name":"b","platform":"deepseek","model_allowlist":["deepseek-v4","deepseek-image"]},
                {"id":3,"name":"c","platform":"anthropic","model_allowlist":{"models":["claude-opus-4-6"]}},
                {"id":4,"name":"d","platform":"kimi","model_allowlist":[]}
            ])),
            ok(json!({"id":10,"group_id":2,"status":"active","name":AGENT_KEY_NAME,"key":"dummy"})),
        ]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 3).await;
        let c = load(&s, 3, "builtin").await.unwrap();
        assert!(c.keys.is_empty());
        assert_eq!(c.models.models, ["deepseek-v4", "gpt-5.4", "claude-opus-4-6"]);
        assert!(c.select(&s, 3, "missing").await.is_err());
        let (key, model) = c.select(&s, 3, "deepseek-v4").await.unwrap();
        assert_eq!((key.id, model.group_id), (10, Some(2)));
        let requests = seen.await.unwrap();
        assert!(requests[..2].iter().all(|r| r.starts_with("GET ")));
        assert!(requests[2].starts_with("POST /api/v1/keys "));
        let body: Value = serde_json::from_str(requests[2].split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body, json!({"name":AGENT_KEY_NAME,"group_id":2}));
    }

    #[tokio::test]
    async fn failed_probe_does_not_provision_a_replacement() {
        let (origin, seen) = serve(vec![
            ok(json!({"items":[{"id":1,"group_id":1,"status":"active","name":AGENT_KEY_NAME,"key":"dummy"}]})),
            ok(json!([{"id":1,"name":"a","platform":"openai"}])),
            ("403 Forbidden", "{}".into()),
        ]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 3).await;
        assert!(load(&s, 3, "codex").await.err().unwrap().to_string().contains("403"));
        assert!(seen.await.unwrap().iter().all(|r| r.starts_with("GET ")));
        assert_eq!(unkeyed_models("openai", Some(&json!(["gpt-*"]))), ["gpt-5.4"]);
        assert!(unkeyed_models("openai", Some(&json!(["gpt-4*"]))).is_empty());
    }

    #[tokio::test]
    async fn combines_groups_and_uses_matching_key() {
        let (origin,seen)=serve(vec![
            ok(json!({"items":[{"id":1,"group_id":1,"status":"active","name":"a","key":"first"},{"id":2,"group_id":2,"status":"active","name":"b","key":"second"}]})),
            ok(json!([{"id":1,"name":"a","platform":"openai"},{"id":2,"name":"b","platform":"deepseek"}])),
            ("200 OK",json!({"data":[{"id":"gpt-5.4"}]}).to_string()),
            ("200 OK",json!({"data":[{"id":"deepseek-chat"}]}).to_string()),
        ]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 3).await;
        let c = load(&s, 3, "builtin").await.unwrap();
        assert!(!c.models.using_omni_key);
        assert_eq!(c.models.models, ["deepseek-chat", "gpt-5.4"]);
        assert_eq!(c.select(&s, 3, "gpt-5.4").await.unwrap().0.id, 1);
        assert_eq!(c.select(&s, 3, "").await.unwrap().0.id, 2);
        assert_eq!(seen.await.unwrap().len(), 4);
    }
}
