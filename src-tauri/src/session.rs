//! Login session. Requests that come back 401 refresh the access token once
//! and retry. Several accounts can be saved; requests go out as the active
//! one, and each account refreshes and signs out on its own (`accounts.rs`).
//!
//! Where the tokens and the device ID are kept:
//! - macOS: an owner-only file in the app's data folder. The app is signed
//!   ad hoc, so every update has a new code hash, and Keychain asks for the
//!   login password before it lets the new build read items the old build
//!   wrote. Users saw that prompt after every update.
//! - Windows and Linux: the OS credential store, which never prompts.

use std::collections::HashMap;
use std::future::Future;
use std::time::{Duration, Instant};
use std::sync::{Arc, Weak};
use std::path::PathBuf;

use serde::Serialize;
use tokio::sync::{Mutex, RwLock, RwLockReadGuard};

use crate::accounts::{self, AccountInfo, Accounts, ManagedAgentPat, PendingAgentRevoke};
use crate::api::{AdminConfig, AgentToken, Client, CreateAgentTokenRequest, Tokens, User};
use crate::desktop_auth::{Attempt, SharedDesktopAuth};
use crate::station::{NetworkConfig, StationInfo, NETWORK, PREFERENCE};
use crate::error::{Error, Result};
use crate::mcp::READONLY_SCOPES;

const DEVICE: &str = "device";
const ADMIN_CONFIG: &str = "admin";
const ASSISTANT_SOURCE: &str = "desktop_assistant";
const ASSISTANT_NAME: &str = "Cloudborne Desktop · Built-in Assistant";

fn load_admin_config(store: &dyn Store) -> Option<AdminConfig> {
    let raw = store.get(ADMIN_CONFIG).ok()??;
    serde_json::from_str::<AdminConfig>(&raw).ok().map(AdminConfig::normalized)
}

fn is_readonly_assistant(token: &AgentToken) -> bool {
    token.status == "active" && token.revoked_at.is_none() && token.source == ASSISTANT_SOURCE
        && token.scopes.len() == READONLY_SCOPES.len()
        && READONLY_SCOPES.iter().all(|scope| token.scopes.iter().any(|granted| granted == scope))
}

/// Named secrets: tokens, the account list and the device ID.
pub trait Store: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<String>>;
    fn set(&self, name: &str, value: &str) -> Result<()>;
    fn delete(&self, name: &str) -> Result<()>;
}

/// One owner-only file per name. The macOS store, and the one tests use.
pub struct FileStore {
    dir: PathBuf,
}

impl FileStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(format!("{name}.secret"))
    }
}

impl Store for FileStore {
    fn get(&self, name: &str) -> Result<Option<String>> {
        let s = crate::fsx::read_or_empty(&self.path(name))?;
        Ok((!s.is_empty()).then_some(s))
    }

    fn set(&self, name: &str, value: &str) -> Result<()> {
        crate::fsx::write_private(&self.path(name), value)
    }

    fn delete(&self, name: &str) -> Result<()> {
        let p = self.path(name);
        match std::fs::remove_file(&p) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(Error::io(&p, e)),
        }
    }
}

#[cfg(target_os = "macos")]
fn os_store() -> Box<dyn Store> {
    let base = dirs::data_dir().unwrap_or_else(|| crate::tools::home_dir().join(".cloudborne-desktop"));
    // Debug builds keep their own files so they never sign the installed app out.
    let app = if cfg!(debug_assertions) { "cn.cloudborne.desktop.dev" } else { "cn.cloudborne.desktop" };
    Box::new(FileStore::new(base.join(app)))
}

// Debug builds keep their own entries so they never touch the installed app's session.
#[cfg(not(target_os = "macos"))]
const SERVICE: &str = if cfg!(debug_assertions) { "cn.cloudborne.desktop.dev" } else { "cn.cloudborne.desktop" };

#[cfg(not(target_os = "macos"))]
struct KeyringStore;

#[cfg(not(target_os = "macos"))]
impl KeyringStore {
    fn entry(name: &str) -> Result<keyring::Entry> {
        keyring::Entry::new(SERVICE, name).map_err(|e| Error::Keychain(e.to_string()))
    }
}

#[cfg(not(target_os = "macos"))]
impl Store for KeyringStore {
    fn get(&self, name: &str) -> Result<Option<String>> {
        match Self::entry(name)?.get_password() {
            Ok(s) => Ok(Some(s)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(Error::Keychain(e.to_string())),
        }
    }

    fn set(&self, name: &str, value: &str) -> Result<()> {
        Self::entry(name)?.set_password(value).map_err(|e| Error::Keychain(e.to_string()))
    }

    fn delete(&self, name: &str) -> Result<()> {
        match Self::entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(Error::Keychain(e.to_string())),
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn os_store() -> Box<dyn Store> {
    Box::new(KeyringStore)
}

/// Random per-install ID, stored next to the session. The relay binds
/// sessions to it, so a changed ID signs every account out. It is the same for
/// all accounts. If it cannot be read, a one-off ID is used for this run and
/// the stored one is left alone.
fn device_id(store: &dyn Store) -> String {
    match store.get(DEVICE) {
        Ok(Some(id)) if uuid::Uuid::parse_str(&id).is_ok() => id,
        Ok(_) => {
            let id = uuid::Uuid::new_v4().to_string();
            let _ = store.set(DEVICE, &id);
            id
        }
        Err(_) => uuid::Uuid::new_v4().to_string(),
    }
}

/// Where switching to a saved account ended up.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SwitchOutcome {
    Done { user: User },
    /// Signed in again with the remembered password, which needs a 2FA code next.
    TwoFactor { email_masked: String },
    /// The account needs its password again; the previous one stays active.
    SignedOut { email: String },
}

/// A login waiting for its 2FA code, and the password to remember once it is done.
pub struct Pending2fa {
    pub temp_token: String,
    pub remember: Option<String>,
}

enum PasswordUpdate<'a> {
    Remember(&'a str),
    Forget,
    Keep,
}

/// A command holds a read guard for its entire operation. Switching takes
/// the write guard, so no command can combine a client with another store.
pub struct Session {
    current: RwLock<Arc<StationSession>>,
    store: Arc<dyn Store>,
    device: String,
}

#[derive(Serialize)]
pub struct StationSwitchResult {
    pub station: StationInfo,
    pub user: Option<User>,
    pub accounts: Vec<AccountInfo>,
}

pub struct StationSession {
    pub station: StationInfo,
    pub client: Client,
    store: Box<dyn Store>,
    accounts: Mutex<AccountState>,
    /// Serializes PAT provisioning with sign-in, sign-out and account removal.
    assistant_pat: Mutex<()>,
    /// Pending 2FA login between the two login steps.
    pub pending_2fa: Mutex<Option<Pending2fa>>,
}

// Only the account index can be serialized. All gateway state shares its
// lock, so checking a login and publishing a token are a single operation.
#[derive(Default)]
struct AccountState {
    saved: Accounts,
    gateway: HashMap<i64, GatewayEntry>,
}

#[derive(Default)]
struct GatewayEntry {
    epoch: u64,
    signing_out: Weak<()>,
    cached: Option<CachedDesktopGatewayToken>,
}

impl AccountState {
    fn invalidate(&mut self, uid: i64) -> &mut GatewayEntry {
        let entry = self.gateway.entry(uid).or_default();
        entry.epoch += 1;
        entry.cached = None;
        entry
    }

    // The caller holds assistant_pat through revocation. Dropping its only
    // strong reference also lifts the barrier on error or future cancellation.
    fn begin_sign_out(&mut self, uid: i64) -> Arc<()> {
        let guard = Arc::new(());
        self.invalidate(uid).signing_out = Arc::downgrade(&guard);
        guard
    }

    fn signed_in_gateway(&mut self, uid: i64) -> Result<&mut GatewayEntry> {
        self.saved.tokens(uid).ok_or(Error::Unauthorized)?;
        let entry = self.gateway.entry(uid).or_default();
        if entry.signing_out.strong_count() != 0 {
            return Err(Error::Unauthorized);
        }
        Ok(entry)
    }
}

struct CachedDesktopGatewayToken {
    token: String,
    expires_at: Instant,
}

impl CachedDesktopGatewayToken {
    fn validate(minted: crate::api::DesktopGatewayToken, min_remaining: Duration) -> Result<Self> {
        let invalid = || Error::Api(crate::lang::tr(
            "中转站返回了无效的桌面网关令牌或过期时间",
            "The relay returned an invalid desktop gateway token or expiry.",
        ).into());
        let payload = minted.token.strip_prefix("cb_dt_").ok_or_else(invalid)?;
        if payload.is_empty() || minted.token.len() > 128 || minted.expires_in <= 0
            || !payload.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return Err(invalid());
        }
        let now = Instant::now();
        // Instant's range differs by platform. Reject overflow in Unix seconds too.
        let utc_now = chrono::Utc::now();
        utc_now.timestamp().checked_add(minted.expires_in).ok_or_else(invalid)?;
        let ttl = Duration::from_secs(minted.expires_in as u64);
        let mut expires_at = now.checked_add(ttl).ok_or_else(invalid)?;
        if !minted.expires_at.is_empty() {
            let absolute = chrono::DateTime::parse_from_rfc3339(&minted.expires_at).map_err(|_| invalid())?;
            let remaining = absolute.signed_duration_since(utc_now).to_std().unwrap_or_default();
            expires_at = expires_at.min(now.checked_add(remaining).ok_or_else(invalid)?);
        }
        if expires_at <= now || expires_at.saturating_duration_since(now) < min_remaining {
            return Err(Error::Api(crate::lang::tr(
                "中转站返回的桌面网关令牌已过期或剩余有效期不足",
                "The relay returned an expired desktop gateway token or its lifetime is too short.",
            ).into()));
        }
        Ok(Self { token: minted.token, expires_at })
    }
}

impl Session {
    pub fn new() -> Result<Self> {
        let custom = std::env::var("CLOUDBORNE_ORIGIN").ok();
        let store: Box<dyn Store> = match std::env::var_os("CLOUDBORNE_HOME") {
            Some(home) => Box::new(FileStore::new(PathBuf::from(home).join(".cloudborne-desktop/store"))),
            None => os_store(),
        };
        Self::start(store.into(), custom.as_deref())
    }

