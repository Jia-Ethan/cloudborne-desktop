//! Keep the key that advertised a model alongside its route, outside IPC.
use crate::{
    api::{ApiKey, Group},
    error::{Error, Result},
    session::StationSession,
    tools::{self, ToolId},
};
use serde::Serialize;
use serde_json::Value;
use std::{collections::{BTreeMap, HashMap}, sync::{Arc, LazyLock, Mutex}, time::{Duration, Instant}};

pub const AGENT_KEY_NAME: &str = "Cloudborne Desktop · Agent";

#[derive(Serialize, Debug, Clone)]
pub struct AgentModelItem {
    pub id: String,
    pub vendor: String,
    pub group_id: Option<i64>,
    pub is_omni: bool,
}
#[derive(Serialize, Default, Debug, Clone)]
pub struct AgentModels {
    pub models: Vec<String>,
    pub all_models: Vec<String>,
    pub default: Option<String>,
    pub using_omni_key: bool,
    pub items: Vec<AgentModelItem>,
}
#[derive(Default, Clone)]
pub struct Catalog {
    pub models: AgentModels,
    // Explicit selections from existing sessions still need their original route.
    all_items: Vec<AgentModelItem>,
    keys: HashMap<Option<i64>, ApiKey>,
}

#[derive(Default)]
struct AccountCache {
    // A load holds its epoch alive until publication, including across a global clear.
    epoch: Arc<()>,
    entries: HashMap<String, (Instant, Catalog)>,
}

type Account = (String, i64);
static CACHE: LazyLock<Mutex<HashMap<Account, AccountCache>>> = LazyLock::new(Default::default);

pub fn invalidate() {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

pub fn invalidate_for(origin: &str, uid: i64) {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).remove(&(origin.to_owned(), uid));
}

pub fn invalidate_entry(origin: &str, uid: i64, harness: &str) {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(account) = cache.get_mut(&(origin.to_owned(), uid)) {
        account.epoch = Arc::new(());
        account.entries.remove(harness);
    }
}

impl AccountCache {
    fn cached(&self, harness: &str) -> Option<Catalog> {
        self.entries.get(harness).filter(|(at, _)| at.elapsed() < Duration::from_secs(60))
            .map(|(_, catalog)| catalog.clone())
    }

