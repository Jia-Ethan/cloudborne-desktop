//! Discover models through Relay's short-lived Desktop Direct Gateway Token.
use crate::{
    error::{Error, Result},
    session::StationSession,
    tools::{self, ToolId},
};
use serde::Serialize;
use std::{collections::{BTreeMap, HashMap}, sync::{Arc, LazyLock, Mutex}, time::{Duration, Instant}};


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
    all_items: Vec<AgentModelItem>,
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
    fn add(&mut self, h: &str, group: Option<i64>, platform: &str, ids: Vec<String>) -> bool {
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
                is_omni: false,
            });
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
        self.models.using_omni_key = false;
        self
    }
    pub async fn select(&self, s: &StationSession, uid: i64, requested: &str) -> Result<(String, AgentModelItem)> {
        let item = if requested.is_empty() || requested == "auto" { self.models.items.first() } else { self.all_items.iter().find(|i| i.id == requested) }
            .ok_or_else(|| Error::Api("Selected model is unavailable for this harness".into()))?;
        let token = s.desktop_gateway_token(uid, Duration::from_secs(30 * 60), false).await?;
        Ok((token, item.clone()))
    }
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
    let gemini = harness == "antigravity";
    let token = s.desktop_gateway_token(uid, Duration::from_secs(5 * 60), false).await?;
    let ids = match c.probe_models(&token, gemini).await {
        Ok(ids) => ids,
        Err(error) => {
            let retry = matches!(&error, Error::Unauthorized) || matches!(&error, Error::Api(message) if message.contains("401"));
            if !retry { return Err(error); }
            s.evict_desktop_gateway_token_if(uid, &token).await;
            let refreshed = s.desktop_gateway_token(uid, Duration::from_secs(5 * 60), true).await?;
            c.probe_models(&refreshed, gemini).await?
        }
    };
    let mut result = Catalog::default();
    result.add(harness, None, "", ids);
    if result.all_items.is_empty() { return Err(super::not_available()); }
    Ok(result.finish())
}