    fn start(store: Arc<dyn Store>, custom: Option<&str>) -> Result<Self> {
        let station = StationInfo::initial(store.as_ref(), custom);
        let device = device_id(store.as_ref());
        let current = StationSession::load(station, store.clone(), &device)?;
        Ok(Self { current: RwLock::new(Arc::new(current)), store, device })
    }

    pub async fn current(&self) -> RwLockReadGuard<'_, Arc<StationSession>> {
        self.current.read().await
    }

    pub fn device_store_get(&self, name: &str) -> Result<Option<String>> { self.store.get(name) }
    pub fn device_store_set(&self, name: &str, value: &str) -> Result<()> { self.store.set(name, value) }
    pub fn device_store_delete(&self, name: &str) -> Result<()> { self.store.delete(name) }

    pub async fn set_network(&self, config: NetworkConfig) -> Result<NetworkConfig> {
        let mut current = self.current.write().await;
        // Passkey login can outlive the read guard. Keep its session and pending auth intact.
        let session = Arc::get_mut(&mut current).ok_or_else(|| Error::Other("Sign-in in progress, retry shortly".into()))?;
        let client = session.client.reconfigure(&self.device, config.clone())?;
        self.store.set(NETWORK, &serde_json::to_string(&config).map_err(|e| Error::Config(e.to_string()))?)?;
        session.client = client;
        Ok(config)
    }

    pub async fn switch_station(
        &self, id: &str, auth: &SharedDesktopAuth,
    ) -> Result<StationSwitchResult> {
        self.switch_to(StationInfo::builtin(id)?, auth).await
    }

    async fn switch_to(
        &self, station: StationInfo, auth: &SharedDesktopAuth,
    ) -> Result<StationSwitchResult> {
        let mut current = self.current.write().await;
        if !current.station.can_switch {
            return Err(Error::Other(crate::lang::tr(
                "已通过环境变量指定站点，无法切换", "Station switching is disabled by CLOUDBORNE_ORIGIN",
            ).into()));
        }
        // Start and cancel of long-running operations are serialized by
        // this gate. Their background tasks never wait for it to finish.
        auth.cancel();
        *current.pending_2fa.lock().await = None;
        if current.station != station {
            let next = StationSession::load(station.clone(), self.store.clone(), &self.device)?;
            self.store.set(PREFERENCE, station.id)?;
            *current = Arc::new(next);
        }
        // Publish the complete tuple before probing. Readers (including
        // station_get) need not wait for an unreachable relay.
        let current = tokio::sync::RwLockWriteGuard::downgrade(current);
        let user = match current.active().await {
            Some(id) => current.profile(id).await.ok(),
            None => None,
        };
        Ok(StationSwitchResult { station, user, accounts: current.list().await })
    }
}

impl StationSession {
    fn load(station: StationInfo, base: Arc<dyn Store>, device: &str) -> Result<Self> {
        let store: Box<dyn Store> = Box::new(accounts::StationStore {
            base: base.clone(), namespace: station.namespace(),
        });
        // The original ops endpoint is global. Never forward a CN token
        // there, or reuse global Access headers with a custom origin.
        let admin = if station.id == "global" {
            AdminConfig::resolve(
                load_admin_config(base.as_ref()),
                std::env::var("CLOUDBORNE_ADMIN_ORIGIN").ok().as_deref(),
                std::env::var("CLOUDBORNE_CF_ACCESS_CLIENT_ID").ok().as_deref(),
                std::env::var("CLOUDBORNE_CF_ACCESS_CLIENT_SECRET").ok().as_deref(),
                None,
            )
        } else {
            AdminConfig::resolve(
                load_admin_config(store.as_ref()), None, None, None,
                (station.id == "custom").then_some(station.origin.as_str()),
            )
        };
        Ok(Self {
            client: Client::configured(&station.origin, admin, device, NetworkConfig::load(base.as_ref()))?,
            station,
            accounts: Mutex::new(AccountState { saved: Accounts::load(store.as_ref()), ..Default::default() }),
            assistant_pat: Mutex::new(()),
            store,
            pending_2fa: Mutex::new(None),
        })
    }

    fn save_index(&self, a: &Accounts) {
        // The tokens are what matter; a stale list only costs a re-login later.
        let _ = a.save_index(self.store.as_ref());
    }

    /// The active account's id, when it is signed in.
    pub async fn active(&self) -> Option<i64> {
        self.accounts.lock().await.saved.active_signed_in()
    }

    pub async fn active_identified(&self) -> Result<i64> {
        let id = self.active().await.ok_or(Error::Unauthorized)?;
        if id != accounts::UNKNOWN {
            return Ok(id);
        }
        let user = self.profile(id).await?;
        if user.id != accounts::UNKNOWN && self.active().await == Some(user.id) {
            Ok(user.id)
        } else {
            Err(Error::Unauthorized)
        }
    }

    pub async fn is_logged_in(&self) -> bool {
        self.active().await.is_some()
    }

    async fn gateway_is_current(&self, uid: i64, epoch: u64) -> bool {
        self.accounts.lock().await.signed_in_gateway(uid).is_ok_and(|entry| entry.epoch == epoch)
    }

    pub async fn desktop_gateway_token(
        &self,
        uid: i64,
        min_remaining: Duration,
        force_refresh: bool,
    ) -> Result<String> {
        let epoch = {
            let mut state = self.accounts.lock().await;
            let entry = state.signed_in_gateway(uid)?;
            if !force_refresh {
                if let Some(cached) = &entry.cached {
                    let remaining = cached.expires_at.saturating_duration_since(Instant::now());
                    if !remaining.is_zero() && remaining >= min_remaining {
                        return Ok(cached.token.clone());
                    }
                }
            }
            entry.epoch
        };

        let minted = self.authed_as(uid, |access| async move {
            // A local sign-out must not trigger authed_as's HTTP 401 retry.
            if !self.gateway_is_current(uid, epoch).await {
                return Ok(None);
            }
            let result = self.client.desktop_gateway_token(&access).await;
            if matches!(result, Err(Error::Unauthorized)) && !self.gateway_is_current(uid, epoch).await {
                return Ok(None);
            }
            result.map(Some)
        }).await?.ok_or(Error::Unauthorized)?;
        let cached = CachedDesktopGatewayToken::validate(minted, min_remaining)?;
        let mut state = self.accounts.lock().await;
        let entry = state.signed_in_gateway(uid)?;
        if entry.epoch != epoch || cached.expires_at <= Instant::now() {
            return Err(Error::Unauthorized);
        }
        let token = cached.token.clone();
        entry.cached = Some(cached);
        Ok(token)
    }

    pub async fn evict_desktop_gateway_token_if(&self, uid: i64, rejected: &str) {
        let mut state = self.accounts.lock().await;
        if let Some(entry) = state.gateway.get_mut(&uid) {
            if entry.cached.as_ref().is_some_and(|cached| cached.token == rejected) {
                entry.cached = None;
            }
        }
    }

    pub async fn list(&self) -> Vec<AccountInfo> {
        self.accounts.lock().await.saved.list()
    }

    /// A finished login: saves the account and makes it active. With
    /// `remember` the password is kept for one-click sign-in later; without it
    /// any remembered one is forgotten.
    pub async fn add(&self, user: &User, t: Tokens, remember: Option<&str>) -> Result<()> {
        let _guard = self.assistant_pat.lock().await;
        {
            let mut accounts = self.accounts.lock().await;
            let password = remember.map_or(PasswordUpdate::Forget, PasswordUpdate::Remember);
            self.save_signed_in_account(&mut accounts, user, t, password)?;
        }
        self.retry_sign_in_revokes(user.id).await;
        Ok(())
    }

    pub(crate) async fn commit_passkey(
        &self,
        attempt: &mut Attempt<'_>,
        user: &User,
        tokens: Tokens,
    ) -> Result<()> {
        let refresh_token = tokens.refresh_token.clone();
        let result = async {
            let (_pat, mut accounts, mut pending_2fa) = tokio::select! {
                biased;
                error = attempt.cancelled() => return Err(error),
                guards = async {
                    let pat = self.assistant_pat.lock().await;
                    let accounts = self.accounts.lock().await;
                    let pending_2fa = self.pending_2fa.lock().await;
                    (pat, accounts, pending_2fa)
                } => guards,
            };
            attempt.commit(|| {
                self.save_signed_in_account(&mut accounts, user, tokens, PasswordUpdate::Keep)?;
                *pending_2fa = None;
                Ok(())
            })?;
            drop(pending_2fa);
            drop(accounts);
            self.retry_sign_in_revokes(user.id).await;
            Ok(())
        }.await;
        if result.is_err() {
            self.client.logout(refresh_token.as_deref()).await;
        }
        result
    }

