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
    #[serde(default)]
    pub is_flagship: bool,
}
#[derive(Serialize, Default, Debug, Clone)]
pub struct AgentModels {
    pub models: Vec<String>,
    pub all_models: Vec<String>,
    pub default: Option<String>,
    pub using_omni_key: bool,
    pub items: Vec<AgentModelItem>,
    #[serde(default)]
    pub recommended: Vec<String>,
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
        "builtin" | "claude" | "dsh" | "pi" | "grok" | "kimi" | "qwen" | "zcode" | "opencode" => !matches!(vendor, "" | "video" | "image" | "audio" | "embedding"),
        "codex" => vendor == "openai",
        "antigravity" => ToolId::Antigravity.platforms().contains(&vendor),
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
                is_flagship: false,
            });
        }
        found
    }
    fn finish(mut self) -> Self {
        let mut groups = BTreeMap::new();
        let source_items = self.all_items.clone();
        for item in &source_items {
            let rank = VENDORS.iter().position(|v| *v == item.vendor).unwrap_or(VENDORS.len());
            groups
                .entry((rank, item.vendor.as_str()))
                .or_insert_with(Vec::new)
                .push(item);
        }
        for ((_, vendor), items) in groups {
            let selected = flagships(vendor, items.clone());
            let selected_ids: std::collections::HashSet<_> = selected.iter().map(|i| i.id.as_str()).collect();
            for item in &mut self.all_items {
                if item.vendor == vendor && selected_ids.contains(item.id.as_str()) { item.is_flagship = true; }
            }
            let mut ordered = selected.into_iter().cloned().collect::<Vec<_>>();
            let mut rest = items.into_iter().filter(|i| !selected_ids.contains(i.id.as_str())).cloned().collect::<Vec<_>>();
            rest.sort_by_key(|i| std::cmp::Reverse(version(&i.id)));
            ordered.extend(rest);
            self.models.items.extend(ordered);
        }
        self.models.models = self.models.items.iter().map(|i| i.id.clone()).collect();
        self.models.all_models = self.models.models.clone();
        self.models.default = self.models.models.first().cloned();
        self.models.recommended = self.models.items.iter().filter(|i| i.is_flagship).map(|i| i.id.clone()).collect();
        self.models.using_omni_key = false;
        self
    }
    pub async fn select(
        &self,
        s: &StationSession,
        uid: i64,
        requested: &str,
    ) -> Result<(String, AgentModelItem)> {
        let item = if requested.is_empty() || requested == "auto" {
            self.models.items.first()
        } else {
            self.all_items.iter().find(|i| i.id == requested)
        }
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

pub fn local_catalog(harness: &str) -> Catalog {
    let mut ids: Vec<String> = match harness {
        "claude" => vec!["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
        "codex" => vec!["gpt-5.4", "gpt-5.3-codex", "o3", "o4-mini"],
        "antigravity" => vec!["gemini-2.5-pro", "gemini-2.5-flash", "claude-sonnet-4-6", "claude-opus-4-6"],
        "grok" => vec!["grok-4", "grok-3", "grok-code-fast-1"],
        "kimi" => vec!["kimi-k2.5", "kimi-for-coding"],
        "qwen" => vec!["qwen3-coder-plus", "qwen3-max"],
        "zcode" => vec!["glm-5", "glm-4.7"],
        "opencode" => vec!["claude-sonnet-4-6", "claude-opus-4-6", "gpt-5.4", "gemini-2.5-pro", "deepseek-chat"],
        _ => Vec::new(),
    }.into_iter().map(String::from).collect();
    if harness == "opencode" {
        let path = crate::tools::home_dir().join(".config/opencode/opencode.json");
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(providers) = value.get("provider").and_then(|v| v.as_object()) {
                    for provider in providers.values() {
                        if let Some(models) = provider.get("models").and_then(|v| v.as_object()) {
                            ids.extend(models.keys().filter(|id| !id.trim().is_empty()).cloned());
                        }
                    }
                }
            }
        }
    }
    if harness == "antigravity" {
        return catalog_from_models(harness, ids);
    }
    let mut c = Catalog::default();
    c.add(harness, None, "", ids);
    let c = c.finish();
    if c.models.models.is_empty() && super::supports_local_account(harness) {
        return catalog_from_models(harness, vec!["claude-sonnet-4-6".into()]);
    }
    c
}