#[cfg(test)]
pub fn agent_model_list(ids: Vec<String>) -> AgentModels {
    let mut c = Catalog::default();
    c.add("codex", Some(1), "openai", ids);
    c.finish().models
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{api::test_relay::{ok, serve}, session::tests::{session, sign_in}};
    use serde_json::json;
    fn curated(ids: &[&str]) -> Vec<String> {
        let mut c = Catalog::default();
        c.add("builtin", None, "", ids.iter().map(|s| s.to_string()).collect());
        c.finish().models.models
    }

    #[test]
    fn flagships_are_capped_per_vendor_and_keep_relay_spelling() {
        let models = curated(&[
            "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1", "claude-opus-5-6",
            "claude-sonnet-5-6", "gemini-helium", "gemini-4-neon", "grok-4.7",
        ]);
        assert_eq!(models, [
            "gpt-6.3-astra", "gpt-6.2-sol", "claude-opus-5-6", "claude-sonnet-5-6",
            "gemini-helium", "gemini-4-neon", "grok-4.7",
        ]);
        assert!(models.iter().any(|id| *id == "gpt-6.3-astra"));
    }

    #[test]
    fn missing_flagships_use_slot_fallbacks_before_generic_versions() {
        assert_eq!(
            curated(&[
                "gpt-6-mini", "relay/GPT-5", "claude-opus-4-6", "claude-sonnet-4-6",
                "gemini-4-carbon", "gemini-helium-high", "grok-4.6-latest",
            ]),
            ["relay/GPT-5", "gpt-6-mini", "claude-opus-4-6", "claude-sonnet-4-6",
             "gemini-helium-high", "gemini-4-carbon", "grok-4.6-latest"]
        );
    }

    #[test]
    fn catalog_selection_has_no_key_state_and_direct_models_are_not_omni() {
        let mut c = Catalog::default();
        c.add("codex", Some(1), "openai", vec!["gpt-6.3-astra".into()]);
        let models = c.finish().models;
        assert!(!models.using_omni_key);
        assert!(!models.items[0].is_omni);
    }
    #[tokio::test]
    async fn load_and_select_use_gateway_token_without_api_key_calls() {
        let (o, seen) = serve(vec![
            ok(json!({"token":"cb_dt_catalog","expires_at":"2099-01-01T00:00:00Z","expires_in":7200})),
            ("200 OK", json!({"data":[{"id":"gpt-6.3-astra"}]}).to_string()),
        ]).await;
        let t = tempfile::tempdir().unwrap();
        let s = session(t.path(), &o);
        sign_in(&s, 41).await;
        let c = load(&s, 41, "codex").await.unwrap();
        let (token, item) = c.select(&s, 41, "auto").await.unwrap();
        assert_eq!(token, "cb_dt_catalog");
        assert_eq!(item.id, "gpt-6.3-astra");
        assert!(!item.is_omni);
        let requests = seen.await.unwrap();
        assert!(requests.iter().all(|x| !x.starts_with("POST /api/v1/keys ")));
    }
    #[tokio::test]
    async fn model_probe_401_refreshes_gateway_once_and_does_not_fallback_to_keys() {
        let (o, seen) = serve(vec![
            ok(json!({"token":"cb_dt_stale","expires_at":"2099-01-01T00:00:00Z","expires_in":7200})),
            ("401 Unauthorized", "{}".into()),
            ok(json!({"token":"cb_dt_fresh","expires_at":"2099-01-01T00:00:00Z","expires_in":7200})),
            ("200 OK", json!({"data":[{"id":"gpt-6.3-astra"}]}).to_string()),
        ]).await;
        let t = tempfile::tempdir().unwrap();
        let s = session(t.path(), &o);
        sign_in(&s, 42).await;
        let c = load(&s, 42, "codex").await.unwrap();
        assert_eq!(c.select(&s, 42, "auto").await.unwrap().0, "cb_dt_fresh");
        let requests = seen.await.unwrap();
        assert_eq!(requests.iter().filter(|x| x.starts_with("POST /api/v1/desktop/gateway-token ")).count(), 2);
        assert!(requests.iter().all(|x| !x.starts_with("POST /api/v1/keys ")));
    }

    #[test]
    fn stale_load_cannot_overwrite_a_refreshed_or_recreated_account() {
        let mut account = AccountCache::default();
        let old = account.epoch.clone();
        let fresh = Catalog { models: agent_model_list(vec!["gpt-6.3-astra".into()]), ..Default::default() };
        account.publish(&account.epoch.clone(), "builtin", &fresh);
        account.epoch = Arc::new(());
        account.publish(&old, "builtin", &Catalog::default());
        assert_eq!(account.cached("builtin").unwrap().models.models, fresh.models.models);
    }

    #[tokio::test]
    async fn cache_reuses_fresh_catalog_and_invalidates_on_explicit_clear() {
        let (origin, seen) = serve(vec![
            ok(json!({"token":"cb_dt_cache_1","expires_at":"2099-01-01T00:00:00Z","expires_in":7200})),
            ("200 OK", json!({"data":[{"id":"gpt-6.3-astra"}]}).to_string()),
            ok(json!({"token":"cb_dt_cache_2","expires_at":"2099-01-01T00:00:00Z","expires_in":7200})),
            ("200 OK", json!({"data":[{"id":"gpt-6.2-sol"},{"id":"gpt-6.3-astra"}]}).to_string()),
        ]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 99).await;
        let first = load(&s, 99, "codex").await.unwrap();
        let cached = load(&s, 99, "codex").await.unwrap();
        assert_eq!(first.models.models, cached.models.models);
        invalidate_entry(&origin, 99, "codex");
        s.evict_desktop_gateway_token_if(99, "cb_dt_cache_1").await;
        let refreshed = load(&s, 99, "codex").await.unwrap();
        assert_eq!(refreshed.models.models, ["gpt-6.3-astra", "gpt-6.2-sol"]);
        assert_eq!(seen.await.unwrap().len(), 4);
    }
}