    fn save_signed_in_account(
        &self,
        state: &mut AccountState,
        user: &User,
        t: Tokens,
        password: PasswordUpdate<'_>,
    ) -> Result<()> {
        accounts::save_tokens(self.store.as_ref(), user.id, &t)?;
        let has = match password {
            // Signing in worked either way; a password that failed to save is just not offered later.
            PasswordUpdate::Remember(pw) => accounts::save_password(self.store.as_ref(), user.id, pw).is_ok(),
            PasswordUpdate::Forget => {
                let _ = accounts::delete_password(self.store.as_ref(), user.id);
                false
            }
            PasswordUpdate::Keep => match accounts::load_password(self.store.as_ref(), user.id) {
                Ok(password) => password.is_some(),
                Err(_) => state.saved.get(user.id).is_some_and(|account| account.has_password),
            },
        };
        state.invalidate(user.id);
        let a = &mut state.saved;
        a.upsert(user.id, &user.email, &user.username, t);
        a.set_has_password(user.id, has);
        self.save_index(a);
        Ok(())
    }

    async fn retry_sign_in_revokes(&self, user_id: i64) {
        if self.retry_pending_agent_revokes(user_id).await.is_err() {
            eprintln!("cloudborne assistant: could not update pending PAT revocations");
        }
    }

    /// The remembered password and email of a saved account, if it has one.
    pub async fn saved_login(&self, user_id: i64) -> Option<(String, String)> {
        let email = self.accounts.lock().await.saved.get(user_id)?.email.clone();
        let pw = accounts::load_password(self.store.as_ref(), user_id).ok()??;
        Some((email, pw))
    }

    /// The relay turned a remembered password down (it was changed); stop offering it.
    pub async fn forget_password(&self, user_id: i64) {
        let _ = accounts::delete_password(self.store.as_ref(), user_id);
        self.accounts.lock().await.saved.set_has_password(user_id, false);
    }

    /// Fills in who account `id` is from its profile. A v0.8 session moves
    /// to its own entry here.
    async fn identify(&self, id: i64, user: &User) {
        let mut state = self.accounts.lock().await;
        if !state.saved.identify(id, user.id, &user.email, &user.username) {
            return;
        }
        if id != user.id {
            state.invalidate(id);
            state.invalidate(user.id);
            let a = &state.saved;
            let Some(t) = a.tokens(user.id).cloned() else { return };
            if accounts::save_tokens(self.store.as_ref(), user.id, &t).is_err() {
                // Keep the old entry; the move is tried again next launch.
                return;
            }
            // Removing the legacy entry before the index is durable would
            // strand the new token if the second write failed.
            if a.save_index(self.store.as_ref()).is_ok() {
                let _ = accounts::delete_tokens(self.store.as_ref(), id);
            }
        } else {
            self.save_index(&state.saved);
        }
    }

    /// The account's profile, refreshing its token if needed.
    pub async fn profile(&self, id: i64) -> Result<User> {
        let c = &self.client;
        let u = self.authed_as(id, |a| async move { c.profile(&a).await }).await?;
        self.identify(id, &u).await;
        Ok(u)
    }

    pub async fn profile_update(&self, payload: &serde_json::Value) -> Result<User> {
        let id = self.active().await.ok_or(Error::Unauthorized)?;
        let c = &self.client;
        let user = self.authed_as(id, |a| async move { c.profile_update(&a, payload).await }).await?;
        self.identify(id, &user).await;
        Ok(user)
    }

    pub async fn password_change(&self, old: &str, new: &str, revoke: bool) -> Result<serde_json::Value> {
        let _guard = self.assistant_pat.lock().await;
        let id = self.active_identified().await?;
        let c = &self.client;
        let result = self.authed_as(id, |a| async move { c.password_change(&a, old, new, revoke).await }).await?;
        let store = self.store.as_ref();
        let remembered = self.accounts.lock().await.saved.get(id).is_some_and(|account| account.has_password);
        if remembered {
            if accounts::save_password(store, id, new).is_err() {
                self.forget_password(id).await;
                return Err(Error::Other(crate::lang::tr(
                    "密码已修改，但本机无法保存新密码", "Password changed, but the new password could not be saved locally.",
                ).into()));
            }
        }
        if revoke {
            accounts::delete_agent_pat(store, id)?;
        }
        Ok(result)
    }

    pub async fn model_plaza(&self) -> Result<serde_json::Value> {
        let c = &self.client;
        match self.active().await {
            Some(id) => self.authed_as(id, |a| async move { c.model_plaza(Some(&a)).await }).await,
            None => c.model_plaza(None).await,
        }
    }

    /// Makes a saved account active. One whose token the relay turns down is
    /// marked signed out and the previous account stays active.
    pub async fn switch(&self, user_id: i64) -> Result<SwitchOutcome> {
        let prev = {
            let mut state = self.accounts.lock().await;
            let a = &mut state.saved;
            let acc = a.get(user_id).ok_or_else(|| Error::Other(crate::lang::tr("找不到这个账号", "Account not found").into()))?;
            if acc.tokens.is_none() {
                return Ok(SwitchOutcome::SignedOut { email: acc.email.clone() });
            }
            let prev = a.active.replace(user_id);
            self.save_index(a);
            prev
        };
        *self.pending_2fa.lock().await = None;
        match self.profile(user_id).await {
            Ok(user) => Ok(SwitchOutcome::Done { user }),
            Err(e) => {
                let mut state = self.accounts.lock().await;
                let a = &mut state.saved;
                if a.active == Some(user_id) {
                    a.active = prev;
                    self.save_index(a);
                }
                match e {
                    Error::Unauthorized => {
                        Ok(SwitchOutcome::SignedOut { email: a.get(user_id).map(|x| x.email.clone()).unwrap_or_default() })
                    }
                    e => Err(e),
                }
            }
        }
    }

    /// Signs an account out on the relay and forgets it. Removing the active
    /// account hands over to the next signed-in one; returns the new active id.
    pub async fn remove(&self, user_id: i64, on_remove: impl FnOnce(i64)) -> Result<Option<i64>> {
        let _guard = self.assistant_pat.lock().await;
        let signing_out = self.accounts.lock().await.begin_sign_out(user_id);
        self.clear_agent_pat(user_id).await?;
        let gone = {
            let mut state = self.accounts.lock().await;
            state.invalidate(user_id);
            drop(signing_out);
            let a = &mut state.saved;
            let gone = a.remove(user_id);
            on_remove(user_id);
            self.save_index(a);
            gone
        };
        if let Some(t) = gone.and_then(|g| g.tokens) {
            self.client.logout(t.refresh_token.as_deref()).await;
        }
        accounts::delete_tokens(self.store.as_ref(), user_id)?;
        let _ = accounts::delete_password(self.store.as_ref(), user_id);
        Ok(self.accounts.lock().await.saved.active_signed_in())
    }

    /// Signs the active account out on the relay. It stays in the list (with
    /// its remembered password, if any) so it is one click to come back; the
    /// next signed-in account takes over. Returns the new active id.
    pub async fn logout(&self, on_logout: impl FnOnce(i64)) -> Result<Option<i64>> {
        let _guard = self.assistant_pat.lock().await;
        let (id, signing_out) = {
            let mut state = self.accounts.lock().await;
            let Some(id) = state.saved.active else { return Ok(None) };
            (id, state.begin_sign_out(id))
        };
        self.clear_agent_pat(id).await?;
        let tokens = {
            let mut state = self.accounts.lock().await;
            state.invalidate(id);
            drop(signing_out);
            let a = &mut state.saved;
            let tokens = a.get(id).and_then(|x| x.tokens.clone());
            a.log_out(id);
            // Notify with the actual departing account before network cleanup
            // or a fallible token deletion can delay or interrupt sign-out.
            on_logout(id);
            self.save_index(a);
            tokens
        };
        if let Some(t) = tokens {
            self.client.logout(t.refresh_token.as_deref()).await;
        }
        accounts::delete_tokens(self.store.as_ref(), id)?;
        Ok(self.accounts.lock().await.saved.active_signed_in())
    }