pub fn catalog_from_models(harness: &str, ids: Vec<String>) -> Catalog {
    let mut c = Catalog::default();
    let mut accepted = Vec::new();
    for id in ids {
        if tools::chat_model(&id) && !id.trim().is_empty() {
            accepted.push(id);
        }
    }
    if harness == "antigravity" {
        for id in &accepted {
            if !c.all_items.iter().any(|item| item.id == *id) {
                c.all_items.push(AgentModelItem { id: id.clone(), vendor: tools::vendor(id).into(), group_id: None, is_omni: false, is_flagship: false });
            }
        }
    } else {
        c.add(harness, None, "", accepted.clone());
    }
    for id in accepted {
        if !c.all_items.iter().any(|item| item.id == id) {
            c.all_items.push(AgentModelItem { id, vendor: "custom".into(), group_id: None, is_omni: false, is_flagship: false });
        }
    }
    c.finish()
}

async fn discover(s: &StationSession, uid: i64, harness: &str) -> Result<Catalog> {
    let mut retried = false;
    let ids = loop {
        let token = s.desktop_gateway_token(uid, Duration::from_secs(5 * 60), false).await?;
        match s.client.probe_models(&token, harness == "antigravity").await {
            Ok(ids) => break ids,
            Err(error) => {
                let unauthorized = matches!(&error, Error::Unauthorized)
                    || matches!(&error, Error::Api(message) if message.contains("HTTP 401"));
                if !unauthorized {
                    return Err(error);
                }
                // A later probe may already have installed a working replacement.
                s.evict_desktop_gateway_token_if(uid, &token).await;
                if retried {
                    return Err(error);
                }
                retried = true;
            }
        }
    };
    let mut result = Catalog::default();
    result.add(harness, None, "", ids);
    if result.all_items.is_empty() {
        return Err(super::not_available());
    }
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
    use crate::{
        api::test_relay::{serve, serve_with},
        session::tests::{accept_request, gateway, respond, session, sign_in},
    };
    use serde_json::json;
    fn curated(ids: &[&str]) -> Vec<String> {
        let mut catalog = Catalog::default();
        catalog.add("builtin", None, "", ids.iter().map(|id| id.to_string()).collect());
        catalog.finish().models.models
    }

    #[test]
    fn flagships_are_first_per_vendor_and_keep_relay_spelling() {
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
        let actual = curated(&ids);
        for id in expected { assert!(actual.contains(&id.to_string()), "missing {id}"); }
        assert!(actual.len() > expected.len());
        let compact = curated(&[
                "gemini-helium-minimal",
                "gemini-helium-low",
                "gemini-helium-medium",
                "gemini-helium-high",
                "gemini-helium-xhigh",
                "gemini-helium-c",
                "gemini-helium-t",
                "gemini-helium-build",
                "gemini-helium"
            ]);
        assert_eq!(&compact[..1], ["gemini-helium"]);
    }

    #[test]
    fn missing_flagships_use_slot_fallbacks_before_generic_versions() {
        let actual = curated(&[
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
            ]);
        for id in ["deepseek-v4.1-flash-1214", "deepseek-v4.1-pro", "relay/GPT-5", "gpt-6-mini", "claude-opus-4-10", "claude-sonnet-4-6", "claude-fable-5", "gemini-helium-high", "gemini-4-carbon", "grok-4.7-latest", "grok-4.6-latest", "kimi-k3.1", "kimi-k2.7-code"] { assert!(actual.contains(&id.to_string()), "missing {id}"); }
        let claude = curated(&["claude-opus-5", "claude-opus-5-5"]);
        assert_eq!(&claude[..1], ["claude-opus-5-5"]);
        assert_eq!(curated(&["MiniMax-M4"]), ["MiniMax-M4"]);
    }

    fn models(id: &str) -> (&'static str, String) {
        ("200 OK", json!({"data":[{"id":id}]}).to_string())
    }

    fn assert_gateway_only(requests: &[String]) {
        assert!(requests.iter().all(|r| {
            r.starts_with("POST /api/v1/desktop/gateway-token ")
                || r.starts_with("GET /v1/models ")
                || r.starts_with("GET /v1beta/models ")
        }));
    }

    #[tokio::test]
    async fn gemini_discovery_preserves_hidden_model_selection() {
        for harness in ["builtin", "antigravity"] {
            let ids = ["gemini-2.5-flash", "gemini-helium", "gemini-4-neon"];
            let (body, route, header) = if harness == "antigravity" {
                (
                    json!({"models": ids.map(|id| json!({"name": format!("models/{id}")}))}),
                    "GET /v1beta/models ",
                    "x-goog-api-key: cb_dt_gemini",
                )
            } else {
                (
                    json!({"data": ids.map(|id| json!({"id": id}))}),
                    "GET /v1/models ",
                    "authorization: bearer cb_dt_gemini",
                )
            };
            let (origin, seen) = serve(vec![gateway("cb_dt_gemini"), ("200 OK", body.to_string())]).await;
            let tmp = tempfile::tempdir().unwrap();
            let s = session(tmp.path(), &origin);
            sign_in(&s, 3).await;
            let c = load(&s, 3, harness).await.unwrap();
            assert_eq!(&c.models.models[..2], ["gemini-helium", "gemini-4-neon"]);
            assert!(c.models.models.contains(&"gemini-2.5-flash".to_string()));
            assert_eq!(c.select(&s, 3, "auto").await.unwrap().1.id, "gemini-helium");
            let (token, item) = c.select(&s, 3, "gemini-2.5-flash").await.unwrap();
            assert_eq!(token, "cb_dt_gemini");
            assert_eq!(item.id, "gemini-2.5-flash");
            assert_eq!(item.group_id, None);
            assert!(!item.is_omni && !c.models.using_omni_key);
            let requests = seen.await.unwrap();
            assert_gateway_only(&requests);
            assert!(requests[1].starts_with(route));
            assert!(requests[1].to_ascii_lowercase().contains(header));
        }
    }

    #[test]
    fn catalog_selection_has_no_key_state_and_direct_models_are_not_omni() {
        let models = curated(&["gpt-6.3-astra", "deepseek-chat", "deepseek-v4.1", "gpt-image-1"]);
        assert_eq!(models, ["deepseek-v4.1", "deepseek-chat", "gpt-6.3-astra"]);
        let models = agent_model_list(vec!["gpt-6.3-astra".into()]);
        assert!(!models.using_omni_key);
        assert!(!models.items[0].is_omni);
    }

    #[tokio::test]
    async fn load_and_select_use_gateway_token_without_api_key_calls() {
        let (origin, seen) = serve(vec![gateway("cb_dt_catalog"), models("gpt-6.3-astra")]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 41).await;
        let c = load(&s, 41, "codex").await.unwrap();
        assert!(c.select(&s, 41, "missing").await.is_err());
        let (token, item) = c.select(&s, 41, "auto").await.unwrap();
        assert_eq!(token, "cb_dt_catalog");
        assert_eq!(item.id, "gpt-6.3-astra");
        assert!(!item.is_omni && !c.models.using_omni_key);
        assert_gateway_only(&seen.await.unwrap());
    }

    #[tokio::test]
    async fn model_probe_401_refreshes_gateway_once_and_does_not_fallback_to_keys() {
        let (origin, seen) = serve(vec![
            gateway("cb_dt_stale"),
            ("401 Unauthorized", "{}".into()),
            gateway("cb_dt_fresh"),
            models("gpt-6.3-astra"),
        ]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 42).await;
        let c = load(&s, 42, "codex").await.unwrap();
        assert_eq!(c.select(&s, 42, "auto").await.unwrap().0, "cb_dt_fresh");
        let requests = seen.await.unwrap();
        assert_gateway_only(&requests);
        assert_eq!(requests.iter().filter(|r| r.starts_with("POST ")).count(), 2);
        assert!(requests[1].contains("cb_dt_stale"));
        assert!(requests[3].contains("cb_dt_fresh"));
    }

    #[tokio::test]
    async fn consecutive_401s_and_failed_refresh_leave_no_rejected_token_cached() {
        for second_rejection in [true, false] {
            let mut replies = vec![gateway("cb_dt_first"), ("401 Unauthorized", "{}".into())];
            if second_rejection {
                replies.extend([gateway("cb_dt_second"), ("401 Unauthorized", "{}".into())]);
            } else {
                replies.push(("503 Service Unavailable", "{}".into()));
            }
            replies.push(gateway("cb_dt_next"));
            let (origin, seen) = serve(replies).await;
            let tmp = tempfile::tempdir().unwrap();
            let s = session(tmp.path(), &origin);
            sign_in(&s, 43).await;
            let error = load(&s, 43, "builtin").await.err().unwrap();
            if second_rejection {
                assert!(error.to_string().contains("HTTP 401"));
            }
            assert_eq!(s.desktop_gateway_token(43, Duration::ZERO, false).await.unwrap(), "cb_dt_next");
            let requests = seen.await.unwrap();
            assert_gateway_only(&requests);
            assert_eq!(requests.iter().filter(|r| r.starts_with("GET ")).count(), if second_rejection { 2 } else { 1 });
        }
    }

    #[tokio::test]
    async fn late_401_reuses_a_concurrently_refreshed_token() {
        tokio::time::timeout(Duration::from_secs(10), async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let tmp = tempfile::tempdir().unwrap();
            let s = Arc::new(session(tmp.path(), &origin));
            sign_in(&s, 44).await;
            let station = s.clone();
            let probe = tokio::spawn(async move { load(&station, 44, "builtin").await });
            let mint = "POST /api/v1/desktop/gateway-token ";
            respond(accept_request(&listener, mint).await, gateway("cb_dt_first")).await;
            let late = accept_request(&listener, "GET /v1/models ").await;
            let station = s.clone();
            let refresh = tokio::spawn(async move {
                station.desktop_gateway_token(44, Duration::ZERO, true).await
            });
            respond(accept_request(&listener, mint).await, gateway("cb_dt_new")).await;
            assert_eq!(refresh.await.unwrap().unwrap(), "cb_dt_new");
            respond(late, ("401 Unauthorized", "{}".into())).await;
            respond(accept_request(&listener, "GET /v1/models ").await, models("gpt-5.4")).await;
            let c = probe.await.unwrap().unwrap();
            assert_eq!(c.select(&s, 44, "").await.unwrap().0, "cb_dt_new");
        }).await.expect("late 401 stalled");
    }

    #[tokio::test]
    async fn unsupported_gateway_and_failed_probe_never_provision_keys() {
        for missing in [true, false] {
            let replies = if missing {
                vec![("404 Not Found", "{}".into())]
            } else {
                vec![gateway("cb_dt_denied"), ("403 Forbidden", "{}".into())]
            };
            let (origin, seen) = serve(replies).await;
            let tmp = tempfile::tempdir().unwrap();
            let s = session(tmp.path(), &origin);
            sign_in(&s, 45).await;
            let message = load(&s, 45, "codex").await.err().unwrap().to_string();
            if missing {
                assert!(message.contains("Upgrade Relay") || message.contains("升级 Relay"));
            } else {
                assert!(message.contains("403"));
            }
            assert_gateway_only(&seen.await.unwrap());
        }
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
        let mut requests = 0;
        let (origin, seen) = serve_with(vec![
            gateway("cb_dt_catalog"),
            models("gpt-5.4"),
            models("gpt-6.2-sol"),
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
        assert_gateway_only(&seen.await.unwrap());
    }

    #[tokio::test]
    async fn cache_reuses_fresh_catalog_and_invalidates_on_explicit_clear() {
        let (origin, seen) = serve(vec![
            gateway("cb_dt_cache"),
            models("gpt-6.3-astra"),
            models("gpt-6.2-sol"),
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
        assert_eq!(seen.await.unwrap().len(), 3);
    }
}