    fn publish(&mut self, epoch: &Arc<()>, harness: &str, result: &Catalog) {
        if Arc::ptr_eq(epoch, &self.epoch) {
            self.entries.insert(harness.to_owned(), (Instant::now(), result.clone()));
        }
    }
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
        .filter(|g| (g.status.is_empty() || g.status == "active") && compatible(harness, &g.platform))
        .map(|g| AgentCandidate {
            group: g.id,
            platform: g.platform,
            allowlist: g.model_allowlist,
            own: keys.iter().find(|k| live(k, g.id) && k.name == AGENT_KEY_NAME).cloned(),
            other: keys.iter().find(|k| live(k, g.id) && k.name != AGENT_KEY_NAME).cloned(),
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
        "builtin" => !matches!(vendor, "" | "video" | "image" | "audio" | "embedding"),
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
        "openai" => Some("gpt-6.3-astra"),
        "anthropic" => Some("claude-opus-5-6"),
        "deepseek" => Some("deepseek-v4.1-flash"),
        "antigravity" | "gemini" => Some("gemini-helium"),
        "grok" => Some("grok-4.7"),
        "zhipu" => Some("glm-5.3"),
        "kimi" => Some("kimi-k3"),
        "qwen" => Some("qwen3.8-max"),
        "minimax" => Some("MiniMax-M4"),
        "mimo" => Some("mimo-v2.6-pro"),
        _ => None,
    };
    let Some(list) = allowlist else {
        return default.into_iter().map(str::to_owned).collect();
    };
    let Some(ids) = list.get("models").unwrap_or(list).as_array() else {
        return vec![];
    };
    ids.iter()
        .filter_map(Value::as_str)
        .filter_map(|id| {
            if let Some(prefix) = id.strip_suffix('*') {
                default.filter(|model| {
                    model
                        .get(..prefix.len())
                        .is_some_and(|p| p.eq_ignore_ascii_case(prefix))
                })
            } else {
                Some(id)
            }
        })
        .map(str::to_owned)
        .collect()
}

const VENDORS: &[&str] = &[
    "deepseek",
    "openai",
    "anthropic",
    "gemini",
    "grok",
    "kimi",
    "zhipu",
    "qwen",
    "minimax",
    "mimo",
];

// Compare aliases without ever rewriting the ID sent to the relay.
fn base_name(mut id: &str) -> &str {
    while let Some((base, suffix)) = id.rsplit_once('-') {
        if matches!(
            suffix,
            "minimal" | "low" | "medium" | "high" | "xhigh" | "c" | "t" | "build" | "latest"
        ) || (matches!(suffix.len(), 4 | 8) && suffix.bytes().all(|b| b.is_ascii_digit()))
        {
            id = base;
        } else if suffix.len() == 2
            && id.len() >= 11
            && id.as_bytes()[id.len() - 11] == b'-'
            && chrono::NaiveDate::parse_from_str(&id[id.len() - 10..], "%Y-%m-%d").is_ok()
        {
            id = &id[..id.len() - 11];
        } else {
            break;
        }
    }
    id
}

fn version(id: &str) -> Vec<u32> {
    id.trim_start_matches(|c: char| !c.is_ascii_digit())
        .split(['.', '-'])
        .map_while(|p| p.parse().ok())
        .collect()
}

// A slot takes only its first available alternative. A ranked list can
// contribute both models. Keep older, unlisted catalogs usable as well.
fn flagships<'a>(vendor: &str, items: Vec<&'a AgentModelItem>) -> Vec<&'a AgentModelItem> {
    let mut bases = BTreeMap::new();
    for item in items {
        let name = item.id.rsplit('/').next().unwrap().to_ascii_lowercase();
        let base = base_name(&name).to_owned();
        let entry = bases.entry(base.clone()).or_insert((name.clone(), item));
        let preference = |id: &str| (id == base, id == "deepseek-v4.1-flash-1214");
        if preference(&name) > preference(&entry.0) {
            *entry = (name, item);
        }
    }
    let mut choices: Vec<_> = bases.into_iter().map(|(base, (_, item))| (base, item)).collect();
    choices.sort_by_cached_key(|(id, _)| {
        let compact = vendor == "openai" && (id.contains("mini") || id.contains("nano"));
        (compact, std::cmp::Reverse(version(id)), id.len())
    });
    let slots: &[&[&str]] = match vendor {
        "anthropic" => &[
            &["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-*"],
            &[
                "claude-sonnet-5-6",
                "claude-sonnet-5-5",
                "claude-sonnet-5",
                "claude-sonnet-4-6",
                "claude-sonnet-4-*",
            ],
            &["claude-fable-5-2", "claude-fable-5-1", "claude-fable-5"],
        ],
        "deepseek" => &[
            &[
                "deepseek-v4.1-flash",
                "deepseek-v4-1-flash",
                "deepseek-v4-flash",
                "deepseek-flash",
            ],
            &["deepseek-v4.1-pro", "deepseek-v4-pro"],
        ],
        "openai" => &[&["gpt-6.3-astra"], &["gpt-6.2-sol"]],
        "gemini" => &[
            &["gemini-helium"],
            &[
                "gemini-4-neon",
                "gemini-4-carbon",
                "gemini-4-hydrogen",
                "gemini-4-argon",
                "gemini-3.5-flash",
                "gemini-3.1-pro",
                "gemini-2.5-pro",
                "gemini-2.5-flash",
            ],
        ],
        "grok" => &[&["grok-4.7"], &["grok-4.6", "grok-4.5"]],
        "kimi" => &[
            &["kimi-k3.1-pro", "kimi-k3.1"],
            &["kimi-k3", "kimi-k2.8", "kimi-k2.7-code", "kimi-k2.5"],
        ],
        _ => &[],
    };
    let ranked: &[&str] = match vendor {
        "zhipu" => &[
            "glm-5.4",
            "glm-5.3",
            "glm-5.3-flash",
            "glm-5.2",
            "glm-5.1",
            "glm-5",
            "glm-4.7",
            "glm-4.6",
        ],
        "qwen" => &[
            "qwen3.8-max",
            "qwen3.8-flash",
            "qwen3.7-plus",
            "qwen3.7-max",
            "qwen3.7-flash",
        ],
        "minimax" => &[
            "minimax-m4",
            "minimax-m4-highspeed",
            "minimax-m4-flash",
            "minimax-m3",
            "minimax-m3.1-flash",
            "minimax-m2.7",
            "minimax-m2.5",
        ],
        "mimo" => &["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.5-pro", "mimo-v2.5"],
        _ => &[],
    };
    let mut selected = Vec::new();
    for slot in slots {
        if let Some(index) = slot.iter().find_map(|name| {
            choices.iter().position(|(id, _)| match name.strip_suffix('*') {
                Some(prefix) => id.starts_with(prefix),
                None => id == name,
            })
        }) {
            selected.push(choices.remove(index).1);
        }
    }
    if vendor == "anthropic" && !selected.is_empty() {
        return selected;
    }
    if !ranked.is_empty() {
        choices.sort_by_key(|(id, _)| ranked.iter().position(|name| id == name).unwrap_or(usize::MAX));
    }
    selected.extend(choices.into_iter().take(2 - selected.len()).map(|(_, item)| item));
    selected
}