    pub async fn ensure_agent_pat(&self, user_id: i64) -> Result<Option<String>> {
        let _guard = self.assistant_pat.lock().await;
        match self.provision_agent_pat(user_id).await {
            Ok(token) => Ok(Some(token)),
            Err(error @ (Error::AgentTokensUnsupported | Error::RelayUnavailable(_) | Error::Network(_))) => {
                let reason = match error {
                    Error::AgentTokensUnsupported => "PAT API unavailable".to_owned(),
                    Error::RelayUnavailable(status) => format!("HTTP {status}"),
                    _ => "network error".to_owned(),
                };
                eprintln!("cloudborne assistant: continuing without MCP ({reason})");
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    async fn provision_agent_pat(&self, user_id: i64) -> Result<String> {
        let c = &self.client;
        let stored = accounts::load_agent_pat(self.store.as_ref(), user_id)?;
        let existing = self.authed_as(user_id, |a| async move { c.agent_tokens_list(&a).await }).await?;
        let cached = stored.as_ref().filter(|pat| pat.origin == c.origin());
        let old = cached.and_then(|pat| existing.iter().find(|token| token.id == pat.id));
        if let Some(pat) = cached.filter(|pat| !pat.token.is_empty() && old.is_some_and(is_readonly_assistant)) {
            return Ok(pat.token.clone());
        }
        if let Some(pat) = stored.as_ref().filter(|pat| pat.origin != c.origin()) {
            self.record_pending_agent_revoke(user_id, pat.id, &pat.origin)?;
        }

        let req = &CreateAgentTokenRequest {
            name: ASSISTANT_NAME.into(),
            scopes: READONLY_SCOPES.map(String::from).to_vec(),
            expires_in_days: None,
            allowed_ips: None,
            source: Some(ASSISTANT_SOURCE.into()),
        };
        let created = self.authed_as(user_id, |a| async move { c.agent_token_create(&a, req).await }).await?;
        let id = created.agent_token.id;
        if created.token.is_empty() || !is_readonly_assistant(&created.agent_token) {
            self.revoke_or_track_agent_pat(user_id, id, c.origin()).await?;
            return Err(Error::Api(crate::lang::tr("中转站未返回只读助手令牌", "The relay did not return a read-only assistant token").into()));
        }
        let pat = ManagedAgentPat { id, token: created.token, origin: c.origin().into() };
        if let Err(error) = accounts::save_agent_pat(self.store.as_ref(), user_id, &pat) {
            self.revoke_or_track_agent_pat(user_id, id, c.origin()).await?;
            return Err(error);
        }
        if let Some(old) = old.filter(|old| old.id != id && old.status == "active") {
            self.revoke_or_track_agent_pat(user_id, old.id, c.origin()).await?;
        }
        Ok(pat.token)
    }

    async fn revoke_agent_pat(&self, user_id: i64, id: i64) -> Result<()> {
        let c = &self.client;
        self.authed_as(user_id, |a| async move { c.agent_token_revoke(&a, id).await }).await
    }

    fn record_pending_agent_revoke(&self, user_id: i64, id: i64, origin: &str) -> Result<()> {
        let mut pending = accounts::load_pending_agent_revokes(self.store.as_ref(), user_id)?;
        let record = PendingAgentRevoke { id, origin: origin.to_owned() };
        if !pending.contains(&record) {
            pending.push(record);
            accounts::save_pending_agent_revokes(self.store.as_ref(), user_id, &pending)?;
        }
        Ok(())
    }

    async fn revoke_or_track_agent_pat(&self, user_id: i64, id: i64, origin: &str) -> Result<()> {
        if origin != self.client.origin() || self.revoke_agent_pat(user_id, id).await.is_err() {
            self.record_pending_agent_revoke(user_id, id, origin)?;
            eprintln!("cloudborne assistant: PAT revocation pending");
        }
        Ok(())
    }

    async fn retry_pending_agent_revokes(&self, user_id: i64) -> Result<()> {
        let pending = accounts::load_pending_agent_revokes(self.store.as_ref(), user_id)?;
        let mut remaining = Vec::new();
        for record in &pending {
            if record.origin != self.client.origin() || self.revoke_agent_pat(user_id, record.id).await.is_err() {
                remaining.push(record.clone());
            }
        }
        if remaining.len() != pending.len() {
            accounts::save_pending_agent_revokes(self.store.as_ref(), user_id, &remaining)?;
        }
        Ok(())
    }

    async fn clear_agent_pat(&self, user_id: i64) -> Result<()> {
        if let Some(pat) = accounts::load_agent_pat(self.store.as_ref(), user_id)? {
            self.revoke_or_track_agent_pat(user_id, pat.id, &pat.origin).await?;
        }
        accounts::delete_agent_pat(self.store.as_ref(), user_id)
    }

    async fn access(&self, id: i64) -> Result<String> {
        self.accounts.lock().await.saved.tokens(id).map(|t| t.access_token.clone()).ok_or(Error::Unauthorized)
    }

    /// Exchanges account `id`'s refresh token for a new pair. `stale` is the
    /// access token that just got a 401: if another request has already
    /// replaced it, that one's result is used rather than rotating again.
    async fn refresh(&self, id: i64, stale: &str) -> Result<String> {
        let mut guard = self.accounts.lock().await;
        let cur = guard.saved.tokens(id).ok_or(Error::Unauthorized)?;
        if cur.access_token != stale {
            return Ok(cur.access_token.clone());
        }
        let rt = cur.refresh_token.clone().ok_or(Error::Unauthorized)?;
        match self.client.refresh(&rt).await {
            Ok(mut t) => {
                if t.refresh_token.is_none() {
                    t.refresh_token = Some(rt);
                }
                // The relay has already retired the old token, so the new pair
                // is kept in memory even if saving it fails.
                let a = t.access_token.clone();
                let saved = accounts::save_tokens(self.store.as_ref(), id, &t);
                guard.saved.set_tokens(id, t);
                saved.map(|()| a)
            }
            // A rejected refresh token ends this account's session; a network error does not.
            Err(Error::Unauthorized) => {
                // Another copy of the app may have rotated the token and saved
                // the new pair; pick that up instead of signing out.
                if let Ok(Some(t)) = accounts::load_tokens(self.store.as_ref(), id) {
                    if t.refresh_token.as_deref() != Some(rt.as_str()) {
                        let a = t.access_token.clone();
                        guard.invalidate(id);
                        guard.saved.set_tokens(id, t);
                        return Ok(a);
                    }
                }
                guard.saved.sign_out(id);
                guard.invalidate(id);
                let _ = accounts::delete_tokens(self.store.as_ref(), id);
                self.save_index(&guard.saved);
                Err(Error::Unauthorized)
            }
            Err(e) => Err(e),
        }
    }

    /// Runs `f` with account `id`'s access token, refreshing once on 401.
    pub(crate) async fn authed_as<T, F, Fut>(&self, id: i64, f: F) -> Result<T>
    where
        F: Fn(String) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        let a = self.access(id).await?;
        match f(a.clone()).await {
            Err(Error::Unauthorized) => {
                let a = self.refresh(id, &a).await?;
                f(a).await
            }
            other => other,
        }
    }

    /// Runs `f` as the active account, refreshing once on 401.
    pub async fn authed<T, F, Fut>(&self, f: F) -> Result<T>
    where
        F: Fn(String) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        let id = self.active().await.ok_or(Error::Unauthorized)?;
        self.authed_as(id, f).await
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::api::test_relay::{ok, serve, token};
    use crate::desktop_auth::SharedDesktopAuth;
    use serde_json::{json, Value};
    use std::time::Duration;
    use tokio::{io::AsyncWriteExt, net::TcpListener, time::timeout};

    pub(crate) fn session(path: &std::path::Path, origin: &str) -> StationSession {
        StationSession {
            station: StationInfo { id: "custom", origin: origin.into(), can_switch: false },
            client: Client::new(origin, origin, "test-device").unwrap(),
            store: Box::new(FileStore::new(path.into())),
            accounts: Mutex::new(AccountState::default()),
            assistant_pat: Mutex::new(()),
            pending_2fa: Mutex::new(None),
        }
    }

    pub(crate) async fn sign_in(s: &StationSession, id: i64) {
        let user = serde_json::from_value(json!({"id": id, "email": "user@example.com"})).unwrap();
        let tokens = Tokens { access_token: format!("dummy-jwt-{id}"), refresh_token: Some("dummy-refresh".into()) };
        s.add(&user, tokens, None).await.unwrap();
    }

    #[tokio::test]
    async fn interrupted_global_adoption_retains_the_legacy_login() {
        struct RejectIndex(FileStore);
        impl Store for RejectIndex {
            fn get(&self, name: &str) -> Result<Option<String>> { self.0.get(name) }
            fn set(&self, name: &str, value: &str) -> Result<()> {
                if name == accounts::INDEX {
                    return Err(Error::Other("index write failed".into()));
                }
                self.0.set(name, value)
            }
            fn delete(&self, name: &str) -> Result<()> { self.0.delete(name) }
        }
        let dir = tempfile::tempdir().unwrap();
        let store: Arc<dyn Store> = Arc::new(RejectIndex(FileStore::new(dir.path().into())));
        store.set(accounts::LEGACY, &json!({"access_token":"legacy"}).to_string()).unwrap();
        let session = Session::start(store.clone(), None).unwrap();
        let user = serde_json::from_value(json!({"id":3,"email":"test@example.org"})).unwrap();
        session.current().await.identify(accounts::UNKNOWN, &user).await;
        assert!(store.get("session.3").unwrap().is_some());
        let restarted = Session::start(store, None).unwrap();
        assert_eq!(restarted.current().await.access(accounts::UNKNOWN).await.unwrap(), "legacy");
    }

    #[tokio::test]
    async fn desktop_gateway_tokens_are_cached_per_account_and_cleared_on_logout() {
        let (origin, seen) = serve(vec![
            ok(json!({"token":"cb_dt_one","expires_at":"2099-01-01T00:00:00Z","expires_in":3600})),
            ok(json!({"token":"cb_dt_two","expires_at":"2099-01-01T00:00:00Z","expires_in":3600})),
            ok(json!({})),
            ok(json!({"token":"cb_dt_one_again","expires_at":"2099-01-01T00:00:00Z","expires_in":3600})),
        ]).await;
        let tmp = tempfile::tempdir().unwrap();
        let s = session(tmp.path(), &origin);
        sign_in(&s, 1).await;
        s.add(
            &serde_json::from_value(json!({"id":2,"email":"two@example.com"})).unwrap(),
            Tokens {
                access_token: "access-2".into(),
                refresh_token: Some("refresh-2".into()),
            },
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            s.desktop_gateway_token(1, Duration::from_secs(1), false)
                .await
                .unwrap(),
            "cb_dt_one"
        );
        assert_eq!(
            s.desktop_gateway_token(1, Duration::from_secs(1), false)
                .await
                .unwrap(),
            "cb_dt_one"
        );
        assert_eq!(
            s.desktop_gateway_token(2, Duration::from_secs(1), false)
                .await
                .unwrap(),
            "cb_dt_two"
        );
        s.logout(|_| {}).await.unwrap();
        s.add(
            &serde_json::from_value(json!({"id":2,"email":"two@example.com"})).unwrap(),
            Tokens {
                access_token: "access-2-again".into(),
                refresh_token: Some("refresh-2-again".into()),
            },
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            s.desktop_gateway_token(2, Duration::from_secs(1), false)
                .await
                .unwrap(),
            "cb_dt_one_again"
        );
        let requests = seen.await.unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| r.starts_with("POST /api/v1/desktop/gateway-token "))
                .count(),
            3
        );
        assert!(requests
            .iter()
            .all(|r| !r.starts_with("POST /api/v1/keys ")));
    }

    pub(crate) async fn accept_request(listener: &TcpListener, expected: &str) -> tokio::net::TcpStream {
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = crate::api::test_relay::read_request(&mut socket).await;
        assert!(request.starts_with(expected), "expected {expected}");
        socket
    }

    pub(crate) async fn respond(mut socket: tokio::net::TcpStream, (status, body): (&str, String)) {
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        socket.write_all(reply.as_bytes()).await.unwrap();
    }

    pub(crate) fn gateway(token: &str) -> (&'static str, String) {
        ok(json!({"token":token, "expires_at":"2099-01-01T00:00:00Z", "expires_in":7200}))
    }

    #[tokio::test]
    async fn stale_in_flight_gateway_response_cannot_repopulate_after_logout_and_relogin() {
        timeout(Duration::from_secs(10), async {
            for remove in [false, true] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let origin = format!("http://{}", listener.local_addr().unwrap());
                let dir = tempfile::tempdir().unwrap();
                let s = Arc::new(session(dir.path(), &origin));
                sign_in(&s, 77).await;
                let pat = ManagedAgentPat { id: 7, token: "test-pat".into(), origin };
                accounts::save_agent_pat(s.store.as_ref(), 77, &pat).unwrap();

                let station = s.clone();
                let pending = tokio::spawn(async move {
                    station.desktop_gateway_token(77, Duration::ZERO, true).await
                });
                let stale = accept_request(&listener, "POST /api/v1/desktop/gateway-token ").await;
                let station = s.clone();
                let departing = tokio::spawn(async move {
                    if remove { station.remove(77, |_| {}).await } else { station.logout(|_| {}).await }
                });
                // The token socket stays open while we serve both cleanup requests.
                let revoke = accept_request(&listener, "DELETE /api/v1/user/agent-tokens/7 ").await;
                for force in [false, true] {
                    assert!(matches!(s.desktop_gateway_token(77, Duration::ZERO, force).await, Err(Error::Unauthorized)));
                }
                respond(revoke, ok(json!({"id":7,"revoked":true}))).await;
                respond(accept_request(&listener, "POST /api/v1/auth/logout ").await, ok(Value::Null)).await;
                assert_eq!(departing.await.unwrap().unwrap(), None);
                assert!(matches!(s.desktop_gateway_token(77, Duration::ZERO, false).await, Err(Error::Unauthorized)));
                sign_in(&s, 77).await;
                respond(stale, gateway("cb_dt_stale")).await;
                assert!(matches!(pending.await.unwrap(), Err(Error::Unauthorized)));
                assert!(s.accounts.lock().await.gateway[&77].cached.is_none());
            }
        }).await.expect("gateway mint or account cleanup stalled");
    }

    #[tokio::test]
    async fn passive_sign_out_during_gateway_writeback_does_not_deadlock() {
        timeout(Duration::from_secs(10), async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let dir = tempfile::tempdir().unwrap();
            let s = Arc::new(session(dir.path(), &origin));
            sign_in(&s, 77).await;
            let station = s.clone();
            let pending = tokio::spawn(async move {
                station.desktop_gateway_token(77, Duration::ZERO, false).await
            });
            let stale = accept_request(&listener, "POST /api/v1/desktop/gateway-token ").await;
            let station = s.clone();
            let refreshing = tokio::spawn(async move { station.refresh(77, "dummy-jwt-77").await });
            let refresh = accept_request(&listener, "POST /api/v1/auth/refresh ").await;
            // refresh holds the account lock until it processes this 401.
            assert!(s.accounts.try_lock().is_err());
            respond(stale, gateway("cb_dt_stale")).await;
            respond(refresh, ("401 Unauthorized", "{}".into())).await;
            assert!(matches!(refreshing.await.unwrap(), Err(Error::Unauthorized)));
            assert!(matches!(pending.await.unwrap(), Err(Error::Unauthorized)));
            assert!(s.active().await.is_none());
            assert!(s.accounts.lock().await.gateway[&77].cached.is_none());
        }).await.expect("passive sign-out and token write-back deadlocked");
    }

    #[tokio::test]
    async fn cancelled_revocation_releases_the_gateway_barrier() {
        timeout(Duration::from_secs(10), async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let dir = tempfile::tempdir().unwrap();
            let s = Arc::new(session(dir.path(), &origin));
            sign_in(&s, 77).await;
            let pat = ManagedAgentPat { id: 7, token: "test-pat".into(), origin };
            accounts::save_agent_pat(s.store.as_ref(), 77, &pat).unwrap();
            let station = s.clone();
            let logout = tokio::spawn(async move { station.logout(|_| {}).await });
            let _revoke = accept_request(&listener, "DELETE /api/v1/user/agent-tokens/7 ").await;
            logout.abort();
            assert!(logout.await.unwrap_err().is_cancelled());
            assert!(s.accounts.lock().await.signed_in_gateway(77).is_ok());
        }).await.unwrap();
    }

    #[test]
    fn gateway_accepts_exact_minimum_lifetime_and_maximum_token_length() {
        let minted = crate::api::DesktopGatewayToken {
            token: format!("cb_dt_{}.-_", "x".repeat(119)),
            expires_at: String::new(),
            expires_in: 300,
        };
        assert!(CachedDesktopGatewayToken::validate(minted, Duration::from_secs(300)).is_ok());
    }

    #[tokio::test]
    async fn gateway_cache_is_scoped_to_the_station_and_replaced_login() {
        let (first, seen_first) = serve(vec![gateway("cb_dt_original"), gateway("cb_dt_relogin")]).await;
        let (second, seen_second) = serve(vec![gateway("cb_dt_elsewhere")]).await;
        let dir = tempfile::tempdir().unwrap();
        let one = session(&dir.path().join("first"), &first);
        let two = session(&dir.path().join("second"), &second);
        sign_in(&one, 7).await;
        sign_in(&two, 7).await;
        assert_eq!(one.desktop_gateway_token(7, Duration::ZERO, false).await.unwrap(), "cb_dt_original");
        assert_eq!(two.desktop_gateway_token(7, Duration::ZERO, false).await.unwrap(), "cb_dt_elsewhere");
        sign_in(&one, 7).await;
        assert_eq!(one.desktop_gateway_token(7, Duration::ZERO, false).await.unwrap(), "cb_dt_relogin");
        assert_eq!(two.desktop_gateway_token(7, Duration::ZERO, false).await.unwrap(), "cb_dt_elsewhere");
        assert_eq!(seen_first.await.unwrap().len(), 2);
        assert_eq!(seen_second.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn invalid_or_short_lived_gateway_tokens_are_never_cached() {
        let future = "2099-01-01T00:00:00Z";
        let soon = (chrono::Utc::now() + chrono::Duration::seconds(60)).to_rfc3339();
        let long = format!("cb_dt_{}", "x".repeat(123));
        let cases = [
            ("", future, 7200), ("wrong", future, 7200), ("cb_dt_", future, 7200),
            ("cb_dt_bad value", future, 7200), ("cb_dt_a\nb", future, 7200),
            ("cb_dt_bad+", future, 7200), (long.as_str(), future, 7200),
            ("cb_dt_a", "2099", 7200), ("cb_dt_a", "2000-01-01T00:00:00Z", 7200),
            ("cb_dt_a", future, 0), ("cb_dt_a", future, -1),
            ("cb_dt_a", future, 299), ("cb_dt_a", soon.as_str(), 7200),
            ("cb_dt_a", "", i64::MAX),
        ];
        let (origin, seen) = serve(cases.iter().map(|(token, at, ttl)| {
            ok(json!({"token":token, "expires_at":at, "expires_in":ttl}))
        }).collect()).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 1).await;
        for _ in cases {
            assert!(matches!(s.desktop_gateway_token(1, Duration::from_secs(300), false).await, Err(Error::Api(_))));
            assert!(s.accounts.lock().await.gateway[&1].cached.is_none());
        }
        assert_eq!(seen.await.unwrap().len(), cases.len());
    }

    #[tokio::test]
    async fn gateway_cache_respects_both_expiries_and_late_rejections() {
        let soon = (chrono::Utc::now() + chrono::Duration::minutes(10)).to_rfc3339();
        let (origin, seen) = serve(vec![
            ok(json!({"token":"cb_dt_short", "expires_at":soon, "expires_in":7200})),
            ok(json!({"token":"cb_dt_new.A-1", "expires_at":"", "expires_in":7200})),
            gateway("cb_dt_expiry"),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 3).await;
        let short = s.desktop_gateway_token(3, Duration::from_secs(300), false).await.unwrap();
        let fresh = s.desktop_gateway_token(3, Duration::from_secs(1800), false).await.unwrap();
        assert_eq!(fresh, "cb_dt_new.A-1");
        s.evict_desktop_gateway_token_if(3, &short).await;
        assert_eq!(s.desktop_gateway_token(3, Duration::ZERO, false).await.unwrap(), fresh);
        s.accounts.lock().await.gateway.get_mut(&3).unwrap().cached.as_mut().unwrap().expires_at = Instant::now();
        assert_eq!(s.desktop_gateway_token(3, Duration::ZERO, false).await.unwrap(), "cb_dt_expiry");
        assert_eq!(seen.await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn fresh_cn_preserves_global_upgrades_and_network_across_restarts() {
        use crate::station::NetworkMode;
        let dir = tempfile::tempdir().unwrap();
        let store: Arc<dyn Store> = Arc::new(FileStore::new(dir.path().into()));
        let session = Session::start(store.clone(), None).unwrap();
        assert_eq!(session.current().await.client.origin(), crate::station::CN);
        let direct = NetworkConfig { mode: NetworkMode::Direct, proxy_url: None };
        session.set_network(direct.clone()).await.unwrap();
        assert!(session.set_network(NetworkConfig { mode: NetworkMode::Custom, proxy_url: Some("bad".into()) }).await.is_err());
        store.set(accounts::INDEX, "{}").unwrap();
        let upgrade = Session::start(store.clone(), None).unwrap();
        assert_eq!(upgrade.current().await.station.id, "global");
        assert_eq!(upgrade.current().await.client.network, direct);
        store.set(PREFERENCE, "cn").unwrap();
        assert_eq!(StationInfo::initial(store.as_ref(), None).id, "cn");
    }

    #[tokio::test]
    async fn custom_proxy_applies_to_station_and_probe_and_direct_bypasses_it() {
        use crate::station::NetworkMode;
        let data = ("200 OK", json!({"data":[{"id":"deepseek-chat"}]}).to_string());
        let (proxy, seen) = crate::api::test_relay::serve(vec![data.clone(), data.clone()]).await;
        let (origin, direct) = crate::api::test_relay::serve(vec![data]).await;
        let dir = tempfile::tempdir().unwrap();
        let store: Arc<dyn Store> = Arc::new(FileStore::new(dir.path().into()));
        let session = Session::start(store, Some(&origin)).unwrap();
        session.set_network(NetworkConfig { mode: NetworkMode::Custom, proxy_url: Some(proxy) }).await.unwrap();
        session.current().await.client.http().get(format!("{origin}/test")).send().await.unwrap();
        session.current().await.client.probe_models("dummy", false).await.unwrap();
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with(&format!("GET {origin}/test ")));
        assert!(requests[1].starts_with(&format!("GET {origin}/v1/models ")));
        session.set_network(NetworkConfig { mode: NetworkMode::Direct, proxy_url: None }).await.unwrap();
        session.current().await.client.probe_models("dummy", false).await.unwrap();
        assert!(direct.await.unwrap()[0].starts_with("GET /v1/models "));
    }

    #[tokio::test]
    async fn switching_cancels_passkey_and_2fa_and_restores_station_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let store: Arc<dyn Store> = Arc::new(FileStore::new(dir.path().into()));
        store.set(PREFERENCE, "global").unwrap();
        let session = Session::start(store.clone(), None).unwrap();
        let auth = SharedDesktopAuth::default();
        let mut attempt = auth.begin(Some("en"));
        let global = session.current().await.clone();
        assert_eq!(global.client.origin(), crate::station::GLOBAL);
        *global.pending_2fa.lock().await = Some(Pending2fa { temp_token: "test".into(), remember: None });
        assert!(session.switch_station("https://other.invalid", &auth).await.is_err());
        let result = session.switch_station("cn", &auth).await.unwrap();
        assert_eq!(result.station.origin, crate::station::CN);
        assert!(result.user.is_none() && result.accounts.is_empty());
        assert!(global.pending_2fa.lock().await.is_none());
        timeout(Duration::from_secs(1), attempt.cancelled()).await.unwrap();
        let restarted = Session::start(store.clone(), None).unwrap();
        assert_eq!(restarted.current().await.station, result.station);
        let custom = Session::start(store.clone(), Some("https://test.invalid/")).unwrap();
        assert!(!custom.current().await.station.can_switch);
        assert!(custom.switch_station("global", &auth).await.is_err());
        assert_eq!(store.get(PREFERENCE).unwrap().as_deref(), Some("cn"));
        assert_ne!(custom.current().await.station.namespace(),
            StationInfo::initial(store.as_ref(), Some("https://other.invalid")).namespace());
    }

    #[tokio::test]
    async fn station_switch_keeps_legacy_and_same_uid_credentials_isolated_even_offline() {
        let dir = tempfile::tempdir().unwrap();
        let store: Arc<dyn Store> = Arc::new(FileStore::new(dir.path().into()));
        let auth = SharedDesktopAuth::default();
        let (origin, seen) = serve(vec![ok(json!({"id": 7, "email":"sg@example.org"}))]).await;
        store.set("session", &json!({"access_token":"legacy", "refresh_token":"legacy-refresh"}).to_string()).unwrap();
        let session = Session::start(store.clone(), None).unwrap();
        assert_eq!(session.current().await.active().await, Some(accounts::UNKNOWN));
        let cn = session.switch_station("cn", &auth).await.unwrap();
        assert!(cn.accounts.is_empty() && cn.user.is_none());
        let global = StationInfo { origin: origin.clone(), ..StationInfo::builtin("global").unwrap() };
        let result = session.switch_to(global, &auth).await.unwrap();
        assert_eq!(result.user.unwrap().id, 7);
        assert!(seen.await.unwrap()[0].contains("Bearer legacy"));
        assert!(store.get("session").unwrap().is_none());
        assert!(store.get("session.7").unwrap().is_some());
        let save = |s: &StationSession, label: &str| {
            accounts::save_password(s.store.as_ref(), 7, label).unwrap();
            let pat = ManagedAgentPat { id: 1, token: label.into(), origin: s.client.origin().into() };
            accounts::save_agent_pat(s.store.as_ref(), 7, &pat).unwrap();
            s.record_pending_agent_revoke(7, 2, s.client.origin()).unwrap();
        };
        save(&*session.current().await, "sg");
        session.switch_station("cn", &auth).await.unwrap();
        {
            let s = session.current().await;
            assert!(s.saved_login(7).await.is_none());
            assert!(accounts::load_agent_pat(s.store.as_ref(), 7).unwrap().is_none());
            assert!(accounts::load_pending_agent_revokes(s.store.as_ref(), 7).unwrap().is_empty());
            sign_in(&s, 7).await;
            save(&s, "cn");
        }
        for key in ["accounts.cn", "session.cn.7", "password.cn.7", "agent-pat-cn-7", "agent-pat-revokes-cn-7"] {
            assert!(store.get(key).unwrap().is_some(), "{key}");
        }
        assert_eq!(store.get("password.7").unwrap().as_deref(), Some("sg"));
        assert_eq!(store.get("password.cn.7").unwrap().as_deref(), Some("cn"));
        assert_eq!(accounts::load_agent_pat(store.as_ref(), 7).unwrap().unwrap().token, "sg");
        // The loopback listener above has closed. Keep the saved login for a later retry.
        let offline = StationInfo { origin, ..StationInfo::builtin("global").unwrap() };
        let result = session.switch_to(offline, &auth).await.unwrap();
        assert!(result.user.is_none());
        assert!(result.accounts[0].signed_in && result.accounts[0].has_password);
        assert_eq!(result.accounts[0].email, "sg@example.org");
        assert_eq!(session.current().await.access(7).await.unwrap(), "legacy");
        assert!(!serde_json::to_string(&result).unwrap().contains("legacy"));
    }

    #[tokio::test]
    async fn step_up_forbidden_preserves_session_without_refresh() {
        let (origin, seen) = serve(vec![
            ("403 Forbidden", json!({"code":"STEP_UP_REQUIRED","message":"verify"}).to_string()),
            ("403 Forbidden", json!({"code":403,"reason":"STEP_UP_TOTP_NOT_ENABLED"}).to_string()),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 42).await;
        for expected in ["STEP_UP_REQUIRED", "STEP_UP_TOTP_NOT_ENABLED"] {
            let error = s.ensure_agent_pat(42).await.unwrap_err();
            let wire = serde_json::to_value(&error).unwrap();
            assert_eq!(wire, json!({"code":expected,"message":error.to_string()}));
            assert_eq!(s.active().await, Some(42));
        }
        let calls = seen.await.unwrap();
        assert!(calls.iter().all(|r| r.starts_with("GET /api/v1/user/agent-tokens?")));
    }

    #[tokio::test]
    async fn plaza_uses_optional_bearer_and_profile_changes_update_saved_accounts() {
        let (origin, seen) = serve(vec![ok(json!([])), ok(json!([])), ok(json!({
            "id":3, "email":"new@example.org", "username":"New"
        }))]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        s.model_plaza().await.unwrap();
        sign_in(&s, 3).await;
        s.model_plaza().await.unwrap();
        s.profile_update(&json!({"username":"New"})).await.unwrap();
        assert_eq!(Accounts::load(s.store.as_ref()).get(3).unwrap().username, "New");
        let calls = seen.await.unwrap();
        assert!(calls[0].starts_with("GET /api/v1/model-plaza ") && !calls[0].contains("authorization:"));
        assert!(calls[1].contains("authorization: Bearer dummy-jwt-3"));
        assert!(calls[2].starts_with("PUT /api/v1/user "));
    }

    #[tokio::test]
    async fn password_change_only_updates_remembered_credentials_after_success() {
        let (origin, seen) = serve(vec![
            ("403 Forbidden", json!({"code":403,"reason":"PASSWORD_MANAGED_BY_PRIMARY"}).to_string()),
            ok(json!({})), ok(json!({})),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        let user = serde_json::from_value(json!({"id":3,"email":"test@example.org"})).unwrap();
        s.add(&user, Tokens { access_token:"test".into(), refresh_token:None }, Some("before")).await.unwrap();
        assert!(matches!(s.password_change("before","after",false).await, Err(Error::Coded { .. })));
        assert_eq!(s.saved_login(3).await.unwrap().1, "before");
        s.password_change("before","after",true).await.unwrap();
        assert_eq!(s.saved_login(3).await.unwrap().1, "after");
        sign_in(&s, 4).await;
        s.password_change("before","after",false).await.unwrap();
        assert!(s.saved_login(4).await.is_none());
        let calls = seen.await.unwrap();
        assert!(calls[1].starts_with("PUT /api/v1/user/password "));
        let sent: Value = serde_json::from_str(calls[1].split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(sent, json!({"old_password":"before","new_password":"after","revoke_agent_tokens":true}));
    }

    fn assistant_token(id: i64) -> Value {
        let mut meta = token();
        meta["id"] = json!(id);
        meta["name"] = json!(ASSISTANT_NAME);
        meta["source"] = json!(ASSISTANT_SOURCE);
        meta["scopes"] = json!(READONLY_SCOPES);
        meta
    }

    #[tokio::test]
    async fn passkey_login_keeps_the_password_and_retries_pending_pat_revocations() {
        let (origin, seen) = serve(vec![ok(json!({"id": 7, "revoked": true}))]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        let user: User = serde_json::from_value(json!({"id": 3, "email": "user@example.com"})).unwrap();
        let old = Tokens { access_token: "dummy-old".into(), refresh_token: None };
        s.add(&user, old, Some("dummy-password")).await.unwrap();
        sign_in(&s, 4).await;
        assert_eq!(s.active().await, Some(4));
        s.record_pending_agent_revoke(3, 7, &origin).unwrap();

        let new = Tokens { access_token: "dummy-new".into(), refresh_token: Some("dummy-refresh".into()) };
        let auth = SharedDesktopAuth::default();
        s.commit_passkey(&mut auth.begin(Some("en")), &user, new).await.unwrap();

        assert_eq!(s.active().await, Some(3));
        assert!(s.list().await.iter().any(|a| a.user_id == 3 && a.active && a.signed_in && a.has_password));
        assert_eq!(s.saved_login(3).await, Some((user.email, "dummy-password".into())));
        let reloaded = Accounts::load(s.store.as_ref());
        assert_eq!(reloaded.active_signed_in(), Some(3));
        assert!(reloaded.get(3).unwrap().has_password);
        let saved = reloaded.tokens(3).unwrap();
        assert_eq!(saved.access_token, "dummy-new");
        assert_eq!(saved.refresh_token.as_deref(), Some("dummy-refresh"));
        assert!(accounts::load_pending_agent_revokes(s.store.as_ref(), 3).unwrap().is_empty());
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("DELETE /api/v1/user/agent-tokens/7 "));
        assert!(requests[0].lines().any(|line| line.eq_ignore_ascii_case("authorization: Bearer dummy-new")));
    }

    #[tokio::test]
    async fn cancelling_after_exchange_revokes_unused_token_and_preserves_session_and_2fa() {
        let (origin, seen) = serve(vec![
            ok(json!({
                "user": {"id": 3, "email": "passkey@example.com"},
                "access_token": "dummy-new", "refresh_token": "dummy-unused-refresh",
            })),
            ok(Value::Null),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 4).await;
        let auth = SharedDesktopAuth::default();
        let mut attempt = auth.begin(Some("en"));
        let (user, tokens) = s.client.desktop_exchange("dummy-code", "dummy-verifier", "dummy-uri").await.unwrap();
        let pat = s.assistant_pat.lock().await;
        let mut commit = std::pin::pin!(s.commit_passkey(&mut attempt, &user, tokens));
        assert!(futures_util::poll!(&mut commit).is_pending());
        auth.cancel();
        *s.pending_2fa.lock().await = Some(Pending2fa { temp_token: "dummy-2fa".into(), remember: Some("dummy-password".into()) });

        let error = timeout(Duration::from_secs(5), commit).await.unwrap().unwrap_err();
        assert_eq!(error.to_string(), "Passkey sign-in cancelled");
        drop(pat);
        assert_eq!(s.active().await, Some(4));
        assert_eq!(Accounts::load(s.store.as_ref()).active_signed_in(), Some(4));
        assert!(accounts::load_tokens(s.store.as_ref(), 3).unwrap().is_none());
        let pending = s.pending_2fa.lock().await;
        let pending = pending.as_ref().unwrap();
        assert_eq!(pending.temp_token, "dummy-2fa");
        assert_eq!(pending.remember.as_deref(), Some("dummy-password"));

        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("POST /api/v1/auth/desktop/exchange "));
        assert!(requests[1].starts_with("POST /api/v1/auth/logout "));
        let (_, body) = requests[1].split_once("\r\n\r\n").unwrap();
        assert_eq!(serde_json::from_str::<Value>(body).unwrap(), json!({"refresh_token": "dummy-unused-refresh"}));
    }

    #[tokio::test]
    async fn superseded_passkey_cannot_commit_or_discard_its_successor() {
        let (origin, seen) = serve(vec![ok(Value::Null)]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 4).await;
        *s.pending_2fa.lock().await = Some(Pending2fa { temp_token: "dummy-2fa".into(), remember: None });
        let auth = SharedDesktopAuth::default();
        let mut first = auth.begin(Some("en"));
        let mut second = auth.begin(Some("en"));
        let first_user = serde_json::from_value(json!({"id": 3, "email": "first@example.com"})).unwrap();
        let first_tokens = Tokens { access_token: "dummy-first".into(), refresh_token: Some("dummy-stale-refresh".into()) };
        let error = s.commit_passkey(&mut first, &first_user, first_tokens).await.unwrap_err();
        assert_eq!(error.to_string(), "Passkey sign-in cancelled");
        drop(first);
        assert_eq!(s.active().await, Some(4));
        assert!(accounts::load_tokens(s.store.as_ref(), 3).unwrap().is_none());
        assert_eq!(s.pending_2fa.lock().await.as_ref().unwrap().temp_token, "dummy-2fa");

        let second_user = serde_json::from_value(json!({"id": 5, "email": "second@example.com"})).unwrap();
        let second_tokens = Tokens { access_token: "dummy-second".into(), refresh_token: None };
        s.commit_passkey(&mut second, &second_user, second_tokens).await.unwrap();
        assert_eq!(s.active().await, Some(5));
        assert!(s.pending_2fa.lock().await.is_none());
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("POST /api/v1/auth/logout "));
        let (_, body) = requests[0].split_once("\r\n\r\n").unwrap();
        assert_eq!(serde_json::from_str::<Value>(body).unwrap(), json!({"refresh_token": "dummy-stale-refresh"}));
    }

    #[tokio::test]
    async fn failed_pat_revoke_stays_pending_after_passkey_commit_and_late_cancel() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        *s.pending_2fa.lock().await = Some(Pending2fa { temp_token: "dummy-old-2fa".into(), remember: None });
        s.record_pending_agent_revoke(3, 7, &origin).unwrap();
        let auth = SharedDesktopAuth::default();
        let mut attempt = auth.begin(Some("en"));
        let user = serde_json::from_value(json!({"id": 3, "email": "user@example.com"})).unwrap();
        let tokens = Tokens { access_token: "dummy-new".into(), refresh_token: Some("dummy-refresh".into()) };
        let relay = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = crate::api::test_relay::read_request(&mut socket).await;
            assert!(request.starts_with("DELETE /api/v1/user/agent-tokens/7 "));
            assert!(request.lines().any(|line| line.eq_ignore_ascii_case("authorization: Bearer dummy-new")));
            assert_eq!(s.active().await, Some(3));
            assert!(s.pending_2fa.lock().await.is_none());
            auth.cancel();
            *s.pending_2fa.lock().await = Some(Pending2fa { temp_token: "dummy-new-2fa".into(), remember: None });
            socket.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
        };

        let (result, ()) = timeout(Duration::from_secs(5), async {
            tokio::join!(s.commit_passkey(&mut attempt, &user, tokens), relay)
        }).await.unwrap();
        result.unwrap();
        assert_eq!(s.active().await, Some(3));
        assert_eq!(s.pending_2fa.lock().await.as_ref().unwrap().temp_token, "dummy-new-2fa");
        let pending = accounts::load_pending_agent_revokes(s.store.as_ref(), 3).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, 7);
        assert_eq!(pending[0].origin, origin);
    }

    #[tokio::test]
    async fn concurrent_turns_share_a_managed_readonly_pat_and_logout_revokes_it() {
        let meta = assistant_token(7);
        let (origin, seen) = serve(vec![
            ok(json!([])), ok(json!({"token": "dummy-pat", "agent_token": meta})),
            ok(json!([meta])), ok(json!({"id": 7, "revoked": true})), ok(Value::Null),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 3).await;
        let (first, second) = tokio::join!(s.ensure_agent_pat(3), s.ensure_agent_pat(3));
        assert_eq!(first.unwrap().as_deref(), Some("dummy-pat"));
        assert_eq!(second.unwrap().as_deref(), Some("dummy-pat"));
        let raw = s.store.get("agent-pat-3").unwrap().unwrap();
        assert_eq!(serde_json::from_str::<Value>(&raw).unwrap(), json!({"id": 7, "token": "dummy-pat", "origin": origin}));
        assert!(s.store.get(accounts::INDEX).unwrap().is_some_and(|v| !v.contains("dummy-pat")));
        let mut departed = None;
        assert_eq!(s.logout(|id| departed = Some(id)).await.unwrap(), None);
        assert_eq!(departed, Some(3));
        assert!(accounts::load_agent_pat(s.store.as_ref(), 3).unwrap().is_none());
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("GET /api/v1/user/agent-tokens?include_revoked=false "));
        let body = requests[1].split_once("\r\n\r\n").unwrap().1;
        assert_eq!(serde_json::from_str::<Value>(body).unwrap(), json!({
            "name": ASSISTANT_NAME, "scopes": READONLY_SCOPES, "source": ASSISTANT_SOURCE
        }));
        assert!(requests[2].starts_with("GET /api/v1/user/agent-tokens?include_revoked=false "));
        assert!(requests[3].starts_with("DELETE /api/v1/user/agent-tokens/7 "));
        assert!(requests[4].starts_with("POST /api/v1/auth/logout "));
    }

    #[tokio::test]
    async fn assistant_pat_recreates_on_origin_change_or_inactive_token() {
        for old_origin in [Some("https://previous.example"), None] {
            let mut revoked = assistant_token(7);
            revoked["status"] = json!("revoked");
            let (origin, seen) = serve(vec![
                ok(json!([revoked])), ok(json!({"token": "dummy-new", "agent_token": assistant_token(8)})),
            ]).await;
            let dir = tempfile::tempdir().unwrap();
            let s = session(dir.path(), &origin);
            sign_in(&s, 3).await;
            let pat = ManagedAgentPat { id: 7, token: "dummy-old".into(), origin: old_origin.unwrap_or(&origin).into() };
            accounts::save_agent_pat(s.store.as_ref(), 3, &pat).unwrap();
            assert_eq!(s.ensure_agent_pat(3).await.unwrap().as_deref(), Some("dummy-new"));
            let stored = accounts::load_agent_pat(s.store.as_ref(), 3).unwrap().unwrap();
            assert_eq!(stored.id, 8);
            assert_eq!(stored.origin, origin);
            assert_eq!(seen.await.unwrap().len(), 2);
        }
    }

    #[tokio::test]
    async fn assistant_falls_back_when_list_or_create_is_unsupported() {
        for list_supported in [false, true] {
            let mut responses = vec![];
            if list_supported {
                responses.push(ok(json!([])));
            }
            responses.push(("404 Not Found", "404 page not found".into()));
            let (origin, seen) = serve(responses).await;
            let dir = tempfile::tempdir().unwrap();
            let s = session(dir.path(), &origin);
            sign_in(&s, 3).await;
            assert!(s.ensure_agent_pat(3).await.unwrap().is_none());
            assert!(accounts::load_agent_pat(s.store.as_ref(), 3).unwrap().is_none());
            assert_eq!(seen.await.unwrap().len(), if list_supported { 2 } else { 1 });
        }
    }

    #[tokio::test]
    async fn assistant_falls_back_on_server_or_transport_failure() {
        for responses in [
            vec![("503 Service Unavailable", r#"{"code":503,"message":"offline"}"#.into())],
            vec![ok(json!([])), ("502 Bad Gateway", "gateway unavailable".into())],
            vec![], // The listener closes before any response can be received.
        ] {
            let request_count = responses.len();
            let (origin, seen) = serve(responses).await;
            let dir = tempfile::tempdir().unwrap();
            let s = session(dir.path(), &origin);
            sign_in(&s, 3).await;
            assert!(s.ensure_agent_pat(3).await.unwrap().is_none());
            assert_eq!(s.active().await, Some(3));
            assert!(accounts::load_agent_pat(s.store.as_ref(), 3).unwrap().is_none());
            assert_eq!(seen.await.unwrap().len(), request_count);
        }
    }

    #[tokio::test]
    async fn assistant_propagates_real_unauthorized_but_degrades_when_refresh_is_unavailable() {
        for refresh_status in ["401 Unauthorized", "503 Service Unavailable"] {
            let (origin, seen) = serve(vec![
                ("401 Unauthorized", "{}".into()),
                (refresh_status, "{}".into()),
            ]).await;
            let dir = tempfile::tempdir().unwrap();
            let s = session(dir.path(), &origin);
            sign_in(&s, 3).await;
            let result = s.ensure_agent_pat(3).await;
            if refresh_status.starts_with("401") {
                assert!(matches!(result, Err(Error::Unauthorized)));
            } else {
                assert!(result.unwrap().is_none());
                assert_eq!(s.active().await, Some(3));
            }
            let requests = seen.await.unwrap();
            assert!(requests[1].starts_with("POST /api/v1/auth/refresh "));
        }
    }

    #[tokio::test]
    async fn logout_keeps_a_failed_revocation_for_the_next_login_to_the_same_relay() {
        let (origin, seen) = serve(vec![
            ("503 Service Unavailable", String::new()), ok(Value::Null),
            ok(json!({"id": 7, "revoked": true})),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 3).await;
        let pat = ManagedAgentPat { id: 7, token: "dummy-logout-pat".into(), origin: origin.clone() };
        accounts::save_agent_pat(s.store.as_ref(), 3, &pat).unwrap();

        assert_eq!(s.logout(|id| assert_eq!(id, 3)).await.unwrap(), None);
        assert!(accounts::load_agent_pat(s.store.as_ref(), 3).unwrap().is_none());
        let pending = s.store.get("agent-pat-revokes-3").unwrap().unwrap();
        assert_eq!(serde_json::from_str::<Value>(&pending).unwrap(), json!([{"id": 7, "origin": origin}]));

        let (other_origin, other_seen) = serve(vec![]).await;
        let other = session(dir.path(), &other_origin);
        sign_in(&other, 3).await;
        assert_eq!(other.store.get("agent-pat-revokes-3").unwrap(), Some(pending));
        assert!(other_seen.await.unwrap().is_empty());

        let restarted = session(dir.path(), &origin);
        sign_in(&restarted, 3).await;
        assert!(accounts::load_pending_agent_revokes(restarted.store.as_ref(), 3).unwrap().is_empty());
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("DELETE /api/v1/user/agent-tokens/7 "));
        assert!(requests[1].starts_with("POST /api/v1/auth/logout "));
        assert!(requests[2].starts_with("DELETE /api/v1/user/agent-tokens/7 "));
    }

    #[tokio::test]
    async fn removing_an_inactive_account_clears_its_pat_even_when_revoke_fails() {
        let (origin, seen) = serve(vec![
            ("503 Service Unavailable", r#"{"code":503,"message":"offline"}"#.into()), ok(Value::Null),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 3).await;
        sign_in(&s, 4).await;
        for id in [3, 4] {
            let pat = ManagedAgentPat { id: id + 10, token: format!("dummy-pat-{id}"), origin: origin.clone() };
            accounts::save_agent_pat(s.store.as_ref(), id, &pat).unwrap();
        }
        let mut departed = None;
        assert_eq!(s.remove(3, |id| departed = Some(id)).await.unwrap(), Some(4));
        assert_eq!(departed, Some(3));
        assert!(accounts::load_agent_pat(s.store.as_ref(), 3).unwrap().is_none());
        assert!(accounts::load_agent_pat(s.store.as_ref(), 4).unwrap().is_some());
        let pending = s.store.get("agent-pat-revokes-3").unwrap().unwrap();
        assert_eq!(serde_json::from_str::<Value>(&pending).unwrap(), json!([{"id": 13, "origin": origin}]));
        assert!(accounts::load_pending_agent_revokes(s.store.as_ref(), 4).unwrap().is_empty());
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("DELETE /api/v1/user/agent-tokens/13 "));
        assert!(requests[0].lines().any(|line| line.eq_ignore_ascii_case("authorization: Bearer dummy-jwt-3")));
    }

    #[test]
    fn load_admin_config_reads_store_and_ignores_missing_or_invalid_entries() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::new(dir.path().into());
        assert_eq!(load_admin_config(&store), None);

        store.set(ADMIN_CONFIG, "not-json").unwrap();
        assert_eq!(load_admin_config(&store), None);

        store
            .set(
                ADMIN_CONFIG,
                r#"{"origin":" https://ops.example/ ","cf_access_client_id":" id.access ","cf_access_client_secret":" sec "}"#,
            )
            .unwrap();
        assert_eq!(
            load_admin_config(&store),
            Some(AdminConfig {
                origin: "https://ops.example".into(),
                cf_access_client_id: Some("id.access".into()),
                cf_access_client_secret: Some("sec".into()),
            })
        );
    }
}