impl Catalog {
    fn add(&mut self, h: &str, group: Option<i64>, platform: &str, ids: Vec<String>, key: Option<ApiKey>) -> bool {
        let mut found = false;
        for id in ids {
            let family = tools::vendor(&id);
            let vendor = if family.is_empty() { platform } else { family };
            if !compatible(h, vendor)
                || !tools::chat_model(&id)
                || id.to_ascii_lowercase().contains("codex")
                || id.contains('*')
                || id.trim().is_empty()
            {
                continue;
            }
            if vendor == "openai" && family != "openai" {
                continue;
            }
            found = true;
            if self.all_items.iter().any(|i| i.id == id) {
                continue;
            }
            self.all_items.push(AgentModelItem {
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
        let mut groups = BTreeMap::new();
        for item in &self.all_items {
            let rank = VENDORS.iter().position(|v| *v == item.vendor).unwrap_or(VENDORS.len());
            groups
                .entry((rank, item.vendor.as_str()))
                .or_insert_with(Vec::new)
                .push(item);
        }
        for ((_, vendor), items) in groups {
            self.models.items.extend(flagships(vendor, items).into_iter().cloned());
        }
        self.models.models = self.models.items.iter().map(|i| i.id.clone()).collect();
        self.models.all_models = self.all_items.iter().map(|i| i.id.clone()).collect();
        self.models.default = self.models.models.first().cloned();
        self.models.using_omni_key = self.keys.contains_key(&None);
        self
    }
    pub async fn select(&self, s: &StationSession, uid: i64, requested: &str) -> Result<(ApiKey, AgentModelItem)> {
        let item = if requested.is_empty() || requested == "auto" {
            self.models.items.first()
        } else {
            self.all_items.iter().find(|i| i.id == requested)
        }
        .ok_or_else(|| Error::Api("Selected model is unavailable for this harness".into()))?;
        let (key, created) = match self.keys.get(&item.group_id) {
            Some(key) => (key.clone(), false),
            None => (create(s, uid, item.group_id.ok_or_else(super::not_available)?).await?, true),
        };
        if created { invalidate_for(s.client.origin(), uid); }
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
    let key = (s.client.origin().to_owned(), uid);
    let epoch = {
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let account = cache.entry(key.clone()).or_default();
        if let Some(catalog) = account.cached(harness) {
            return Ok(catalog);
        }
        account.epoch.clone()
    };
    let result = discover(s, uid, harness).await?;
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(account) = cache.get_mut(&key) {
        account.publish(&epoch, harness, &result);
    }
    Ok(result)
}

async fn discover(s: &StationSession, uid: i64, harness: &str) -> Result<Catalog> {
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
    if result.all_items.is_empty() {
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
    fn curated(ids: &[&str]) -> Vec<String> {
        let mut catalog = Catalog::default();
        catalog.add("builtin", None, "", ids.iter().map(|id| id.to_string()).collect(), None);
        catalog.finish().models.models
    }

    #[test]
    fn flagships_are_capped_per_vendor_and_keep_relay_spelling() {
        let expected = [
            "deepseek-v4.1-flash",
            "deepseek-v4-pro",
            "gpt-6.3-astra",
            "gpt-6.2-sol",
            "claude-opus-5-6",
            "claude-sonnet-5-6",
            "claude-fable-5-2",
            "gemini-helium",
            "gemini-4-neon",
            "grok-4.7",
            "grok-4.6",
            "kimi-k3.1-pro",
            "kimi-k3",
            "glm-5.4",
            "glm-5.3",
            "qwen3.8-max",
            "qwen3.8-flash",
            "MiniMax-M4",
            "MiniMax-M4-highspeed",
            "mimo-v2.6-pro",
            "mimo-v2.6-flash",
            "hunyuan-4.10",
            "hunyuan-4.9",
        ];
        let mut ids = vec![
            "claude-opus-5-5",
            "claude-sonnet-4-6",
            "claude-fable-5-1",
            "claude-haiku-5",
            "deepseek-v4.1-flash-1214",
            "deepseek-v4-1-flash",
            "gpt-9-mini",
            "gpt-9",
            "gemini-4-carbon",
            "gemini-helium-high",
            "grok-4.7-latest",
            "grok-4.5",
            "kimi-k3.1",
            "kimi-k2.8",
            "glm-5.4-20261201",
            "glm-5.3-flash",
            "qwen3.7-plus",
            "minimax-m4-flash",
            "MiniMax-M3",
            "mimo-v2.5-pro",
            "hunyuan-4.10-2026-11-01",
            "hunyuan-4.10-high",
            "hunyuan-4.8",
        ];
        ids.extend(expected.iter().rev());
        assert_eq!(curated(&ids), expected);
        assert_eq!(
            curated(&[
                "gemini-helium-minimal",
                "gemini-helium-low",
                "gemini-helium-medium",
                "gemini-helium-high",
                "gemini-helium-xhigh",
                "gemini-helium-c",
                "gemini-helium-t",
                "gemini-helium-build",
                "gemini-helium"
            ]),
            ["gemini-helium"]
        );
    }

    #[test]
    fn missing_flagships_use_slot_fallbacks_before_generic_versions() {
        assert_eq!(
            curated(&[
                "deepseek-v4-flash",
                "deepseek-v4-1-flash",
                "deepseek-v4.1-flash-1214",
                "deepseek-v4.1-pro",
                "deepseek-v4-pro",
                "gpt-6-nano",
                "gpt-6-mini",
                "relay/GPT-5",
                "claude-opus-4-6",
                "claude-opus-4-10",
                "claude-sonnet-4-9",
                "claude-sonnet-4-6",
                "claude-fable-5",
                "gemini-4-carbon",
                "gemini-4-hydrogen",
                "gemini-helium-high",
                "grok-4.7-latest",
                "grok-4.6-latest",
                "grok-4.5",
                "kimi-k3.1",
                "kimi-k2.7-code",
                "kimi-k2.5",
            ]),
            [
                "deepseek-v4.1-flash-1214",
                "deepseek-v4.1-pro",
                "relay/GPT-5",
                "gpt-6-mini",
                "claude-opus-4-10",
                "claude-sonnet-4-6",
                "claude-fable-5",
                "gemini-helium-high",
                "gemini-4-carbon",
                "grok-4.7-latest",
                "grok-4.6-latest",
                "kimi-k3.1",
                "kimi-k2.7-code",
            ]
        );
        assert_eq!(curated(&["claude-opus-5", "claude-opus-5-5"]), ["claude-opus-5-5"]);
        assert_eq!(unkeyed_models("minimax", Some(&json!(["minimax-*"]))), ["MiniMax-M4"]);
    }

    #[tokio::test]
    async fn gemini_discovery_is_read_only_and_hidden_models_keep_their_group_key() {
        for platform in ["gemini", "antigravity"] {
            let (origin, seen) = serve(vec![
                ok(json!({"items":[{"id":8,"name":"existing","status":"active","group_id":3,"key":"dummy"}]})),
                ok(json!([{"id":3,"name":"models","platform":platform}])),
                (
                    "200 OK",
                    json!({"models":[{"name":"models/gemini-2.5-flash"},
                    {"name":"models/gemini-helium"},{"name":"models/gemini-4-neon"}]})
                    .to_string(),
                ),
            ])
            .await;
            let tmp = tempfile::tempdir().unwrap();
            let s = session(tmp.path(), &origin);
            sign_in(&s, 3).await;
            let c = load(&s, 3, "builtin").await.unwrap();
            assert_eq!(c.models.models, ["gemini-helium", "gemini-4-neon"]);
            assert_eq!(c.select(&s, 3, "auto").await.unwrap().1.id, "gemini-helium");
            let (key, item) = c.select(&s, 3, "gemini-2.5-flash").await.unwrap();
            assert_eq!(
                (key.id, item.group_id, item.id.as_str()),
                (8, Some(3), "gemini-2.5-flash")
            );
            let requests = seen.await.unwrap();
            assert!(requests.iter().all(|r| r.starts_with("GET ")));
            assert!(requests[2].starts_with("GET /v1beta/models "));
        }
    }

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
        assert_eq!(c.models.models, ["deepseek-v4", "gpt-6.3-astra", "claude-opus-4-6"]);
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
        assert_eq!(unkeyed_models("openai", Some(&json!(["gpt-*"]))), ["gpt-6.3-astra"]);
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

    #[test]
    fn stale_load_cannot_overwrite_a_refreshed_or_recreated_account() {
        let mut account = AccountCache::default();
        let old = account.epoch.clone();
        let fresh = Catalog { models: agent_model_list(vec!["gpt-5.4".into()]), ..Default::default() };
        for mut next in [AccountCache::default(), {
            account.epoch = Arc::new(());
            account
        }] {
            next.publish(&next.epoch.clone(), "builtin", &fresh);
            next.publish(&old, "builtin", &Catalog::default());
            assert_eq!(next.cached("builtin").unwrap().models.models, fresh.models.models);
            next.publish(&old, "codex", &fresh);
            assert!(next.cached("codex").is_none());
        }
    }

    #[tokio::test]
    async fn refresh_while_probe_is_in_flight_prevents_stale_publication() {
        use crate::api::test_relay::serve_with;
        let rows = ok(json!({"items":[{"id":7,"is_omni":true,"status":"active","group_id":null,"name":"omni","key":"dummy"}]}));
        let mut requests = 0;
        let (origin, seen) = serve_with(vec![
            rows.clone(), ("200 OK", json!({"data":[{"id":"gpt-5.4"}]}).to_string()),
            rows, ("200 OK", json!({"data":[{"id":"gpt-6.2-sol"}]}).to_string()),
        ], move |req| {
            requests += 1;
            if requests == 2 {
                let host = req.lines().find_map(|line| line.split_once(':')
                    .filter(|(name, _)| name.eq_ignore_ascii_case("host")).map(|(_, v)| v.trim())).unwrap();
                invalidate_entry(&format!("http://{host}"), 98, "builtin");
            }
        }).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 98).await;
        assert_eq!(load(&s, 98, "builtin").await.unwrap().models.models, ["gpt-5.4"]);
        assert_eq!(load(&s, 98, "builtin").await.unwrap().models.models, ["gpt-6.2-sol"]);
        assert_eq!(load(&s, 98, "builtin").await.unwrap().models.models, ["gpt-6.2-sol"]);
        assert!(seen.await.unwrap().iter().all(|req| req.starts_with("GET ")));
    }

    #[tokio::test]
    async fn cache_reuses_fresh_catalog_and_invalidates_on_explicit_clear() {
        let (origin, seen) = serve(vec![
            ok(json!({"items":[{"id":7,"is_omni":true,"status":"active","group_id":null,"name":"omni","key":"dummy"}]})),
            ("200 OK", json!({"data":[{"id":"gpt-6.3-astra"}]}).to_string()),
            ok(json!({"items":[{"id":7,"is_omni":true,"status":"active","group_id":null,"name":"omni","key":"dummy"}]})),
            ("200 OK", json!({"data":[{"id":"gpt-6.2-sol"}]}).to_string()),
        ]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 99).await;
        let first = load(&s, 99, "builtin").await.unwrap();
        invalidate_for(&origin, 101);
        invalidate_for("another-origin", 99);
        invalidate_entry(&origin, 99, "codex");
        let cached = load(&s, 99, "builtin").await.unwrap();
        assert_eq!(first.models.models, ["gpt-6.3-astra"]);
        assert_eq!(cached.models.models, ["gpt-6.3-astra"]);
        invalidate_entry(&origin, 99, "builtin");
        let refreshed = load(&s, 99, "builtin").await.unwrap();
        assert_eq!(refreshed.models.models, ["gpt-6.2-sol"]);
        assert_eq!(seen.await.unwrap().len(), 4);
    }
}
